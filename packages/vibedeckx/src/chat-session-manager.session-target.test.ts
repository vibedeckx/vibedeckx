import { describe, expect, it, vi } from "vitest";
import { ChatSessionManager } from "./chat-session-manager.js";
import { openTurn } from "./commander-turn.js";
import { chatPlanSchema } from "./chat-plan.js";
import { EventBus } from "./event-bus.js";
import type { AgentSessionManager } from "./agent-session-manager.js";
import type { RemotePatchCache } from "./remote-patch-cache.js";
import type { RemoteSessionInfo } from "./server-types.js";
import type { Storage } from "./storage/types.js";
import type { ProxyResult } from "./utils/remote-proxy.js";

// The machine "srv": which sessions are alive there, and every message it was sent.
const worker = vi.hoisted(() => ({
  alive: null as null | Array<{ id: string; status: string; branch: string | null }>,
  sent: [] as string[],
  /** Machines that do not answer the alive read. */
  silent: new Set<string>(),
  /** When set, the alive read waits for it. */
  gate: null as null | Promise<void>,
}));
vi.mock("./utils/remote-proxy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./utils/remote-proxy.js")>()),
  proxyToRemoteAuto: vi.fn(async (server: string, method: string, path: string): Promise<ProxyResult> => {
    if (path.startsWith("/api/path/agent-sessions/alive")) {
      await worker.gate;
      if (worker.silent.has(server)) return { ok: false, status: 0, data: null } as ProxyResult;
      // "srv" holds the sessions under test; any other machine reports none of its own.
      if (server !== "srv") return { ok: true, status: 200, data: { sessions: [] } };
      return worker.alive ? { ok: true, status: 200, data: { sessions: worker.alive } } : { ok: false, status: 0, data: null } as ProxyResult;
    }
    if (path.endsWith("/history-head")) return { ok: true, status: 200, data: { status: "stopped", latestEntryIndex: 3 } };
    if (method === "POST" && path.endsWith("/message")) {
      worker.sent.push(path.split("/")[3]);
      return { ok: true, status: 200, data: {} };
    }
    return { ok: true, status: 200, data: { session: { status: "stopped" }, messages: [{ type: "assistant", content: `from ${path.split("/")[3]}` }] } };
  }),
}));
vi.mock("./remote-agent-sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./remote-agent-sessions.js")>()),
  ensureRemoteAgentStream: vi.fn(),
  generateAndPushRemoteSessionTitle: vi.fn(async () => {}),
}));

const id = (remote: string) => `remote-srv-p1-${remote}`;

/**
 * Which session Commander reads and messages: this workspace's by default, any
 * session of the project by id — and one outside the workspace only with the
 * user's approval.
 */
