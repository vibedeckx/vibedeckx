import { describe, expect, it, vi } from "vitest";
import { listCommanderSessions, titleMatchScore, type CommanderSessionDeps } from "./commander-agent-sessions.js";
import type { AgentSessionActivity, AgentSessionActivityFilter } from "./storage/types.js";
import type { ProxyResult } from "./utils/remote-proxy.js";

// What each machine answers to the alive read; a missing machine is offline.
const workers = vi.hoisted(() => ({ alive: new Map<string, Array<{ id: string; status: string; branch: string | null; title?: string }>>() }));
vi.mock("./utils/remote-proxy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./utils/remote-proxy.js")>()),
  proxyToRemoteAuto: vi.fn(async (serverId: string): Promise<ProxyResult> => {
    const sessions = workers.alive.get(serverId);
    return sessions ? { ok: true, status: 200, data: { sessions } } : { ok: false, status: 0, data: null } as ProxyResult;
  }),
}));

const id = (remote: string) => `remote-srv-p1-${remote}`;
const row = (remote: string, over: Partial<AgentSessionActivity> = {}): AgentSessionActivity => ({
  id: id(remote), projectId: "p1", branch: "dev", status: "stopped", title: null, target: "srv",
  workspace: { target: "srv", branch: "dev" }, worktreePath: null, checkoutDeletedAt: null, checkoutStatus: null,
  binding: "legacy", agentType: "claude-code", model: null, lastActiveAt: 1, lastUserMessageAt: null,
  lastCompletedAt: null, favoritedAt: null, ...over,
} as AgentSessionActivity);

function deps(rows: AgentSessionActivity[], bindLiveSession: CommanderSessionDeps["bindLiveSession"] = async () => {}): CommanderSessionDeps {
  return {
    reverseConnectManager: null,
    bindLiveSession,
    storage: {
      projectRemotes: { getByProject: async () => [{ remote_server_id: "srv", remote_path: "/repo" }] },
      searchCache: {
        listRemoteSessionActivityByProject: async (_p: string, _l: number, _c: unknown, filter?: AgentSessionActivityFilter) =>
          rows
            .filter((r) => filter?.branch === undefined || r.branch === filter.branch)
            .filter((r) => !filter?.titleQuery || (r.title ?? "").toLowerCase().includes(filter.titleQuery.toLowerCase()))
            .sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0)),
      },
    } as unknown as CommanderSessionDeps["storage"],
  };
}

describe("titleMatchScore", () => {
  it("ranks exact above fragment above a loose wording, and rejects the unrelated", () => {
    const title = "Fix login redirect loop";
    const exact = titleMatchScore(title, "fix login redirect loop");
    const fragment = titleMatchScore(title, "redirect loop");
    const loose = titleMatchScore(title, "the login loop fix");
    expect(exact).toBeGreaterThan(fragment);
    expect(fragment).toBeGreaterThan(loose);
    expect(loose).toBeGreaterThanOrEqual(0.4);
    expect(titleMatchScore(title, "database migration")).toBeLessThan(0.4);
    expect(titleMatchScore(null, "anything")).toBe(0);
  });

  it("matches a near-miss in a language written without spaces", () => {
    expect(titleMatchScore("侧边栏会话列表性能优化", "侧边栏性能")).toBeGreaterThanOrEqual(0.4);
    expect(titleMatchScore("侧边栏会话列表性能优化", "通知铃声")).toBeLessThan(0.4);
  });

  it("tolerates a typo", () => {
    expect(titleMatchScore("Refactor notification service", "notifcation service")).toBeGreaterThanOrEqual(0.4);
  });
});

