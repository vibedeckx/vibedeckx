import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dispatchContentSearch,
  rankContentSearch,
  type ContentSearchProxy,
  type ContentSearchTarget,
} from "./content-search-dispatch.js";
import { entrySearchText, excerptEntry } from "./session-content-search.js";
import type { Storage } from "./storage/types.js";

const storage = {
  remoteSessionMappings: { getByLocal: async () => ({}) },
} as unknown as Storage;

const target = (projectId: string, machine: string): ContentSearchTarget => ({
  projectId, projectName: `name-${projectId}`, remoteServerId: machine, machineName: `m-${machine}`, remotePath: `/srv/${projectId}`,
});

const hit = (id: string, extra: Record<string, unknown> = {}) => ({
  id, branch: "dev", title: null, status: "stopped", agentType: "claude-code", lastActiveAt: 1, hitCount: 1,
  matches: [{ entryIndex: 3, kind: "assistant", excerpt: "x" }], ...extra,
});

describe("dispatchContentSearch", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs one machine's projects serially and different machines in parallel", async () => {
    vi.useFakeTimers();
    const log: string[] = [];
    const active = new Map<string, number>();
    let maxPerMachine = 0;
    let maxOverall = 0;
    const proxy: ContentSearchProxy = async (machine, _method, _path, body) => {
      const project = (body as { path: string }).path;
      active.set(machine, (active.get(machine) ?? 0) + 1);
      maxPerMachine = Math.max(maxPerMachine, active.get(machine)!);
      maxOverall = Math.max(maxOverall, [...active.values()].reduce((a, b) => a + b, 0));
      log.push(`start ${project}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
      active.set(machine, active.get(machine)! - 1);
      log.push(`end ${project}`);
      return { ok: true, status: 200, data: { sessions: [hit(`s-${project}`)] } };
    };
    const run = dispatchContentSearch({
      storage, proxy, query: "q", maxSessions: 5, budgetMs: 5_000,
      targets: [target("a", "m1"), target("b", "m1"), target("c", "m2")],
    });
    await vi.advanceTimersByTimeAsync(250);
    const result = await run;
    expect(maxPerMachine).toBe(1);
    expect(maxOverall).toBe(2);
    expect(log.indexOf("end /srv/a")).toBeLessThan(log.indexOf("start /srv/b"));
    expect(result.sessions.map((session) => session.id).sort()).toEqual([
      "remote-m1-a-s-/srv/a", "remote-m1-b-s-/srv/b", "remote-m2-c-s-/srv/c",
    ]);
    expect(result.incomplete).toEqual([]);
  });

  it("returns partial results at the budget: in-flight is timed out, unsent is not searched", async () => {
    vi.useFakeTimers();
    const timeouts: number[] = [];
    const proxy: ContentSearchProxy = async (machine, _method, _path, _body, opts) => {
      timeouts.push(opts?.timeoutMs ?? -1);
      const delay = machine === "fast" ? 100 : 4_000;
      await new Promise((resolve) => setTimeout(resolve, delay));
      return { ok: true, status: 200, data: { sessions: [hit(`s-${machine}`)] } };
    };
    const run = dispatchContentSearch({
      storage, proxy, query: "q", maxSessions: 5, budgetMs: 5_000,
      targets: [target("a", "slow"), target("b", "slow"), target("c", "fast")],
    });
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await run;
    expect(result.sessions.map((session) => session.id).sort()).toEqual(["remote-fast-c-s-fast", "remote-slow-a-s-slow"]);
    expect(result.incomplete).toEqual([
      expect.objectContaining({ projectId: "b", machineName: "m-slow", reason: "timed out" }),
    ]);
    // Each request's timeout is what is left of the budget.
    expect(timeouts[0]).toBe(5_000);
    expect(timeouts.at(-1)).toBe(1_000);
  });

  it("never sends what the budget has no time left for", async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const proxy: ContentSearchProxy = async (_machine, _method, _path, body) => {
      sent.push((body as { path: string }).path);
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      return { ok: true, status: 200, data: { sessions: [] } };
    };
    const run = dispatchContentSearch({
      storage, proxy, query: "q", maxSessions: 5, budgetMs: 2_000,
      targets: [target("a", "m"), target("b", "m")],
    });
    await vi.advanceTimersByTimeAsync(4_000);
    const result = await run;
    expect(sent).toEqual(["/srv/a"]);
    expect(result.incomplete.map((entry) => [entry.projectId, entry.reason])).toEqual([["a", "timed out"], ["b", "not searched"]]);
  });

  it("reports offline and old workers, and skips unregistrable sessions", async () => {
    const proxy: ContentSearchProxy = async (machine) => {
      if (machine === "off") return { ok: false, status: 503, data: null, errorCode: "network_error" };
      if (machine === "old") return { ok: false, status: 404, data: { error: "not found" } };
      return { ok: true, status: 200, data: { sessions: [hit("s1")] } };
    };
    const unseen = { remoteSessionMappings: { getByLocal: async () => undefined } } as unknown as Storage;
    const registered: string[] = [];
    const result = await dispatchContentSearch({
      storage: unseen, proxy, query: "q", maxSessions: 5, budgetMs: 1_000,
      registerSession: async (session) => { registered.push(session.localSessionId); },
      targets: [target("a", "off"), target("b", "old"), target("c", "ok")],
    });
    expect(result.incomplete.map((entry) => [entry.machineName, entry.reason])).toEqual([["m-off", "offline"], ["m-old", "worker too old"]]);
    expect(registered).toEqual(["remote-ok-c-s1"]);
    expect(result.sessions[0]).toMatchObject({ id: "remote-ok-c-s1", projectId: "c", target: "ok" });
  });
});

describe("dispatchContentSearch failures", () => {
  it("keeps other machines' results when one target's storage lookup throws", async () => {
    const throwing = {
      remoteSessionMappings: { getByLocal: async (id: string) => { if (id.includes("-bad-")) throw new Error("db"); return {}; } },
    } as unknown as Storage;
    const proxy: ContentSearchProxy = async (machine) => ({ ok: true, status: 200, data: { sessions: [hit(`s-${machine}`)] } });
    const registered: string[] = [];
    const result = await dispatchContentSearch({
      storage: throwing, proxy, query: "q", maxSessions: 5, budgetMs: 1_000,
      registerSession: async (session) => { registered.push(session.localSessionId); },
      targets: [target("bad", "m1"), target("good", "m2")],
    });
    // A failed lookup is treated as unseen and registered, not fatal.
    expect(result.sessions.map((session) => session.id).sort()).toEqual(["remote-m1-bad-s-m1", "remote-m2-good-s-m2"]);
    expect(registered).toEqual(["remote-m1-bad-s-m1"]);
  });

  it("reports a target whose handling throws as incomplete, not as a failed search", async () => {
    const proxy: ContentSearchProxy = async (machine) => ({ ok: true, status: 200, data: { sessions: [hit(`s-${machine}`)] } });
    const unseen = { remoteSessionMappings: { getByLocal: async () => undefined } } as unknown as Storage;
    const result = await dispatchContentSearch({
      storage: unseen, proxy, query: "q", maxSessions: 5, budgetMs: 1_000,
      registerSession: async (session) => { if (session.projectId === "bad") throw new Error("x"); },
      targets: [target("bad", "m1"), target("good", "m2")],
    });
    expect(result.sessions.map((session) => session.projectId)).toEqual(["good"]);
    expect(result.incomplete).toEqual([expect.objectContaining({
      projectId: "bad", machineName: "m-m1", reason: "error", detail: "1 session could not be registered",
    })]);
  });
});

describe("rankContentSearch", () => {
  it("ranks title hits, then hits, then recency, and reports truncation", () => {
    const sessions = [
      { ...hit("a", { hitCount: 9, lastActiveAt: 1 }), id: "a", projectId: "p", target: "m" },
      { ...hit("b", { hitCount: 1, title: "About YL_410_1" }), id: "b", projectId: "p", target: "m" },
      { ...hit("c", { hitCount: 9, lastActiveAt: 5 }), id: "c", projectId: "q", target: "n" },
    ];
    const ranked = rankContentSearch({ sessions, incomplete: [] }, [{ id: "p", name: "P" }, { id: "q", name: "Q" }], "yl_410_1", 2);
    expect(ranked.sessions.map((session) => [session.id, session.projectName, session.targetId])).toEqual([
      ["b", "P", "m"], ["c", "Q", "n"],
    ]);
    expect(ranked.truncated).toBe(true);
    expect(rankContentSearch({ sessions, incomplete: [] }, [], "x", 3).truncated).toBe(false);
  });
});

describe("readable excerpts", () => {
  it("labels entries by kind and never shows raw JSON for known types", () => {
    expect(entrySearchText({ type: "tool_use", tool: "Bash", input: { command: "rg needle", description: "find" } }))
      .toEqual({ type: "tool_use", kind: "Bash", text: "rg needle\nfind" });
    expect(entrySearchText({ type: "tool_use", tool: "Edit", input: { file_path: "a.ts", old_string: "x", new_string: "y" } }).text)
      .toBe("a.ts\nold_string: x\nnew_string: y");
    expect(entrySearchText({ type: "tool_result", tool: "Bash", output: "ok" })).toMatchObject({ kind: "Bash output", text: "ok" });
    expect(entrySearchText({ type: "user", content: [{ type: "text", text: "hi" }, { type: "image", data: "AAAA" }] }))
      .toMatchObject({ kind: "user", text: "hi" });
    expect(entrySearchText({ type: "error", message: "boom" })).toMatchObject({ kind: "error", text: "boom" });
    expect(entrySearchText({ type: "approval_request", changes: [{ path: "a.ts" }, { path: "b.ts", diff: "+DEF" }] }))
      .toMatchObject({ kind: "approval", text: "a.ts\nb.ts\n+DEF" });
    const image = JSON.stringify([{ type: "text", text: "caption" }, { type: "image", source: { type: "base64", data: "AAAA" } }]);
    expect(entrySearchText({ type: "tool_result", tool: "Read", output: image })).toMatchObject({ kind: "Read output", text: "caption" });
    const quoted = excerptEntry({ type: "tool_use", tool: "Bash", input: { command: 'grep "user_id" db.sql' } }, '"user_id"');
    expect(quoted).toMatchObject({ kind: "Bash", excerpt: 'grep "user_id" db.sql' });
  });
});
