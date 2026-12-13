import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import Database from "better-sqlite3";
import { createSqliteStorage } from "./sqlite.js";
import { entryMatches } from "../session-content-search.js";
import type { Storage } from "./types.js";

const entry = (type: string, content: string) => JSON.stringify({ type, content });

describe("agentSessions.searchEntriesByProject", () => {
  let dir: string;
  let dbPath: string;
  let storage: Storage;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-content-search-"));
    dbPath = path.join(dir, "test.sqlite");
    storage = await createSqliteStorage(dbPath);
    await storage.projects.create({ id: "p1", name: "p", path: "/tmp/p1" });
    await storage.projects.create({ id: "p2", name: "q", path: "/tmp/p2" });
  });
  afterEach(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const session = async (id: string, projectId: string, title: string | null, contents: string[]) => {
    await storage.agentSessions.create({ id, project_id: projectId, branch: "" });
    if (title !== null) await storage.agentSessions.updateTitle(id, title);
    for (const [index, content] of contents.entries()) {
      await storage.agentSessions.upsertEntry(id, index, entry(index % 2 ? "assistant" : "user", content));
    }
  };

  it("ranks title matches first, then hit count, scoped to the project", async () => {
    await session("many", "p1", "Unrelated", ["YL_410_1 a", "YL_410_1 b", "YL_410_1 c"]);
    await session("titled", "p1", "Fix yl_410_1 detection", ["mentions YL_410_1 once"]);
    await session("one", "p1", "Other", ["nothing", "YL_410_1 here"]);
    await session("none", "p1", "No hits", ["nothing at all"]);
    await session("foreign", "p2", "YL_410_1", ["YL_410_1"]);

    const result = await storage.agentSessions.searchEntriesByProject("p1", "yl_410_1", { maxSessions: 10, entriesPerSession: 2 });

    expect(result.map((match) => [match.sessionId, match.hitCount])).toEqual([
      ["titled", 1], ["many", 3], ["one", 1],
    ]);
    // Newest matching entries first, capped per session.
    expect(result[1].entries.map((row) => row.entry_index)).toEqual([2, 1]);
    expect(JSON.parse(result[1].entries[0].data).content).toBe("YL_410_1 c");
  });

  it("treats LIKE wildcards in the query literally", async () => {
    await session("pct", "p1", null, ["progress 100% done"]);
    await session("plain", "p1", null, ["progress 1000 done"]);

    const result = await storage.agentSessions.searchEntriesByProject("p1", "100%", { maxSessions: 10, entriesPerSession: 1 });
    expect(result.map((match) => match.sessionId)).toEqual(["pct"]);
    expect(await storage.agentSessions.searchEntriesByProject("p1", "_", { maxSessions: 10, entriesPerSession: 1 })).toEqual([]);
  });

  it("matches CJK text and honours maxSessions and a blank query", async () => {
    await session("a", "p1", null, ["隐式DCS 被识别成显式"]);
    await session("b", "p1", null, ["隐式DCS 展开失败"]);

    expect(await storage.agentSessions.searchEntriesByProject("p1", "隐式DCS", { maxSessions: 1, entriesPerSession: 1 }))
      .toHaveLength(1);
    expect(await storage.agentSessions.searchEntriesByProject("p1", "   ", { maxSessions: 5, entriesPerSession: 1 }))
      .toEqual([]);
    const noExcerpts = await storage.agentSessions.searchEntriesByProject("p1", "隐式", { maxSessions: 5, entriesPerSession: 0 });
    expect(noExcerpts.map((match) => match.entries)).toEqual([[], []]);
  });

  it("scopes by the checkout-first owner, not a stale snapshot project", async () => {
    const registered = await storage.workspaceRegistry.registerReadyCheckout({
      projectId: "p1", branch: "dev", targetId: "local", worktreePath: "/tmp/p1-dev", expectedBranch: "dev",
    });
    await storage.agentSessions.createBound({
      id: "bound", project_id: "p1", branch: "dev", target_id: "local", checkout_id: registered.checkout.id,
    });
    await storage.agentSessions.upsertEntry("bound", 0, entry("user", "YL_410_1"));
    const raw = new Database(dbPath);
    try {
      raw.prepare("UPDATE agent_sessions SET project_id = ? WHERE id = ?").run("p2", "bound");
    } finally {
      raw.close();
    }

    const opts = { maxSessions: 10, entriesPerSession: 1 };
    expect((await storage.agentSessions.searchEntriesByProject("p1", "YL_410_1", opts)).map((m) => m.sessionId))
      .toEqual(["bound"]);
    expect(await storage.agentSessions.searchEntriesByProject("p2", "YL_410_1", opts)).toEqual([]);
  });

  it("finds quotes, backslashes and newlines despite JSON escaping, agreeing with entryMatches", async () => {
    const texts = ['column "user_id" does not exist', "open C:\\repo\\file failed", "first line\nsecond line"];
    await session("escaped", "p1", null, texts);
    // A hit in a non-content field (tool input) counts too.
    await storage.agentSessions.create({ id: "tool", project_id: "p1", branch: "" });
    const toolEntry = { type: "tool_use", tool: "Bash", input: { command: 'grep "user_id" db.sql' } };
    await storage.agentSessions.upsertEntry("tool", 0, JSON.stringify(toolEntry));

    const opts = { maxSessions: 10, entriesPerSession: 3 };
    for (const [query, expected] of [
      ['column "user_id"', ["escaped"]],
      ["C:\\repo\\file", ["escaped"]],
      ["line\nsecond", ["escaped"]],
      ['"user_id"', ["escaped", "tool"]],
    ] as const) {
      const ids = (await storage.agentSessions.searchEntriesByProject("p1", query, opts)).map((m) => m.sessionId).sort();
      expect(ids, query).toEqual([...expected].sort());
    }
    // The in-session matcher agrees with the scan on the same entries.
    expect(entryMatches({ type: "user", content: texts[1] }, "C:\\repo\\file")).toBe(true);
    expect(entryMatches({ type: "user", content: texts[2] }, "line\nsecond")).toBe(true);
    expect(entryMatches(toolEntry, '"user_id"')).toBe(true);
  });

  it("matches entry text, not metadata or image data, before counting", async () => {
    await storage.agentSessions.create({ id: "meta", project_id: "p1", branch: "" });
    // Every entry carries `timestamp`/`type`; only the body may count.
    await storage.agentSessions.upsertEntry("meta", 0, JSON.stringify({ type: "assistant", content: "hello", timestamp: 1 }));
    await storage.agentSessions.upsertEntry("meta", 1, JSON.stringify({ type: "turn_end", timestamp: 2, outcome: "completed" }));
    await storage.agentSessions.upsertEntry("meta", 2, JSON.stringify({
      type: "user", timestamp: 3,
      content: [{ type: "text", text: "see attached" }, { type: "image", mediaType: "image/png", data: "iVBORw0KGgoAAAAZQZQ" }],
    }));
    await storage.agentSessions.create({ id: "body", project_id: "p1", branch: "" });
    await storage.agentSessions.upsertEntry("body", 0, JSON.stringify({ type: "assistant", content: "the timestamp column", timestamp: 1 }));
    await storage.agentSessions.upsertEntry("body", 1, JSON.stringify({
      type: "user", timestamp: 2, content: [{ type: "text", text: "a queryable caption" }, { type: "image", mediaType: "image/png", data: "AAAA" }],
    }));
    await storage.agentSessions.upsertEntry("body", 2, JSON.stringify({ type: "tool_result", tool: "Bash", output: "done timestamp=1", timestamp: 3 }));
    await storage.agentSessions.upsertEntry("body", 3, JSON.stringify({ type: "error", message: "bad timestamp", timestamp: 4 }));
    await storage.agentSessions.upsertEntry("body", 4, JSON.stringify({ type: "approval_request", requestType: "command", requestId: "r", command: "touch timestamp", timestamp: 5 }));

    const opts = { maxSessions: 10, entriesPerSession: 5 };
    const stamp = await storage.agentSessions.searchEntriesByProject("p1", "timestamp", opts);
    expect(stamp.map((m) => [m.sessionId, m.hitCount])).toEqual([["body", 4]]);
    expect(stamp[0].entries.map((row) => row.entry_index)).toEqual([4, 3, 2, 0]);
    // base64 in an image part never matches; the text part beside it does.
    expect(await storage.agentSessions.searchEntriesByProject("p1", "ZQZQ", opts)).toEqual([]);
    expect((await storage.agentSessions.searchEntriesByProject("p1", "queryable", opts)).map((m) => m.sessionId)).toEqual(["body"]);
    // Field names are metadata too.
    expect(await storage.agentSessions.searchEntriesByProject("p1", "mediaType", opts)).toEqual([]);
    expect(await storage.agentSessions.searchEntriesByProject("p1", "outcome", opts)).toEqual([]);

    expect(entryMatches({ type: "assistant", content: "hello", timestamp: 1 }, "timestamp")).toBe(false);
    expect(entryMatches({ type: "user", content: [{ type: "image", mediaType: "image/png", data: "xZQZQx" }] }, "ZQZQ")).toBe(false);
    expect(entryMatches({ type: "user", content: [{ type: "text", text: "a queryable caption" }] }, "queryable")).toBe(true);
    expect(entryMatches({ type: "error", message: "bad timestamp" }, "timestamp")).toBe(true);
  });

  it("matches a string tool input and file changes", async () => {
    await storage.agentSessions.create({ id: "s", project_id: "p1", branch: "" });
    await storage.agentSessions.upsertEntry("s", 0, JSON.stringify({ type: "tool_use", tool: "X", input: "raw \"quoted\" input", timestamp: 1 }));
    await storage.agentSessions.upsertEntry("s", 1, JSON.stringify({
      type: "approval_request", requestType: "fileChange", requestId: "r", changes: [{ path: "src/needle.ts", kind: "add" }], timestamp: 1,
    }));
    const opts = { maxSessions: 10, entriesPerSession: 5 };
    expect((await storage.agentSessions.searchEntriesByProject("p1", 'raw "quoted"', opts))[0]?.hitCount).toBe(1);
    expect((await storage.agentSessions.searchEntriesByProject("p1", "needle.ts", opts))[0]?.hitCount).toBe(1);
  });

  it("matches only the text blocks of an image tool output, and file-change diffs", async () => {
    const imageOnly = JSON.stringify([{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoZQZQ" } }]);
    const mixed = JSON.stringify([
      { type: "text", text: "screenshot of the login page" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoZQZQ" } },
    ]);
    const diffEntry = {
      type: "approval_request", requestType: "fileChange", requestId: "r",
      changes: [{ path: "b.ts", kind: "update", diff: "+DEF_UNIQUE" }], timestamp: 1,
    };
    await storage.agentSessions.create({ id: "img", project_id: "p1", branch: "" });
    await storage.agentSessions.upsertEntry("img", 0, JSON.stringify({ type: "tool_result", tool: "Read", output: imageOnly, timestamp: 1 }));
    await storage.agentSessions.upsertEntry("img", 1, JSON.stringify({ type: "tool_result", tool: "Read", output: mixed, timestamp: 1 }));
    await storage.agentSessions.upsertEntry("img", 2, JSON.stringify(diffEntry));
    // A plain text output that merely starts with "[" still matches whole.
    await storage.agentSessions.upsertEntry("img", 3, JSON.stringify({ type: "tool_result", tool: "Bash", output: "[1, 2] iVBORw0KGgo-literal", timestamp: 1 }));

    const opts = { maxSessions: 10, entriesPerSession: 5 };
    const entries = async (query: string) =>
      (await storage.agentSessions.searchEntriesByProject("p1", query, opts)).flatMap((m) => m.entries.map((row) => row.entry_index));
    expect(await entries("ZQZQ")).toEqual([]);
    expect(await entries("iVBORw0KGgo")).toEqual([3]);
    expect(await entries("login page")).toEqual([1]);
    expect(await entries("DEF_UNIQUE")).toEqual([2]);

    const parse = (output: string) => ({ type: "tool_result", tool: "Read", output });
    expect(entryMatches(parse(imageOnly), "ZQZQ")).toBe(false);
    expect(entryMatches(parse(mixed), "iVBORw0KGgo")).toBe(false);
    expect(entryMatches(parse(mixed), "login page")).toBe(true);
    expect(entryMatches(diffEntry, "DEF_UNIQUE")).toBe(true);
  });

  it("searches plain JSON-array outputs as text instead of failing the query", async () => {
    await storage.agentSessions.create({ id: "arr", project_id: "p1", branch: "" });
    await storage.agentSessions.upsertEntry("arr", 0, JSON.stringify({ type: "tool_result", tool: "Bash", output: '["hello","world"]', timestamp: 1 }));
    await storage.agentSessions.upsertEntry("arr", 1, JSON.stringify({ type: "tool_result", tool: "Bash", output: '[1,2,"hello"]', timestamp: 1 }));
    await storage.agentSessions.upsertEntry("arr", 2, JSON.stringify({ type: "user", content: ["hello as a bare string part", { type: "text", text: "and hello" }], timestamp: 1 }));
    const result = await storage.agentSessions.searchEntriesByProject("p1", "hello", { maxSessions: 10, entriesPerSession: 5 });
    expect(result.map((m) => [m.sessionId, m.hitCount])).toEqual([["arr", 3]]);
  });

  it("drops hits inside image payloads in text output, keeping the text around them", async () => {
    const payload = "iVBORw0KGgoAAAANSUhEUgAAAlgAAAGkCAIAAAB0123abcdXYZ";
    const dataUri = `curl result: <img src="data:image/png;base64,${payload}"> rendered OK`;
    const mcp = JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ available: true, imageBase64: payload }) }] });
    await storage.agentSessions.create({ id: "pay", project_id: "p1", branch: "" });
    await storage.agentSessions.upsertEntry("pay", 0, JSON.stringify({ type: "tool_result", tool: "Bash", output: dataUri, timestamp: 1 }));
    await storage.agentSessions.upsertEntry("pay", 1, JSON.stringify({ type: "tool_result", tool: "remote_mcp_call", output: mcp, timestamp: 1 }));
    // Typed by the user / agent, not an image payload: still found.
    await storage.agentSessions.upsertEntry("pay", 2, JSON.stringify({ type: "tool_use", tool: "Bash", input: { command: "grep -c iVBORw0KGgo out.txt" }, timestamp: 1 }));
    const opts = { maxSessions: 10, entriesPerSession: 5 };
    const entries = async (query: string) =>
      (await storage.agentSessions.searchEntriesByProject("p1", query, opts)).flatMap((m) => m.entries.map((row) => row.entry_index));
    expect(await entries("AAAAlgAAAGkC")).toEqual([]);
    expect(await entries("iVBORw0KGgo")).toEqual([2]);
    expect(await entries("rendered OK")).toEqual([0]);
    expect(await entries("data:image/png;base64")).toEqual([0]);
    expect(await entries("available")).toEqual([1]);
    expect(entryMatches({ type: "tool_result", tool: "Bash", output: dataUri }, "AAAAlgAAAGkC")).toBe(false);
    expect(entryMatches({ type: "tool_result", tool: "x", output: mcp }, "AAAAlgAAAGkC")).toBe(false);
  });

  it("finds quoted text inside an image content array output, agreeing with entryMatches", async () => {
    const mixed = JSON.stringify([
      { type: "text", text: 'say "hello" C:\\tmp' },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
    ]);
    const entry = { type: "tool_result", tool: "Read", output: mixed, timestamp: 1 };
    await storage.agentSessions.create({ id: "mix", project_id: "p1", branch: "" });
    await storage.agentSessions.upsertEntry("mix", 0, JSON.stringify(entry));
    const opts = { maxSessions: 10, entriesPerSession: 5 };
    for (const query of ['"hello"', "C:\\tmp", 'say "hello"']) {
      const hits = await storage.agentSessions.searchEntriesByProject("p1", query, opts);
      expect(hits.map((m) => m.sessionId), query).toEqual(["mix"]);
      expect(entryMatches(entry, query), query).toBe(true);
    }
  });
});