describe("listCommanderSessions", () => {
  const rows = [
    row("a", { title: "Fix login redirect loop", lastActiveAt: 30, status: "running" }),
    row("b", { title: "Sidebar polish", lastActiveAt: 20 }),
    row("c", { title: "Billing export", lastActiveAt: 10, branch: "feat" }),
    row("d", { title: "Old cleanup", lastActiveAt: 5, status: "running" }),
  ];

  it("lists this workspace by default and marks liveness from the machine", async () => {
    workers.alive = new Map([["srv", [{ id: "a", status: "running", branch: "dev" }, { id: "b", status: "stopped", branch: "dev" }]]]);
    const result = await listCommanderSessions(deps(rows), { projectId: "p1", branch: "dev" });
    expect(result.liveness).toBe("live");
    expect(result.sessions.map((s) => s.sessionId)).toEqual([id("a"), id("b"), id("d")]);
    expect(result.sessions.map((s) => s.processAlive)).toEqual([true, true, false]);
    // The catalog still said "running", but its machine reports no such process.
    expect(result.sessions[2].status).toBe("stopped");
  });

  it("filters by running and by alive, across the project when asked", async () => {
    workers.alive = new Map([["srv", [
      { id: "a", status: "running", branch: "dev" }, { id: "c", status: "stopped", branch: "feat" },
    ]]]);
    const running = await listCommanderSessions(deps(rows), { projectId: "p1", branch: "dev", scope: "project", state: "running" });
    expect(running.sessions.map((s) => s.sessionId)).toEqual([id("a")]);
    const alive = await listCommanderSessions(deps(rows), { projectId: "p1", branch: "dev", scope: "project", state: "alive" });
    expect(alive.sessions.map((s) => [s.sessionId, s.inThisWorkspace])).toEqual([[id("a"), true], [id("c"), false]]);
  });

  it("maps a live session the catalog has not caught up with, then lists it", async () => {
    workers.alive = new Map([["srv", [{ id: "new", status: "running", branch: "dev", title: "Just started" }]]]);
    const bind = vi.fn(async () => {});
    const result = await listCommanderSessions(deps(rows, bind), { projectId: "p1", branch: "dev", state: "alive" });
    expect(result.sessions.map((s) => s.title)).toEqual(["Just started"]);
    expect(bind).toHaveBeenCalledWith(expect.objectContaining({
      localSessionId: id("new"), remoteServerId: "srv", remoteSessionId: "new", branch: "dev", remotePath: "/repo",
    }));
  });

  it("leaves out a live session that cannot be mapped, and says so", async () => {
    workers.alive = new Map([["srv", [{ id: "new", status: "running", branch: "dev", title: "Just started" }]]]);
    const result = await listCommanderSessions(
      deps(rows, async () => { throw new Error("conflicting workspace identity"); }),
      { projectId: "p1", branch: "dev", state: "alive" },
    );
    expect(result.sessions).toEqual([]);
    expect(result.unlinked).toBe(1);
    expect(result.note).toMatch(/1 live session is not listed/);
  });

  it("falls back to the catalog when the machine cannot be asked", async () => {
    workers.alive = new Map();
    const result = await listCommanderSessions(deps(rows), { projectId: "p1", branch: "dev", state: "alive" });
    expect(result.liveness).toBe("cached");
    expect(result.sessions.map((s) => [s.sessionId, s.processAlive])).toEqual([[id("a"), null], [id("d"), null]]);
  });

  it("finds a session from loose wording, best match first", async () => {
    workers.alive = new Map([["srv", []]]);
    const result = await listCommanderSessions(deps(rows), { projectId: "p1", branch: "dev", query: "the login loop fix" });
    expect(result.titleMatch).toBe("matched");
    expect(result.sessions.map((s) => s.sessionId)).toEqual([id("a")]);
  });

  it("returns the recent sessions, flagged, when no title resembles the query", async () => {
    workers.alive = new Map([["srv", []]]);
    const result = await listCommanderSessions(deps(rows), { projectId: "p1", branch: "dev", query: "kubernetes" });
    expect(result.titleMatch).toBe("none");
    expect(result.sessions).toHaveLength(3);
    expect(result.note).toMatch(/scope "project"/);
  });
});
