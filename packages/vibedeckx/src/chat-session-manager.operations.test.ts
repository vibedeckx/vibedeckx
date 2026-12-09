import { describe, expect, it, vi } from "vitest";
import { ChatSessionManager } from "./chat-session-manager.js";
import { openTurn as newTurn } from "./commander-turn.js";
import { chatPlanSchema } from "./chat-plan.js";

/** A turn whose first stream already took its opening message. */
const openTurn = (...args: Parameters<typeof newTurn>) => ({ ...newTurn(...args), inbox: [] });
import { EventBus } from "./event-bus.js";
import type { AgentSessionManager } from "./agent-session-manager.js";
import type { ProcessManager } from "./process-manager.js";
import type { RemotePatchCache } from "./remote-patch-cache.js";
import type { RemoteExecutorStarts, RemoteStartOutcome, RemoteStartRequest } from "./remote-executor-starts.js";
import type { Storage } from "./storage/types.js";
import type { RemoteSessionLifecycleAdapter } from "./remote-session-lifecycle.js";
import type { RemoteExecutorInfo, RemoteSessionInfo } from "./server-types.js";
import type { ProxyResult } from "./utils/remote-proxy.js";

const proxy = vi.hoisted(() => ({
  handler: null as null | ((method: string, path: string) => Promise<ProxyResult>),
}));
vi.mock("./utils/remote-proxy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./utils/remote-proxy.js")>()),
  proxyToRemoteAuto: vi.fn((_server: string, method: string, path: string) => proxy.handler!(method, path)),
}));
vi.mock("./remote-agent-sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./remote-agent-sessions.js")>()),
  ensureRemoteAgentStream: vi.fn(),
  generateAndPushRemoteSessionTitle: vi.fn(async () => {}),
}));

/**
 * Commander operation identity (P1): a run's result goes back to the chat that
 * started it, exactly once, and nothing else is attributed to it.
 */
const executor = { id: "e1", name: "build", command: "pnpm build", workspace_id: "w1", executor_type: "command", prompt_provider: null, cwd: null, pty: true };

type ToolResult = Record<string, unknown>;

/**
 * The hub runs nothing itself: every project lives on the machine "srv". Its
 * `agent_mode`/`executor_mode` default to the legacy "local" alias, which the
 * commander resolves to that (primary) machine. Unless a test scripts
 * `remoteStart` itself, the machine's worker is emulated: it refuses an
 * executor already `running` there, and otherwise spawns it (`start`, which
 * may observe the spawn via `onSpawn`) under the identity the hub asked for.
 */
const AGENT = "remote-srv-p1-agent-1";