describe("commander agent session targeting", () => {
  type Session = { remote: string; branch: string | null; title?: string };
  function makeTools(sessions: Session[], opts: { unmapped?: string[]; unbindable?: boolean; machines?: string[] } = {}) {
    worker.sent = [];
    worker.silent = new Set();
    worker.gate = null;
    // Sessions the hub has no mapping for yet (a test maps one by removing it).
    const unmapped = new Set(opts.unmapped ?? []);
    const storage = {
      projectRemotes: {
        getByProject: vi.fn(async () => (opts.machines ?? ["srv"]).map((machine) => ({ remote_server_id: machine, remote_path: "/repo" }))),
      },
      remoteSessionMappings: {
        // Binding a live session the hub has not mapped: refused when `unbindable`.
        getByLocal: vi.fn(async () => {
          if (opts.unbindable) throw new Error("conflicting workspace identity");
          return { workspace_checkout_id: "bound" };
        }),
        getAuthorizedByLocal: vi.fn(async (local: string, projectId: string) => {
          const found = sessions.find((s) => id(s.remote) === local && !unmapped.has(s.remote));
          return found && projectId === "p1"
            ? { local_session_id: local, project_id: "p1", remote_server_id: "srv", remote_session_id: found.remote, branch: found.branch }
            : undefined;
        }),
      },
      searchCache: {
        updateRemoteSessionActivity: vi.fn(async () => true),
        listRemoteSessionActivityByProject: vi.fn(async (_p: string, _l: number, _c: unknown, filter?: { branch?: string | null }) =>
          sessions
            .filter((s) => !unmapped.has(s.remote) && (filter?.branch === undefined || s.branch === filter.branch))
            .map((s, index) => ({
              id: id(s.remote), projectId: "p1", branch: s.branch, status: "stopped", title: s.title ?? null,
              target: "srv", agentType: "claude-code", lastActiveAt: index + 1,
            }))),
      },
    } as unknown as Storage;
    const remoteSessionMap = new Map<string, RemoteSessionInfo>(
      sessions.filter((s) => !unmapped.has(s.remote))
        .map((s) => [id(s.remote), { remoteServerId: "srv", remoteSessionId: s.remote, branch: s.branch }]),
    );
    const manager = new ChatSessionManager(storage, {
      getSessionByBranch: () => null, getSessionsByProject: () => [],
    } as unknown as AgentSessionManager, remoteSessionMap, new Map(), { get: () => undefined } as unknown as RemotePatchCache);
    const bus = new EventBus();
    manager.setEventBus(bus);
    const chatId = manager.getOrCreateSession("p1", "dev", "u1");
    const chat = manager.getSession(chatId)!;
    // Tools only ever run inside a turn's stream; the user is watching it.
    chat.turn = { ...openTurn({ source: "user", content: "go" }, "turn-1"), inbox: [], userPresent: true };
    const delivered: string[] = [];
    vi.spyOn(manager as unknown as { deliver: (id: string, arrival: { content: string }) => void }, "deliver")
      .mockImplementation((_id, arrival) => { delivered.push(arrival.content); });
    type Tool = {
      execute: (input: unknown, options: unknown) => Promise<Record<string, unknown>>;
      needsApproval: (input: unknown, options: { toolCallId: string }) => boolean | Promise<boolean>;
    };
    const tools = () => (manager as unknown as {
      createTools: (projectId: string, branch: string | null, sessionId?: string) => Record<string, Tool>;
    }).createTools("p1", "dev", chatId);
    let calls = 0;
    type SendInput = { message: string; sessionId?: string; stepId?: string };
    const approval = (input: SendInput, toolCallId = `call-${++calls}`) =>
      tools().sendToAgentSession.needsApproval(input, { toolCallId });
    const execute = (input: SendInput, toolCallId: string, abortSignal?: AbortSignal) =>
      tools().sendToAgentSession.execute(input, { toolCallId, messages: [], abortSignal });
    /** The user's decision on the card of `toolCallId`, as the approval route delivers it. */
    const decide = (toolCallId: string, approved: boolean, edits?: unknown) => {
      // A second, undecided approval keeps the turn parked: no stream resumes.
      chat.pendingApproval = {
        baseMessages: [], responseMessages: [], approvalIds: ["a1", "other"], decisions: new Map(),
        entryIndexByApprovalId: new Map(), toolCallIdByApprovalId: new Map([["a1", toolCallId]]),
      } as unknown as typeof chat.pendingApproval;
      return manager.resolveToolApproval(chatId, "a1", approved, edits);
    };
    return {
      manager, chat, bus, delivered, approval, execute, unmapped, decide,
      /** The call as the model stream makes it: checked for approval, then (the user agreeing) run. */
      send: async (input: SendInput) => {
        const toolCallId = `call-${++calls}`;
        const asked = await approval(input, toolCallId);
        return { asked, ...(await execute(input, toolCallId)) };
      },
      read: (input: { sessionId?: string } = {}) => tools().getAgentConversation.execute({ tailMessages: 5, ...input }, { toolCallId: "read", messages: [] }),
      list: (input: Record<string, unknown>) => tools().listAgentSessions.execute({ scope: "workspace", state: "all", limit: 20, ...input }, { toolCallId: "list", messages: [] }),
    };
  }

  it("never falls back to another workspace's session", async () => {
    worker.alive = [];
    const { send, read } = makeTools([{ remote: "other", branch: "feat" }]);
    expect(await send({ message: "go" })).toMatchObject({ success: false, message: expect.stringContaining("spawnAgentSession") });
    expect(worker.sent).toEqual([]);
    expect(await read()).toMatchObject({ remote: null });
  });

  it("sends to this workspace's session without asking", async () => {
    worker.alive = [{ id: "mine", status: "stopped", branch: "dev" }];
    const { send } = makeTools([{ remote: "other", branch: "feat" }, { remote: "mine", branch: "dev" }]);
    expect(await send({ message: "go" })).toMatchObject({ asked: false, success: true, agentSessionId: id("mine") });
    expect(worker.sent).toEqual(["mine"]);
  });

  it("several live sessions here: the user picks one on the card, and it goes there", async () => {
    worker.alive = [{ id: "a", status: "stopped", branch: "dev" }, { id: "b", status: "running", branch: "dev" }];
    const { approval, execute, decide, chat } = makeTools([{ remote: "a", branch: "dev", title: "Fix login" }, { remote: "b", branch: "dev", title: "Sidebar" }]);
    expect(await approval({ message: "go" }, "call-c")).toBe(true);
    // The card offers exactly the candidates.
    expect(chat.dispatchTargets.get("call-c")?.candidates?.map((c) => c.title).sort()).toEqual(["Fix login", "Sidebar"]);
    // Approving without a pick, or with a session that was not offered, is refused.
    expect(() => decide("call-c", true)).toThrow(/Choose one/);
    expect(() => decide("call-c", true, { sessionId: id("zzz") })).toThrow(/Choose one/);
    expect(decide("call-c", true, { sessionId: id("a") })).toBe(true);
    expect(await execute({ message: "go" }, "call-c")).toMatchObject({
      success: true, agentSessionId: id("a"), chosenByUser: { sessionId: id("a"), title: "Fix login" },
    });
    expect(worker.sent).toEqual(["a"]);
  });

  it("a declined choice sends nothing", async () => {
    worker.alive = [{ id: "a", status: "stopped", branch: "dev" }, { id: "b", status: "running", branch: "dev" }];
    const { approval, decide, chat } = makeTools([{ remote: "a", branch: "dev" }, { remote: "b", branch: "dev" }]);
    expect(await approval({ message: "go" }, "call-d")).toBe(true);
    expect(decide("call-d", false)).toBe(true);
    expect(chat.dispatchTargets.has("call-d")).toBe(false);
    expect(worker.sent).toEqual([]);
  });

  it("naming a session skips the choice", async () => {
    worker.alive = [{ id: "a", status: "stopped", branch: "dev" }, { id: "b", status: "running", branch: "dev" }];
    const { send } = makeTools([{ remote: "a", branch: "dev" }, { remote: "b", branch: "dev" }]);
    expect(await send({ message: "go", sessionId: id("a") })).toMatchObject({ asked: false, success: true });
    expect(worker.sent).toEqual(["a"]);
  });

  it("does not guess when a live session here cannot be linked", async () => {
    // The only live session is one the hub cannot map; an older one is mapped.
    worker.alive = [{ id: "live", status: "running", branch: "dev" }];
    const lone = makeTools([{ remote: "old", branch: "dev" }, { remote: "live", branch: "dev" }], { unmapped: ["live"], unbindable: true });
    expect(await lone.send({ message: "go" })).toMatchObject({ success: false, message: expect.stringContaining("cannot be reached") });
    expect(worker.sent).toEqual([]);

    // Two live, one of them unlinked: the linked one is not "the only one".
    worker.alive = [{ id: "a", status: "stopped", branch: "dev" }, { id: "live", status: "running", branch: "dev" }];
    const pair = makeTools([{ remote: "a", branch: "dev", title: "Fix login" }, { remote: "live", branch: "dev" }], { unmapped: ["live"], unbindable: true });
    const result = await pair.send({ message: "go" });
    expect(result).toMatchObject({ success: false, candidates: [{ sessionId: id("a") }] });
    expect(worker.sent).toEqual([]);
    // Naming the reachable one still works.
    expect(await pair.send({ message: "go", sessionId: id("a") })).toMatchObject({ success: true });
    expect(worker.sent).toEqual(["a"]);
  });

  it("with no session known to the hub, a live one on the machine is not mistaken for none", async () => {
    worker.alive = [{ id: "live", status: "running", branch: "dev" }];
    const { send } = makeTools([{ remote: "live", branch: "dev" }], { unmapped: ["live"], unbindable: true });
    const result = await send({ message: "go" });
    expect(result).toMatchObject({ success: false, message: expect.stringContaining("cannot be reached") });
    expect(result.message).not.toMatch(/spawnAgentSession/);
    expect(worker.sent).toEqual([]);
  });

  it("one machine not answering leaves 'the only live session' unproven", async () => {
    // "srv" reports one live session; the other machine, which may hold the
    // second session's process, does not answer.
    worker.alive = [{ id: "a", status: "stopped", branch: "dev" }];
    const { send, approval, chat } = makeTools([{ remote: "a", branch: "dev" }, { remote: "b", branch: "dev" }], { machines: ["srv", "srv2"] });
    worker.silent = new Set(["srv2"]);
    // Both sessions are offered rather than the one that happened to answer.
    expect(await approval({ message: "go" }, "call-p")).toBe(true);
    expect(chat.dispatchTargets.get("call-p")?.candidates).toHaveLength(2);
    expect(worker.sent).toEqual([]);
    // With both answering, the single live session is the target.
    worker.silent = new Set();
    expect(await send({ message: "go" })).toMatchObject({ success: true, agentSessionId: id("a") });
  });

  it("a stop before the message goes out sends nothing", async () => {
    worker.alive = [{ id: "mine", status: "stopped", branch: "dev" }];
    const { approval, execute } = makeTools([{ remote: "mine", branch: "dev" }]);
    const stop = new AbortController();
    expect(await approval({ message: "go" }, "call-s")).toBe(false);
    stop.abort();
    expect(await execute({ message: "go" }, "call-s", stop.signal)).toMatchObject({ success: false, message: expect.stringContaining("Stopped by the user") });
    expect(worker.sent).toEqual([]);
  });

  it("a named session of another workspace always asks, and is delivered once approved", async () => {
    worker.alive = [];
    const { send, read } = makeTools([{ remote: "mine", branch: "dev" }, { remote: "other", branch: "feat" }]);
    expect(await send({ message: "go", sessionId: id("other") })).toMatchObject({ asked: true, success: true, agentSessionId: id("other") });
    expect(worker.sent).toEqual(["other"]);
    // Reading it needs no approval.
    expect(await read({ sessionId: id("other") })).toMatchObject({ remote: { sessionId: id("other") } });
  });

  it("a confirmed plan does not cover a message to another workspace", async () => {
    worker.alive = [];
    const { chat, approval } = makeTools([{ remote: "mine", branch: "dev" }, { remote: "other", branch: "feat" }]);
    chat.turn!.userPresent = false;
    const plan = chatPlanSchema.parse({
      goal: "Fix", completionCriteria: ["Done"], steps: [{ id: "fix", title: "Have the agent fix it", dispatch: true }],
    });
    // The user confirmed it on its card.
    chat.planState.needsConfirmation(plan);
    chat.planState.apply(plan);
    // Without the plan this unattended stream would ask even for this workspace's session.
    expect(await approval({ message: "go", sessionId: id("mine") })).toBe(true);
    expect(await approval({ message: "go", sessionId: id("other"), stepId: "fix" })).toBe(true);
    expect(await approval({ message: "again", sessionId: id("other"), stepId: "fix" })).toBe(true);
    // The step's slot was not spent on them: this workspace's session still goes out on it.
    expect(await approval({ message: "go", sessionId: id("mine"), stepId: "fix" })).toBe(false);
  });

  it("refuses a session that only became resolvable after the approval check", async () => {
    worker.alive = [];
    const { approval, execute, unmapped } = makeTools(
      [{ remote: "mine", branch: "dev" }, { remote: "other", branch: "feat" }], { unmapped: ["other"] },
    );
    // Unknown at the check: nothing to approve.
    expect(await approval({ message: "go", sessionId: id("other") }, "call-x")).toBe(false);
    // The mapping lands before the call runs (e.g. the UI listed the session).
    unmapped.delete("other");
    expect(await execute({ message: "go", sessionId: id("other") }, "call-x")).toMatchObject({ success: false });
    expect(worker.sent).toEqual([]);
  });

  it("another workspace's task reports back here, named, and leaves this workspace's target alone", async () => {
    worker.alive = [{ id: "mine", status: "stopped", branch: "dev" }];
    const { send, read, bus, delivered } = makeTools([{ remote: "mine", branch: "dev" }, { remote: "other", branch: "feat" }]);
    await send({ message: "over there", sessionId: id("other") });
    bus.emit({ type: "session:taskCompleted", projectId: "p1", branch: "feat", sessionId: id("other"), summaryText: "done", turnEndEntryIndex: 9 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(delivered).toHaveLength(1);
    // The event says which session it was, to follow up with by id.
    expect(delivered[0]).toContain(`Session: ${id("other")}`);
    expect(await read()).toMatchObject({ remote: { sessionId: id("mine") } });
    expect(await send({ message: "next" })).toMatchObject({ asked: false, success: true, agentSessionId: id("mine") });
    expect(worker.sent).toEqual(["other", "mine"]);
  });

  it("having messaged one session does not make it the default among several", async () => {
    worker.alive = [{ id: "a", status: "stopped", branch: "dev" }, { id: "b", status: "stopped", branch: "dev" }];
    const { send } = makeTools([{ remote: "a", branch: "dev" }, { remote: "b", branch: "dev" }]);
    expect(await send({ message: "go", sessionId: id("a") })).toMatchObject({ success: true });
    // The next unnamed message is again the user's to place.
    expect(await send({ message: "and then" })).toMatchObject({ asked: true, success: false });
    expect(worker.sent).toEqual(["a"]);
  });

  it("with none live, sends only when the workspace has a single session", async () => {
    worker.alive = [];
    const lone = makeTools([{ remote: "only", branch: "dev" }, { remote: "other", branch: "feat" }]);
    expect(await lone.send({ message: "go" })).toMatchObject({ success: true, agentSessionId: id("only") });

    const several = makeTools([{ remote: "old", branch: "dev", title: "Old" }, { remote: "new", branch: "dev", title: "New" }]);
    expect(await several.approval({ message: "go" }, "call-n")).toBe(true);
    expect(several.chat.dispatchTargets.get("call-n")?.candidates).toHaveLength(2);
    expect(worker.sent).toEqual([]);
    // A read may still settle for the most recent.
    expect(await several.read()).toMatchObject({ remote: { sessionId: id("new") } });
  });

  it("rejects an id that is not a session of this project", async () => {
    worker.alive = [];
    const { send, read } = makeTools([{ remote: "mine", branch: "dev" }]);
    expect(await send({ message: "go", sessionId: "remote-srv-p2-x" })).toMatchObject({ asked: false, success: false, message: expect.stringContaining("listAgentSessions") });
    expect(await read({ sessionId: "remote-srv-p2-x" })).toMatchObject({ remote: null, message: expect.stringContaining("listAgentSessions") });
    expect(worker.sent).toEqual([]);
  });

  it("lists sessions and resolves loose wording to an id", async () => {
    worker.alive = [{ id: "a", status: "running", branch: "dev" }];
    const { list } = makeTools([{ remote: "a", branch: "dev", title: "Fix login redirect loop" }, { remote: "b", branch: "dev", title: "Sidebar polish" }]);
    expect(await list({ state: "running" })).toMatchObject({ sessions: [{ sessionId: id("a"), status: "running", processAlive: true }] });
    expect(await list({ query: "login loop bug fix" })).toMatchObject({ titleMatch: "matched", sessions: [{ sessionId: id("a") }] });
  });
});
