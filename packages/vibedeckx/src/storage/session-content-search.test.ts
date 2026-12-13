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
});