function setup(opts: {
  remote?: boolean;
  /** Called inside the emulated worker's spawn, before the start answers (e.g. an instant exit). */
  onSpawn?: (processId: string) => void;
  /** Processes of this executor already running on the machine. */
  running?: Array<{ processId: string; isRunning: boolean }>;
  remoteStart?: (request: RemoteStartRequest) => Promise<RemoteStartOutcome>;
  /** Whether the hub is still re-delivering the start of this process id. */
  retrying?: (processId: string) => boolean;
  /**
   * The coding agent on the branch, on the machine (its mapping is `id`), for
   * sendToAgentSession: its worker head reports `status` and the latest entry
   * (`entries - 1`, advanced by each of its completions); `send` answers the
   * message POST.
   */
  agent?: { id: string; status: string; entries: number; send?: () => Promise<boolean> };
  /** Run the coding agent on a remote: the branch's remote session. */
  remoteAgent?: boolean;
  /** Commander spawn: the lifecycle start, given the bus. */
  spawn?: (bus: EventBus) => Promise<unknown>;
} = {}) {
  const bus = new EventBus();
  const storage = {
    projects: { getById: vi.fn(async () => ({
      id: "p1", path: "/repo", executor_mode: opts.remote ? "srv" : "local", agent_mode: opts.remoteAgent ? "srv" : "local",
    })) },
    searchCache: { updateRemoteSessionActivity: vi.fn(async () => true) },
    workspaceRegistry: {
      getWorkspaceByProjectBranch: vi.fn(async () => ({ id: "w1" })),
      getWorkspaceById: vi.fn(async () => ({ id: "w1", branch: "dev" })),
    },
    executors: {
      getByWorkspaceId: vi.fn(async () => [executor]),
      getById: vi.fn(async () => executor),
    },
    remoteServers: { getById: vi.fn(async () => ({ id: "srv" })), getAll: vi.fn(async () => []) },
    remoteExecutorProcesses: { markFinished: vi.fn(async () => {}) },
    projectRemotes: {
      getByProjectAndServer: vi.fn(async () => ({ remote_path: "/remote/repo" })),
      getByProject: vi.fn(async () => [{ remote_server_id: "srv", remote_path: "/remote/repo" }]),
    },
  } as unknown as Storage;
  // The emulated worker's spawn of a fresh process.
  const start = vi.fn((processId: string) => { opts.onSpawn?.(processId); });
  const processManager = {} as unknown as ProcessManager;
  const agentSessionManager = {
    emitBranchActivityIfChanged: vi.fn(),
  } as unknown as AgentSessionManager;
  const remoteSessionMap = new Map<string, RemoteSessionInfo>(opts.remoteAgent
    ? [["remote-srv-p1-rs1", { remoteServerId: "srv", remoteSessionId: "rs1", branch: "dev" }]]
    : []);
  const sendUserMessage = vi.fn(opts.agent?.send ?? (async () => true));
  if (opts.agent) {
    const agent = opts.agent;
    remoteSessionMap.set(agent.id, { remoteServerId: "srv", remoteSessionId: "agent-rs", branch: "dev" });
    let latestEntryIndex = agent.entries - 1;
    bus.subscribe((event) => {
      if (event.type === "session:taskCompleted" && event.sessionId === agent.id && typeof event.turnEndEntryIndex === "number") {
        latestEntryIndex = Math.max(latestEntryIndex, event.turnEndEntryIndex);
      }
    });
    proxy.handler = async (method, path) => {
      if (method === "GET" && path.endsWith("/history-head")) {
        return { ok: true, status: 200, data: { status: agent.status, latestEntryIndex, lastTurnEndEntryIndex: latestEntryIndex } };
      }
      if (method === "POST" && path.endsWith("/message")) {
        return await sendUserMessage() ? { ok: true, status: 200, data: {} } : { ok: false, status: 500, data: {} };
      }
      return { ok: true, status: 200, data: {} };
    };
  }
  const remoteExecutorMap = new Map<string, RemoteExecutorInfo>();
  const manager = new ChatSessionManager(storage, agentSessionManager, remoteSessionMap, remoteExecutorMap, {} as RemotePatchCache);
  const lifecycleStart = vi.fn(async () => opts.spawn?.(bus));
  manager.setSessionLifecycle({ start: lifecycleStart } as unknown as RemoteSessionLifecycleAdapter);
  manager.setEventBus(bus);
  const worker = async (request: RemoteStartRequest): Promise<RemoteStartOutcome> => {
    const running = (opts.running ?? []).find((process) => process.isRunning);
    if (running) return { kind: "already_running", processId: running.processId } as RemoteStartOutcome;
    const processId = `remote-e1-${request.processId}`;
    start(processId);
    return { kind: "started", processId } as RemoteStartOutcome;
  };
  const remoteStart = vi.fn(opts.remoteStart ?? worker);
  manager.setRemoteExecutorStarts({ start: remoteStart, isRetrying: vi.fn(opts.retrying ?? (() => false)) } as unknown as RemoteExecutorStarts);

  const chatId = manager.getOrCreateSession("p1", "dev", "u1");
  // Tools only ever run inside a turn's stream.
  manager.getSession(chatId)!.turn = openTurn({ source: "user", content: "go" }, "turn-1");
  const delivered: string[] = [];
  vi.spyOn(manager as unknown as { deliver: (id: string, arrival: { content: string }) => void }, "deliver")
    .mockImplementation((id, arrival) => { if (id === chatId) delivered.push(arrival.content); });

  const tools = (manager as unknown as {
    createTools: (projectId: string, branch: string | null, sessionId?: string) => Record<string, {
      execute?: (input: unknown, options: unknown) => Promise<unknown>;
    }>;
  }).createTools("p1", "dev", chatId);
  const run = (toolCallId: string, input: Record<string, unknown> = {}) => tools.runExecutor.execute?.(
    { executorName: "build", ...input },
    { toolCallId, messages: [], abortSignal: new AbortController().signal },
  ) as Promise<ToolResult>;
  const stop = (processId: string, exitCode = 0) => bus.emit({
    type: "executor:stopped", projectId: "p1", executorId: "e1", processId, exitCode, tailOutput: "done",
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const send = (toolCallId: string, stepId?: string) => tools.sendToAgentSession.execute?.(
    { message: "next task", ...(stepId ? { stepId } : {}) },
    { toolCallId, messages: [], abortSignal: new AbortController().signal },
  ) as Promise<ToolResult>;
  const spawnAgent = (toolCallId: string, extra: { stepId?: string; abortSignal?: AbortSignal } = {}) => tools.spawnAgentSession.execute?.(
    { prompt: "do it", agentType: "claude-code", ...(extra.stepId ? { stepId: extra.stepId } : {}) },
    { toolCallId, messages: [], abortSignal: extra.abortSignal ?? new AbortController().signal },
  ) as Promise<ToolResult>;
  const cancel = (operationId: string) => tools.task_cancel.execute?.(
    { operationId },
    { toolCallId: `cancel-${operationId}`, messages: [], abortSignal: new AbortController().signal },
  ) as Promise<ToolResult>;
  const stopByName = (executorName: string) => tools.stopExecutor.execute?.(
    { executorName },
    { toolCallId: `stop-${executorName}`, messages: [], abortSignal: new AbortController().signal },
  ) as Promise<ToolResult>;
  return { manager, chatId, bus, run, send, spawnAgent, stop, settle, delivered, start, remoteStart, sendUserMessage, cancel, stopByName, remoteExecutorMap, remoteSessionMap, storage };
}

describe("commander executor operations", () => {
  it("does not deliver a run the commander did not start while listening is off", async () => {
    const { stop, settle, delivered } = setup();
    stop("manual-process");
    await settle();
    expect(delivered).toEqual([]);
  });

  it("delivers an unlinked run only after the user opts in, marked as unable to settle a step", async () => {
    const { manager, chatId, stop, settle, delivered } = setup();
    manager.setEventListening(chatId, true);
    stop("manual-process");
    await settle();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatch(/^\[Executor Event: Process Finished\]/);
    expect(delivered[0]).toMatch(/Not started by you/);
    expect(delivered[0]).not.toMatch(/Operation:/);
  });

  it("starting a run does not turn listening on, yet its own result still comes back", async () => {
    const { manager, chatId, run, stop, settle, delivered } = setup();
    const result = await run("call-1");
    expect(result).toMatchObject({ success: true, operationId: "call-1" });
    expect(manager.getEventListening(chatId)).toBe(false);

    stop("manual-process");
    stop(result.processId as string, 1);
    await settle();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatch(/Operation: call-1/);
    expect(delivered[0]).toMatch(/Exit Code: 1 \(failed\)/);
  });

  it("correlates a process that exits before start() returns", async () => {
    let bus: EventBus | undefined;
    const ctx = setup({
      onSpawn: (processId) => bus?.emit({ type: "executor:stopped", projectId: "p1", executorId: "e1", processId, exitCode: 0 }),
    });
    bus = ctx.bus;
    await ctx.run("call-1");
    await ctx.settle();
    expect(ctx.delivered).toHaveLength(1);
    expect(ctx.delivered[0]).toMatch(/Operation: call-1/);
  });

  it("drops duplicate stop events", async () => {
    const { run, stop, settle, delivered } = setup();
    const result = await run("call-1");
    stop(result.processId as string);
    stop(result.processId as string);
    await settle();
    expect(delivered).toHaveLength(1);
  });

  it("re-delivering the same call starts once; a real retry is a new operation", async () => {
    const { run, start, stop, settle, delivered } = setup();
    const [first, again] = await Promise.all([run("call-1"), run("call-1")]);
    const replay = await run("call-1");
    expect(start).toHaveBeenCalledTimes(1);
    expect(again.processId).toBe(first.processId);
    expect(replay).toMatchObject({ processId: first.processId, replayed: true });

    const retry = await run("call-2");
    expect(start).toHaveBeenCalledTimes(2);
    expect(retry.processId).not.toBe(first.processId);

    // The retry finishes first; the first run's late result is still its own.
    stop(retry.processId as string, 0);
    stop(first.processId as string, 1);
    await settle();
    expect(delivered).toHaveLength(2);
    expect(delivered[0]).toMatch(/Operation: call-2[\s\S]*/);
    expect(delivered[0]).toMatch(/Exit Code: 0/);
    expect(delivered[1]).toMatch(/Operation: call-1/);
    expect(delivered[1]).toMatch(/Exit Code: 1/);
  });

  it("does not adopt an executor that is already running", async () => {
    const { run, start, stop, settle, delivered } = setup({ running: [{ processId: "manual-process", isRunning: true }] });
    const result = await run("call-1");
    expect(result).toMatchObject({ success: false, processId: "manual-process" });
    expect(start).not.toHaveBeenCalled();
    stop("manual-process");
    await settle();
    expect(delivered).toEqual([]);
  });

  it("replays a refusal: the same call never becomes a start once the blocker is gone", async () => {
    const running = [{ processId: "manual-process", isRunning: true }];
    const { run, start } = setup({ running });
    expect(await run("call-1")).toMatchObject({ success: false, processId: "manual-process" });
    running.length = 0;
    expect(await run("call-1")).toMatchObject({ success: false, processId: "manual-process", replayed: true });
    expect(start).not.toHaveBeenCalled();
    expect(await run("call-2")).toMatchObject({ success: true });
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("links a run to a plan step and rejects unknown steps", async () => {
    const { manager, chatId, run, stop, settle, delivered } = setup();
    const session = manager.getSession(chatId)!;
    session.planState.apply({
      goal: "Ship", completionCriteria: ["Build passes"], requireConfirmation: false,
      steps: [{ id: "build", title: "Build", status: "pending" }],
    });
    expect(await run("call-0", { stepId: "nope" })).toMatchObject({ success: false });
    const result = await run("call-1", { stepId: "build" });
    expect(result).toMatchObject({ success: true, stepId: "build" });
    stop(result.processId as string);
    await settle();
    expect(delivered[0]).toMatch(`Plan step: build (plan ${session.planState.current!.planId})`);
    expect(delivered[0]).toMatch(/not acceptance/);
  });

  it("a conversation reset detaches its operations", async () => {
    const { manager, chatId, run, stop, settle, delivered } = setup();
    const result = await run("call-1");
    manager.resetSession(chatId);
    stop(result.processId as string);
    await settle();
    expect(delivered).toEqual([]);
  });

  describe("remote", () => {
    it("asks the worker for the identity it registered, and correlates by it", async () => {
      const { chatId, run, remoteStart, stop, settle, delivered } = setup({
        remote: true,
        remoteStart: async (request) => ({ kind: "started", processId: `remote-e1-${request.processId}` }),
      });
      const result = await run("call-1");
      const requested = remoteStart.mock.calls[0][0].processId;
      expect(requested).toBeTruthy();
      // Tags the start with this chat, so only this chat shows its delivery notice.
      expect(remoteStart.mock.calls[0][0].chatSessionId).toBe(chatId);
      expect(result).toMatchObject({ success: true, processId: `remote-e1-${requested}` });
      stop(`remote-e1-${requested}`);
      await settle();
      expect(delivered[0]).toMatch(/Operation: call-1/);
    });

    it("follows the identity an old worker actually used", async () => {
      const { run, stop, settle, delivered } = setup({
        remote: true,
        remoteStart: async () => ({ kind: "started", processId: "remote-e1-worker-chosen" }),
      });
      await run("call-1");
      stop("remote-e1-worker-chosen");
      await settle();
      expect(delivered[0]).toMatch(/Operation: call-1/);
    });

    it("an unknown start is not success, and a later confirmation still reaches this operation", async () => {
      const { bus, run, remoteStart, stop, settle, delivered } = setup({
        remote: true,
        remoteStart: async () => ({ kind: "unknown", error: "Remote server unreachable" }),
      });
      const result = await run("call-1");
      expect(result).toMatchObject({ success: false, startUnknown: true, operationId: "call-1" });
      const processId = `remote-e1-${remoteStart.mock.calls[0][0].processId}`;
      bus.emit({ type: "executor:started", projectId: "p1", executorId: "e1", processId, target: "srv" });
      stop(processId);
      await settle();
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatch(/Operation: call-1/);
    });

    it("a new call resumes this chat's unknown start under the same identity", async () => {
      const outcomes: RemoteStartOutcome["kind"][] = ["unknown", "started"];
      const { run, remoteStart, stop, settle, delivered } = setup({
        remote: true,
        remoteStart: async (request) => outcomes.shift() === "unknown"
          ? { kind: "unknown", error: "Remote server unreachable" }
          : { kind: "started", processId: `remote-e1-${request.processId}` },
      });
      expect(await run("call-1")).toMatchObject({ startUnknown: true });
      const resumed = await run("call-2");
      const [first, second] = remoteStart.mock.calls.map(([request]) => request.processId);
      expect(second).toBe(first);
      expect(resumed).toMatchObject({ success: true, operationId: "call-2", processId: `remote-e1-${first}` });
      // The original call still answers what it saw; the process is the resumer's.
      expect(await run("call-1")).toMatchObject({ startUnknown: true, replayed: true });
      stop(`remote-e1-${first}`);
      await settle();
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatch(/Operation: call-2/);
    });

    describe("hub re-delivers a lost start", () => {
      const retryingOutcome: RemoteStartOutcome = {
        kind: "unknown", error: "Remote connection closed", reason: "connection_closed", retrying: true, deadlineAt: Date.now() + 20 * 60_000,
      };
      const delivery = (
        processId: string, state: "gave_up" | "rejected", error: string,
        more: { mayHaveRun?: boolean } = {},
      ) => ({
        type: "executor:delivery" as const, projectId: "p1",
        delivery: {
          processId, executorId: "e1", executorName: "build", projectId: "p1", remoteServerId: "srv", branch: "dev", state, attempts: 7,
          reason: "timeout" as const, error, nextAttemptAt: null, firstSentAt: Date.now(), deadlineAt: Date.now(),
          mayHaveRun: true, ...more,
        },
      });

      it("tells the model to wait for the event instead of retrying itself", async () => {
        const { run } = setup({ remote: true, remoteStart: async () => retryingOutcome });
        const result = await run("call-1");
        expect(result).toMatchObject({ startUnknown: true, operationId: "call-1" });
        expect(result.message).toMatch(/re-delivering it automatically/);
        expect(result.message).toMatch(/Do not call runExecutor for it again/);
      });

      it("does not report it as unconfirmed while the hub is still delivering it", async () => {
        const { manager, run, delivered } = setup({ remote: true, remoteStart: async () => retryingOutcome, retrying: () => true });
        await run("call-1");
        await manager.reconcileInFlight(Date.now() + 11 * 60_000);
        expect(delivered).toEqual([]);
        expect(manager.getSession(manager.getOrCreateSession("p1", "dev", "u1"))!.pending.isOpen("executor", "call-1")).toBe(true);
      });

      it("answers a second call without sending anything while the hub is delivering", async () => {
        const { run, remoteStart } = setup({ remote: true, remoteStart: async () => retryingOutcome, retrying: () => true });
        await run("call-1");
        const again = await run("call-2");
        expect(remoteStart).toHaveBeenCalledTimes(1);
        expect(again).toMatchObject({ startUnknown: true, operationId: "call-1" });
        expect(again.message).toMatch(/still re-delivering/);
      });

      it("a delivery confirmed later still reaches this operation", async () => {
        const { bus, run, remoteStart, stop, settle, delivered } = setup({ remote: true, remoteStart: async () => retryingOutcome, retrying: () => true });
        await run("call-1");
        const processId = `remote-e1-${remoteStart.mock.calls[0][0].processId}`;
        bus.emit({ type: "executor:started", projectId: "p1", executorId: "e1", processId, target: "srv" });
        stop(processId);
        await settle();
        expect(delivered).toHaveLength(1);
        expect(delivered[0]).toMatch(/Process Finished/);
        expect(delivered[0]).toMatch(/Operation: call-1/);
      });

      it("reports a delivery the hub gave up on, once, as an unknown outcome — and settles it", async () => {
        const { manager, chatId, bus, run, remoteStart, delivered } = setup({ remote: true, remoteStart: async () => retryingOutcome });
        await run("call-1");
        const processId = `remote-e1-${remoteStart.mock.calls[0][0].processId}`;
        bus.emit(delivery(processId, "gave_up", "Request timed out after 30000ms"));
        bus.emit(delivery(processId, "gave_up", "Request timed out after 30000ms"));
        expect(delivered).toHaveLength(1);
        expect(delivered[0]).toMatch(/^\[Executor Event: Delivery Failed\]/);
        expect(delivered[0]).toMatch(/Operation: call-1/);
        expect(delivered[0]).toMatch(/7 attempts; last error: Request timed out/);
        expect(delivered[0]).toMatch(/outcome is unknown/);
        expect(manager.getSession(chatId)!.pending.isOpen("executor", "call-1")).toBe(false);
        // Its identity is released: a new call starts afresh.
        const fresh = await run("call-2");
        expect(fresh).toMatchObject({ operationId: "call-2" });
        expect(remoteStart.mock.calls[1][0].processId).not.toBe(remoteStart.mock.calls[0][0].processId);
      });

      it("says it did not run only when no attempt can have reached the worker", async () => {
        const { bus, run, remoteStart, delivered } = setup({ remote: true, remoteStart: async () => retryingOutcome });
        await run("call-1");
        bus.emit(delivery(`remote-e1-${remoteStart.mock.calls[0][0].processId}`, "gave_up", "Remote server is not connected", { mayHaveRun: false }));
        expect(delivered[0]).toMatch(/did not run/);
        expect(delivered[0]).not.toMatch(/outcome is unknown/);
      });

      it("reports a refusal on re-delivery as a failed start", async () => {
        const { manager, chatId, bus, run, remoteStart, delivered } = setup({ remote: true, remoteStart: async () => retryingOutcome });
        await run("call-1");
        bus.emit(delivery(`remote-e1-${remoteStart.mock.calls[0][0].processId}`, "rejected", "Project not found"));
        expect(delivered).toHaveLength(1);
        expect(delivered[0]).toMatch(/^\[Executor Event: Start Failed\]/);
        expect(delivered[0]).toMatch(/Project not found/);
        // An earlier attempt may have run it: the refusal does not prove otherwise.
        expect(delivered[0]).toMatch(/outcome is unknown/);
        expect(delivered[0]).not.toMatch(/did not run/);
        expect(manager.getSession(chatId)!.pending.isOpen("executor", "call-1")).toBe(false);
      });
    });

    it("a start whose response was lost stays resumable after it is reported as unconfirmed", async () => {
      const outcomes: RemoteStartOutcome["kind"][] = ["unknown", "started"];
      const { manager, run, remoteStart, stop, settle, delivered } = setup({
        remote: true,
        remoteStart: async (request) => outcomes.shift() === "unknown"
          ? { kind: "unknown", error: "Remote server unreachable" }
          : { kind: "started", processId: `remote-e1-${request.processId}` },
      });
      expect(await run("call-1")).toMatchObject({ startUnknown: true });
      // Long after: the reconciler reports it, but does not decide it did not run.
      await manager.reconcileInFlight(Date.now() + 11 * 60_000);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatch(/^\[Executor Event: Start Unconfirmed\]/);
      expect(delivered[0]).toMatch(/Operation: call-1/);
      expect(delivered[0]).not.toMatch(/nothing ran/);
      // The retry the model is told to make resumes the SAME identity — the
      // worker returns the process the lost request spawned (here: it had
      // already finished) instead of running the command a second time.
      const resumed = await run("call-2");
      const [first, second] = remoteStart.mock.calls.map(([request]) => request.processId);
      expect(second).toBe(first);
      expect(resumed).toMatchObject({ success: true, operationId: "call-2", processId: `remote-e1-${first}` });
      stop(`remote-e1-${first}`);
      await settle();
      expect(delivered).toHaveLength(2);
      expect(delivered[1]).toMatch(/Process Finished/);
      expect(delivered[1]).toMatch(/Operation: call-2/);
    });

    it("does not adopt a process already running on the target", async () => {
      const { run, stop, settle, delivered } = setup({
        remote: true,
        remoteStart: async () => ({ kind: "already_running", processId: "remote-e1-manual" }),
      });
      expect(await run("call-1")).toMatchObject({ success: false, processId: "remote-e1-manual" });
      stop("remote-e1-manual");
      await settle();
      expect(delivered).toEqual([]);
    });
  });
});

describe("runExecutor machine choice", () => {
  const twoMachines = (storage: Storage) => vi.mocked(storage.projectRemotes.getByProject).mockResolvedValue([
    { remote_server_id: "srv", remote_path: "/remote/repo", server_name: "ubuntu" },
    { remote_server_id: "srv2", remote_path: "/remote/repo2", server_name: "worker3" },
  ] as never);

  it("refuses to guess when the project has several machines and no remote was given", async () => {
    const { run, storage, remoteStart } = setup({ remote: true });
    twoMachines(storage);
    const result = await run("call-1");
    expect(result).toMatchObject({ success: false, needsRemote: true });
    expect(result.message).toMatch(/ubuntu \(srv\), worker3 \(srv2\)/);
    expect(remoteStart).not.toHaveBeenCalled();
  });

  it("resolves a machine by name and reports it by name", async () => {
    const { run, storage, remoteStart } = setup();
    twoMachines(storage);
    const result = await run("call-1", { remote: "Worker3" });
    expect(result).toMatchObject({ success: true, target: "srv2", machine: "worker3" });
    expect(result.message).toMatch(/on worker3\./);
    expect(remoteStart.mock.calls[0][0]).toMatchObject({ remoteServerId: "srv2", body: { path: "/remote/repo2" } });
  });

  it("rejects a machine the project is not linked to", async () => {
    const { run, storage, remoteStart } = setup();
    twoMachines(storage);
    const result = await run("call-1", { remote: "mac" });
    expect(result).toMatchObject({ success: false });
    expect(result.message).toMatch(/"mac" is not linked/);
    expect(remoteStart).not.toHaveBeenCalled();
  });

  it("uses the only machine the executor is enabled on, and says so", async () => {
    const { run, storage } = setup();
    twoMachines(storage);
    vi.mocked(storage.executors.getByWorkspaceId).mockResolvedValue([{ ...executor, disabled_targets: ["srv"] }] as never);
    const result = await run("call-1");
    expect(result).toMatchObject({ success: true, target: "srv2" });
    expect(result.message).toMatch(/on worker3 \(the only machine it can run on\)/);
  });

  it("refuses an explicit machine the executor is disabled on", async () => {
    const { run, storage, remoteStart } = setup();
    twoMachines(storage);
    vi.mocked(storage.executors.getByWorkspaceId).mockResolvedValue([{ ...executor, disabled_targets: ["srv2"] }] as never);
    const result = await run("call-1", { remote: "worker3" });
    expect(result).toMatchObject({ success: false });
    expect(result.message).toMatch(/disabled on worker3/);
    expect(remoteStart).not.toHaveBeenCalled();
  });
});

describe("agent task completion provenance", () => {
  const completed = (sessionId: string, turnEndEntryIndex?: number) => ({
    type: "session:taskCompleted" as const, projectId: "p1", branch: "dev", sessionId, summaryText: "done", turnEndEntryIndex,
  });

  it("drops an agent-window task while listening is off, delivers a dispatched one", async () => {
    const { bus, send, settle, delivered } = setup({ agent: { id: AGENT, status: "stopped", entries: 4 } });
    bus.emit(completed(AGENT, 3));
    await send("call-1");
    bus.emit(completed(AGENT, 7));
    await settle();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatch(/Operation: call-1/);
  });

  it("a repeated completion of the previous task does not take the next task's place", async () => {
    const { bus, send, settle, delivered } = setup({ agent: { id: AGENT, status: "stopped", entries: 2 } });
    await send("call-1");
    bus.emit(completed(AGENT, 5));
    await send("call-2");
    bus.emit(completed(AGENT, 5));
    bus.emit(completed(AGENT, 9));
    await settle();
    expect(delivered).toHaveLength(2);
    expect(delivered[0]).toMatch(/Operation: call-1/);
    expect(delivered[1]).toMatch(/Operation: call-2/);
  });

  it("is registered before delivery, so a completion during the send still belongs to it", async () => {
    let bus: EventBus | undefined;
    const ctx = setup({
      agent: {
        id: AGENT, status: "stopped", entries: 2,
        send: async () => { bus?.emit(completed(AGENT, 4)); return true; },
      },
    });
    bus = ctx.bus;
    await ctx.send("call-1");
    await ctx.settle();
    expect(ctx.delivered[0]).toMatch(/Operation: call-1/);
  });

  it("a failed delivery claims nothing", async () => {
    const { bus, send, settle, delivered } = setup({
      agent: { id: AGENT, status: "stopped", entries: 2, send: async () => false },
    });
    expect(await send("call-1")).toMatchObject({ success: false });
    bus.emit(completed(AGENT, 5));
    await settle();
    expect(delivered).toEqual([]);
  });

  it("marks an agent-window task as unlinked when the user listens", async () => {
    const { manager, chatId, bus, settle, delivered } = setup();
    manager.setEventListening(chatId, true);
    bus.emit(completed("user-agent", 3));
    await settle();
    expect(delivered[0]).toMatch(/Not started by you/);
  });
});

describe("remote agent dispatch boundary", () => {
  const completed = (turnEndEntryIndex: number) => ({
    type: "session:taskCompleted" as const, projectId: "p1", branch: "dev", sessionId: "remote-srv-p1-rs1",
    summaryText: "done", turnEndEntryIndex,
  });
  const ok = (data: unknown): ProxyResult => ({ ok: true, status: 200, data });

  it("a previous task's completion still in flight is not credited to the new dispatch", async () => {
    // The worker is idle with its last turn ending at 10; the hub has not seen that completion yet.
    proxy.handler = async (method, path) => path.endsWith("/history-head")
      ? ok({ status: "stopped", latestEntryIndex: 10, lastTurnEndEntryIndex: 10 })
      : ok({});
    const { bus, send, settle, delivered } = setup({ remoteAgent: true });
    expect(await send("call-2")).toMatchObject({ success: true });
    bus.emit(completed(10));
    bus.emit(completed(14));
    await settle();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatch(/Operation: call-2/);
  });

  it("falls back to the legacy detail route on workers without history-head", async () => {
    proxy.handler = async (method, path) => {
      if (path.endsWith("/history-head")) return { ok: false, status: 404, data: {} };
      if (method === "GET") {
        return ok({ session: { status: "stopped" }, messages: [
          { type: "user", content: "a", timestamp: 1 },
          { type: "assistant", content: "b", timestamp: 2 },
          { type: "turn_end", timestamp: 3 },
        ] });
      }
      return ok({});
    };
    const { bus, send, settle, delivered } = setup({ remoteAgent: true });
    expect(await send("call-2")).toMatchObject({ success: true });
    bus.emit(completed(2));
    bus.emit(completed(5));
    await settle();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatch(/Operation: call-2/);
  });

  it("does not send when the worker's state cannot be confirmed", async () => {
    proxy.handler = async (method) => method === "GET"
      ? { ok: false, status: 0, data: { error: "unreachable" }, errorCode: "network_error" }
      : ok({});
    const { proxyToRemoteAuto } = await import("./utils/remote-proxy.js");
    vi.mocked(proxyToRemoteAuto).mockClear();
    const { send } = setup({ remoteAgent: true });
    expect(await send("call-2")).toMatchObject({ success: false });
    expect(vi.mocked(proxyToRemoteAuto).mock.calls.some(([, method]) => method === "POST")).toBe(false);
  });
});

describe("spawn completion that outruns registration", () => {
  const completed = (sessionId: string, turnEndEntryIndex: number) => ({
    type: "session:taskCompleted" as const, projectId: "p1", branch: "dev", sessionId, summaryText: "done", turnEndEntryIndex,
  });
  const activated = { kind: "activated", view: { sessionId: "new-agent", userEntryIndex: 0 } };

  it("reaches a listening chat once, as the spawned task", async () => {
    const { manager, chatId, spawnAgent, settle, delivered } = setup({
      spawn: async (bus) => { bus.emit(completed("new-agent", 3)); return activated; },
    });
    manager.setEventListening(chatId, true);
    expect(await spawnAgent("call-1")).toMatchObject({ success: true });
    await settle();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatch(/Operation: call-1/);
  });

  it("two copies of the same early completion still reach a listening chat once", async () => {
    const { manager, chatId, spawnAgent, settle, delivered } = setup({
      spawn: async (bus) => {
        bus.emit(completed("new-agent", 3));
        bus.emit(completed("new-agent", 3));
        return activated;
      },
    });
    manager.setEventListening(chatId, true);
    await spawnAgent("call-1");
    await settle();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatch(/Operation: call-1/);
  });

  it("two copies of an unrelated completion held during the spawn are released once", async () => {
    const { manager, chatId, spawnAgent, settle, delivered } = setup({
      spawn: async (bus) => {
        bus.emit(completed("user-agent", 3));
        bus.emit(completed("user-agent", 3));
        return activated;
      },
    });
    manager.setEventListening(chatId, true);
    await spawnAgent("call-1");
    await settle();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatch(/Not started by you/);
  });

  it("an unrelated completion held during the spawn is released unlinked, once", async () => {
    const { manager, chatId, spawnAgent, settle, delivered } = setup({
      spawn: async (bus) => { bus.emit(completed("user-agent", 3)); return activated; },
    });
    manager.setEventListening(chatId, true);
    await spawnAgent("call-1");
    await settle();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatch(/Not started by you/);
  });

  it("a failed spawn releases what it held", async () => {
    const { manager, chatId, spawnAgent, settle, delivered } = setup({
      spawn: async (bus) => { bus.emit(completed("new-agent", 3)); throw new Error("boom"); },
    });
    manager.setEventListening(chatId, true);
    expect(await spawnAgent("call-1")).toMatchObject({ success: false });
    await settle();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatch(/Not started by you/);
  });
});

/** The pending registry mirrors what the chat still owes itself, whoever drives the sources. */
describe("pending registry", () => {
  const owed = (manager: ChatSessionManager, chatId: string) =>
    manager.getSession(chatId)!.pending.open().map((item) => `${item.kind}:${item.id}`);

  it("owes a run until its finish", async () => {
    const { manager, chatId, run, stop, settle } = setup();
    const result = await run("call-1");
    expect(owed(manager, chatId)).toEqual(["executor:call-1"]);
    stop(result.processId as string, 1);
    await settle();
    expect(owed(manager, chatId)).toEqual([]);
  });

  it("stops owing an unconfirmed start once reported, and owes it again when it is confirmed", async () => {
    const { manager, chatId, bus, run, remoteStart } = setup({
      remote: true,
      remoteStart: async () => ({ kind: "unknown", error: "Remote server unreachable" }),
    });
    await run("call-1");
    expect(owed(manager, chatId)).toEqual(["executor:call-1"]);
    await manager.reconcileInFlight(Date.now() + 11 * 60_000);
    expect(owed(manager, chatId)).toEqual([]);
    const processId = `remote-e1-${remoteStart.mock.calls[0][0].processId}`;
    bus.emit({ type: "executor:started", projectId: "p1", executorId: "e1", processId, target: "srv" });
    expect(owed(manager, chatId)).toEqual(["executor:call-1"]);
  });

  it("owes a dispatched task's reply until its turn end; a failed delivery owes nothing", async () => {
    const completed = (turnEndEntryIndex: number) => ({
      type: "session:taskCompleted" as const, projectId: "p1", branch: "dev", sessionId: AGENT, summaryText: "done", turnEndEntryIndex,
    });
    const ok = setup({ agent: { id: AGENT, status: "stopped", entries: 2 } });
    await ok.send("call-1");
    expect(owed(ok.manager, ok.chatId)).toEqual(["agent_dispatch:call-1"]);
    ok.bus.emit(completed(5));
    expect(owed(ok.manager, ok.chatId)).toEqual([]);

    const failed = setup({ agent: { id: AGENT, status: "stopped", entries: 2, send: async () => false } });
    await failed.send("call-1");
    expect(owed(failed.manager, failed.chatId)).toEqual([]);
  });

  it("owes a spawn while it activates, then the spawned task's reply", async () => {
    let during: string[] = [];
    const ctx = setup({
      spawn: async () => {
        during = owed(ctx.manager, ctx.chatId).map((entry) => entry.split(":")[0]);
        return { kind: "activated", view: { sessionId: "new-agent", userEntryIndex: 0 } };
      },
    });
    expect(await ctx.spawnAgent("call-1")).toMatchObject({ success: true });
    expect(during).toEqual(["spawn"]);
    expect(owed(ctx.manager, ctx.chatId)).toEqual(["agent_dispatch:call-1"]);
  });

  it("a conversation reset forgets owed runs and replies", async () => {
    const { manager, chatId, run } = setup();
    await run("call-1");
    manager.resetSession(chatId);
    expect(owed(manager, chatId)).toEqual([]);
  });
});

/** A turn waits on a coding agent only so long; past the deadline its outcome is reported as unknown. */
describe("waiting deadlines", () => {
  const hours = (n: number) => n * 60 * 60_000;
  it("gives up on a dispatched task's reply after two hours and tells the open turn", async () => {
    const { manager, chatId, send, delivered } = setup({ agent: { id: AGENT, status: "stopped", entries: 2 } });
    await send("call-1");
    manager.expireOverdue(Date.now() + hours(1));
    expect(delivered).toEqual([]);

    manager.expireOverdue(Date.now() + hours(2) + 1000);
    expect(manager.getSession(chatId)!.pending.hasOpen()).toBe(false);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatch(/^\[Agent Event: No Reply\]/);
    expect(delivered[0]).toContain(`coding agent ${AGENT}`);
    expect(delivered[0]).toMatch(/outcome is unknown/);
  });

  it("a late reply after the deadline still reaches the chat, linked to its dispatch", async () => {
    const { manager, chatId, bus, send, settle, delivered } = setup({ agent: { id: AGENT, status: "stopped", entries: 2 } });
    await send("call-1");
    manager.expireOverdue(Date.now() + hours(3));
    bus.emit({ type: "session:taskCompleted", projectId: "p1", branch: "dev", sessionId: AGENT, summaryText: "done", turnEndEntryIndex: 5 });
    await settle();
    expect(delivered).toHaveLength(2);
    expect(delivered[1]).toMatch(/Operation: call-1/);
  });

  it("a spawn call stops waiting at its deadline; a late activation still registers its task", async () => {
    let activate!: (value: unknown) => void;
    const { manager, chatId, spawnAgent, delivered } = setup({ spawn: () => new Promise((resolve) => { activate = resolve; }) });
    manager.spawnDeadlineMs = 20;
    const result = await spawnAgent("call-1");
    expect(result).toMatchObject({ success: false, startUnconfirmed: true });
    expect(result.message).toMatch(/outcome is unknown/);
    expect(manager.getSession(chatId)!.pending.hasOpen()).toBe(false);
    expect(delivered).toEqual([]);

    activate({ kind: "activated", view: { sessionId: "new-agent", userEntryIndex: 0 } });
    await vi.waitFor(() => expect(manager.getSession(chatId)!.pending.open().map((item) => item.kind)).toEqual(["agent_dispatch"]));
  });

  it("with no open turn the wait just ends quietly", async () => {
    const { manager, chatId, send, delivered } = setup({ agent: { id: AGENT, status: "stopped", entries: 2 } });
    await send("call-1");
    manager.getSession(chatId)!.turn = null;
    manager.expireOverdue(Date.now() + hours(3));
    expect(manager.getSession(chatId)!.pending.hasOpen()).toBe(false);
    expect(delivered).toEqual([]);
  });
});

/** Work belongs to the turn whose tool call started it; a newer turn never waits for it. */
describe("work of a stopped turn", () => {
  const stopTurn = (manager: ChatSessionManager, chatId: string) => {
    manager.getSession(chatId)!.turn!.status = "waiting";
    expect(manager.stopGeneration(chatId)).toBe(true);
    manager.getSession(chatId)!.turn = openTurn({ source: "user", content: "something else" }, "turn-2");
  };

  it("a start confirmed after Stop is not owed to the next turn, and its finish stays an unheard event", async () => {
    const { manager, chatId, bus, run, remoteStart, stop, settle, delivered } = setup({
      remote: true,
      remoteStart: async () => ({ kind: "unknown", error: "Remote server unreachable" }),
    });
    await run("call-1");
    stopTurn(manager, chatId);

    const processId = `remote-e1-${remoteStart.mock.calls[0][0].processId}`;
    bus.emit({ type: "executor:started", projectId: "p1", executorId: "e1", processId, target: "srv" });
    expect(manager.getSession(chatId)!.pending.hasOpen()).toBe(false);
    stop(processId);
    await settle();
    expect(delivered).toEqual([]);
  });

  it("a spawn that comes up after Stop is not owed to the next turn", async () => {
    let activate!: (value: unknown) => void;
    const { manager, chatId, bus, spawnAgent, settle, delivered } = setup({ spawn: () => new Promise((resolve) => { activate = resolve; }) });
    const call = spawnAgent("call-1");
    await vi.waitFor(() => expect(manager.getSession(chatId)!.pending.hasOpen()).toBe(true));
    // The machine's start is under way (the spawn resolves the machine first).
    await vi.waitFor(() => expect(activate).toBeTypeOf("function"));
    stopTurn(manager, chatId);

    activate({ kind: "activated", view: { sessionId: "new-agent", userEntryIndex: 0 } });
    await call;
    expect(manager.getSession(chatId)!.pending.hasOpen()).toBe(false);
    bus.emit({ type: "session:taskCompleted", projectId: "p1", branch: "dev", sessionId: "new-agent", summaryText: "done", turnEndEntryIndex: 3 });
    await settle();
    expect(delivered).toEqual([]);
  });
});


describe("task_cancel", () => {
  const completed = (sessionId: string, turnEndEntryIndex: number) => ({
    type: "session:taskCompleted" as const, projectId: "p1", branch: "dev", sessionId, summaryText: "done", turnEndEntryIndex,
  });
  it("stops a run on its machine, stops waiting for it, and keeps its late exit out of the turn", async () => {
    const { manager, chatId, run, stop, settle, delivered, cancel, remoteExecutorMap, storage } = setup({ remote: true });
    const result = await run("call-1");
    const processId = String(result.processId);
    // What RemoteExecutorStarts records for a started process.
    remoteExecutorMap.set(processId, { remoteServerId: "srv", remoteProcessId: "rp-1", executorId: "e1" });
    const calls: string[] = [];
    proxy.handler = async (method, path) => { calls.push(`${method} ${path}`); return { ok: true, status: 200, data: {} }; };
    expect(manager.getSession(chatId)!.pending.isOpen("executor", "call-1")).toBe(true);

    const cancelled = await cancel("call-1");
    expect(cancelled).toMatchObject({ success: true, stopped: true, operationId: "call-1", kind: "executor", stillRunning: [] });
    expect(calls).toEqual(["POST /api/executor-processes/rp-1/stop"]);
    expect(remoteExecutorMap.has(processId)).toBe(false);
    expect(storage.remoteExecutorProcesses.markFinished).toHaveBeenCalledWith(processId, 0, "killed");
    expect(manager.getSession(chatId)!.pending.outcomeOf("executor", "call-1")).toBe("cancelled");

    stop(processId, 143);
    await settle();
    expect(delivered).toEqual([]);
  });

  it("stopExecutor on a run this chat waits on ends the wait the same way", async () => {
    const { manager, chatId, run, stop, settle, delivered, stopByName, remoteExecutorMap } = setup({ remote: true });
    const result = await run("call-1");
    const processId = String(result.processId);
    remoteExecutorMap.set(processId, { remoteServerId: "srv", remoteProcessId: "rp-1", executorId: "e1" });
    proxy.handler = async () => ({ ok: true, status: 200, data: {} });
    expect(await stopByName("build")).toMatchObject({ success: true, operationId: "call-1", noLongerWaiting: true });
    expect(manager.getSession(chatId)!.pending.outcomeOf("executor", "call-1")).toBe("cancelled");
    stop(processId, 143);
    await settle();
    expect(delivered).toEqual([]);
  });

  it("keeps waiting when the machine refuses the stop, and does not ask to close the step", async () => {
    const { manager, chatId, run, cancel, remoteExecutorMap } = setup({ remote: true });
    manager.getSession(chatId)!.planState.apply(chatPlanSchema.parse({
      goal: "Build", completionCriteria: ["Built"], requireConfirmation: false, steps: [{ id: "build", title: "Build" }],
    }));
    const result = await run("call-1", { stepId: "build" });
    remoteExecutorMap.set(String(result.processId), { remoteServerId: "srv", remoteProcessId: "rp-1", executorId: "e1" });
    proxy.handler = async () => ({ ok: false, status: 502, data: { error: "offline" } });
    const refused = await cancel("call-1");
    expect(refused).toMatchObject({ success: true, stopped: false, stepId: "build", message: expect.stringContaining("still waiting") });
    expect(refused.message).not.toMatch(/Record plan step/);
    expect(manager.getSession(chatId)!.pending.isOpen("executor", "call-1")).toBe(true);
  });

  it("a run that exits on its own while the stop is out is reported as finished, its result delivered once", async () => {
    const { manager, chatId, run, stop, settle, delivered, cancel, remoteExecutorMap } = setup({ remote: true });
    const result = await run("call-1");
    const processId = String(result.processId);
    remoteExecutorMap.set(processId, { remoteServerId: "srv", remoteProcessId: "rp-1", executorId: "e1" });
    proxy.handler = async () => {
      // The process exits on its own; by the time the stop reaches the worker there is nothing left to stop.
      stop(processId, 0);
      await settle();
      await settle();
      return { ok: false, status: 404, data: { error: "Process not running" } };
    };
    const raced = await cancel("call-1");
    expect(raced).toMatchObject({ success: true, stopped: false, message: expect.stringContaining("finished before it could be stopped") });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatch(/Process Finished/);
    expect(manager.getSession(chatId)!.pending.outcomeOf("executor", "call-1")).toBe("completed");
  });

  it("the exit the stop itself causes, arriving before the stop's answer, is not the turn's answer", async () => {
    const { manager, chatId, run, stop, settle, delivered, cancel, remoteExecutorMap } = setup({ remote: true });
    const result = await run("call-1");
    const processId = String(result.processId);
    remoteExecutorMap.set(processId, { remoteServerId: "srv", remoteProcessId: "rp-1", executorId: "e1" });
    proxy.handler = async () => {
      // The worker kills the process; its monitor reports the exit before the stop's reply arrives.
      stop(processId, 143);
      await settle();
      await settle();
      return { ok: true, status: 200, data: {} };
    };
    expect(await cancel("call-1")).toMatchObject({ success: true, stopped: true });
    expect(delivered).toEqual([]);
    // Recorded as what it was: stopped by us, not a failed run.
    expect(manager.getSession(chatId)!.pending.outcomeOf("executor", "call-1")).toBe("cancelled");
    expect(await cancel("call-1")).toMatchObject({ stopped: false, message: expect.stringContaining("already ended (cancelled)") });
  });

  it("withdraws a just-spawned agent's first task the same way", async () => {
    const { manager, chatId, spawnAgent, cancel } = setup({
      spawn: async () => ({ kind: "activated", view: { sessionId: "new-agent", userEntryIndex: 0 } }),
    });
    await spawnAgent("call-1");
    expect(manager.getSession(chatId)!.pending.isOpen("agent_dispatch", "call-1")).toBe(true);
    const calls: string[] = [];
    proxy.handler = async (method, path) => { calls.push(`${method} ${path}`); return { ok: true, status: 200, data: {} }; };
    expect(await cancel("call-1")).toMatchObject({ success: true, stopped: false, kind: "agent_dispatch" });
    expect(calls).toEqual([]);
    expect(manager.getSession(chatId)!.pending.outcomeOf("agent_dispatch", "call-1")).toBe("cancelled");
  });
  it("does not cancel a start that is not confirmed yet: it stays owed", async () => {
    const { manager, chatId, run, cancel } = setup({ remote: true, remoteStart: async () => ({ kind: "unknown", error: "Remote server unreachable" }) as RemoteStartOutcome });
    await run("call-1");
    expect(manager.getSession(chatId)!.pending.isOpen("executor", "call-1")).toBe(true);
    expect(await cancel("call-1")).toMatchObject({ success: true, stopped: false, message: expect.stringContaining("has not been confirmed") });
    expect(manager.getSession(chatId)!.pending.isOpen("executor", "call-1")).toBe(true);
  });

  it("answers \"not running\" for finished or unknown work, without failing", async () => {
    const { run, stop, settle, cancel } = setup({ remote: true });
    const result = await run("call-1");
    stop(String(result.processId));
    await settle();
    expect(await cancel("call-1")).toMatchObject({ success: true, stopped: false, message: expect.stringContaining("already ended (completed)") });
    expect(await cancel("nope")).toMatchObject({ success: true, stopped: false, message: expect.stringContaining('nothing you started has the id "nope"') });
  });

  it("withdraws an agent dispatch without stopping the agent, and no longer takes its turn end as the answer", async () => {
    const agent = { id: AGENT, status: "stopped", entries: 2 };
    const { manager, chatId, bus, send, settle, delivered, cancel } = setup({ agent });
    await send("call-1");
    agent.status = "running";
    expect(manager.getSession(chatId)!.pending.isOpen("agent_dispatch", "call-1")).toBe(true);
    const calls: string[] = [];
    proxy.handler = async (method, path) => { calls.push(`${method} ${path}`); return { ok: true, status: 200, data: {} }; };

    // Its current turn may already be a queued or new task, not this one: nothing is sent to it.
    expect(await cancel("call-1")).toMatchObject({ success: true, stopped: false, kind: "agent_dispatch", message: expect.stringContaining("was not stopped") });
    expect(calls).toEqual([]);
    expect(manager.getSession(chatId)!.pending.outcomeOf("agent_dispatch", "call-1")).toBe("cancelled");

    bus.emit(completed(AGENT, 5));
    await settle();
    expect(delivered).toEqual([]);
  });
  it("stops watching a terminal without calling it completed", async () => {
    const { manager, chatId, cancel } = setup();
    const pending = manager.getSession(chatId)!.pending;
    pending.register({ kind: "terminal_watch", id: "term-1", label: "output of terminal term-1" });
    expect(await cancel("term-1")).toMatchObject({ success: true, stopped: true, kind: "terminal_watch", message: expect.stringContaining("keeps running") });
    expect(pending.outcomeOf("terminal_watch", "term-1")).toBe("cancelled");
  });

  it("does not cancel a coding agent that is still starting", async () => {
    const { manager, chatId, cancel } = setup();
    const pending = manager.getSession(chatId)!.pending;
    pending.register({ kind: "spawn", id: "spawn-1", label: "a coding agent being started" });
    expect(await cancel("spawn-1")).toMatchObject({ success: true, stopped: false });
    expect(pending.isOpen("spawn", "spawn-1")).toBe(true);
  });
});

describe("plan-authorized dispatch", () => {
  it("a send for a confirmed dispatch step in an unattended stream is labelled and counted", async () => {
    const { manager, chatId, send } = setup({ agent: { id: AGENT, status: "stopped", entries: 2 } });
    // Opened in setup by a turn nobody is watching (its stream was not started by the user).
    expect(manager.getSession(chatId)!.turn!.userPresent).toBe(false);
    const planState = manager.getSession(chatId)!.planState;
    const plan = chatPlanSchema.parse({
      goal: "Fix", completionCriteria: ["Fixed"], steps: [{ id: "fix", title: "Agent fixes it", dispatch: true }],
    });
    planState.needsConfirmation(plan);
    const applied = planState.apply(plan);
    // Its approval was waived on the plan's authority (what needsApproval does).
    planState.reserveDispatch("fix", "call-1");

    expect(await send("call-1", "fix")).toMatchObject({ success: true, authorizedBy: { planId: applied.planId, stepId: "fix" } });
    // Not waived (the user approved it, or there was nothing to waive): no label.
    expect(await send("call-2", "fix")).not.toHaveProperty("authorizedBy");
  });
});

describe("plan-authorized spawn and Stop", () => {
  const confirm = (manager: ChatSessionManager, chatId: string) => {
    const planState = manager.getSession(chatId)!.planState;
    const plan = chatPlanSchema.parse({
      goal: "Fix", completionCriteria: ["Fixed"], steps: [{ id: "fix", title: "Agent fixes it", dispatch: true }],
    });
    planState.needsConfirmation(plan);
    planState.apply(plan);
    planState.reserveDispatch("fix", "call-1");
    return planState;
  };
  // Pause one of the lookups the spawn makes before starting the agent.
  const lookups = {
    project: (storage: Storage) => vi.mocked(storage.projects.getById),
    "remote config": (storage: Storage) => vi.mocked(storage.projectRemotes.getByProjectAndServer),
  } as const;
  const hold = (storage: Storage, lookup: keyof typeof lookups) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const mock = lookups[lookup](storage) as unknown as ReturnType<typeof vi.fn>;
    const answer = mock.getMockImplementation()! as (...args: unknown[]) => unknown;
    mock.mockImplementationOnce(async (...args: unknown[]) => { await gate; return answer(...args); });
    return () => release();
  };

  for (const lookup of Object.keys(lookups) as Array<keyof typeof lookups>) {
    it(`a waived spawn whose plan the user stopped during the ${lookup} lookup starts nothing`, async () => {
      const spawn = vi.fn(async () => ({ kind: "activated", view: { sessionId: "new-agent", userEntryIndex: 0 } }));
      const { manager, chatId, spawnAgent, storage } = setup({ spawn });
      const planState = confirm(manager, chatId);
      const release = hold(storage, lookup);
      const pending = spawnAgent("call-1", { stepId: "fix" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      // Stop drops the plan (cancelPlan → discard) while the lookup is still out.
      planState.discard();
      release();
      expect(await pending).toMatchObject({ success: false, message: expect.stringContaining("nothing was started") });
      expect(spawn).not.toHaveBeenCalled();
    });

    it(`a spawn whose stream was stopped during the ${lookup} lookup starts nothing`, async () => {
      const spawn = vi.fn(async () => ({ kind: "activated", view: { sessionId: "new-agent", userEntryIndex: 0 } }));
      const { spawnAgent, storage } = setup({ spawn });
      const release = hold(storage, lookup);
      const abort = new AbortController();
      const pending = spawnAgent("call-1", { abortSignal: abort.signal });
      await new Promise((resolve) => setTimeout(resolve, 0));
      abort.abort();
      release();
      expect(await pending).toMatchObject({ success: false });
      expect(spawn).not.toHaveBeenCalled();
    });
  }

  it("a waived spawn whose plan still stands starts, labelled", async () => {
    const spawn = vi.fn(async () => ({ kind: "activated", view: { sessionId: "new-agent", userEntryIndex: 0 } }));
    const { manager, chatId, spawnAgent } = setup({ spawn });
    confirm(manager, chatId);
    expect(await spawnAgent("call-1", { stepId: "fix" })).toMatchObject({ success: true, authorizedBy: { stepId: "fix" } });
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});
