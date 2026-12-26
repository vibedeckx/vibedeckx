import { afterEach, describe, expect, it, vi } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import type WebSocket from "ws";
import { ChatSessionManager } from "./chat-session-manager.js";
import { openTurn as newTurn } from "./commander-turn.js";

/** A turn whose first stream already took its opening message. */
const openTurn = (...args: Parameters<typeof newTurn>) => ({ ...newTurn(...args), inbox: [] });
import { chatPlanSchema, type ChatPlan } from "./chat-plan.js";
import { EventBus } from "./event-bus.js";
import { resolveChatModel } from "./utils/chat-model.js";
import type { Storage } from "./storage/types.js";
import type { ProcessManager } from "./process-manager.js";
import type { AgentSessionManager } from "./agent-session-manager.js";
import type { RemotePatchCache } from "./remote-patch-cache.js";
import type { RemoteExecutorStarts, RemoteStartOutcome, RemoteStartRequest } from "./remote-executor-starts.js";
import type { RemoteExecutorInfo } from "./server-types.js";
import type { RemoteSessionLifecycleAdapter } from "./remote-session-lifecycle.js";

vi.mock("./utils/chat-model.js", () => ({ resolveChatModel: vi.fn() }));

/**
 * The turn layer: a result of the chat's own work never opens a turn of its
 * own — it joins (and wakes) the turn that started the work. A turn ends once
 * it owes nothing, with one divider however many streams it took.
 * Design: docs/commander-turn-model-design.md.
 */

type StreamResult = Awaited<ReturnType<MockLanguageModelV3["doStream"]>>;
type StreamPart = StreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;
type CallOptions = Parameters<MockLanguageModelV3["doStream"]>[0];

function response(parts: StreamPart[], toolCalls = false): StreamResult {
  return {
    stream: new ReadableStream<StreamPart>({
      start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        for (const part of parts) controller.enqueue(part);
        controller.enqueue({
          type: "finish", finishReason: { unified: toolCalls ? "tool-calls" : "stop", raw: toolCalls ? "tool-calls" : "stop" },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
        });
        controller.close();
      },
    }),
  };
}

const call = (id: string, toolName: string, input: unknown) => response([
  { type: "tool-call", toolCallId: id, toolName, input: JSON.stringify(input) },
], true);
const text = (value: string) => response([
  { type: "text-start", id: "text" },
  { type: "text-delta", id: "text", delta: value },
  { type: "text-end", id: "text" },
]);
/**
 * The closing words and an accepted complete_task in one step, as a model
 * writes them: an accepted complete_task ends the response, so nothing after
 * it is asked of the model.
 */
const finish = (id: string, summary: string, words: string) => response([
  { type: "text-start", id: "text" },
  { type: "text-delta", id: "text", delta: words },
  { type: "text-end", id: "text" },
  { type: "tool-call", toolCallId: id, toolName: "complete_task", input: JSON.stringify({ summary }) },
], true);
/** Several tool calls in one step. */
const calls = (...list: [id: string, toolName: string, input: unknown][]) => response(
  list.map(([id, toolName, input]) => ({ type: "tool-call" as const, toolCallId: id, toolName, input: JSON.stringify(input) })),
  true,
);
/** An explicit, user-specified plan: no confirmation card. */
const explicitPlan = () => chatPlanSchema.parse({
  goal: "Build and verify", completionCriteria: ["Build exits 0"], requireConfirmation: false,
  steps: [{ id: "build", title: "Run the build" }],
});

const executor = { id: "e1", name: "build", command: "pnpm build", workspace_id: "w1", executor_type: "command", prompt_provider: null, cwd: null, pty: true };

/**
 * The project lives on the machine "srv" (the hub runs nothing itself). Its
 * worker is emulated: a start spawns under the identity the hub asked for
 * (`start` records it), the hub's map of remote processes reports it alive
 * while `running` (default true), and `lastRow` is its process record.
 */
function setup(doStream: MockLanguageModelV3["doStream"], opts: { running?: boolean; lastRow?: Record<string, unknown> } = {}) {
  const model = new MockLanguageModelV3({ doStream });
  vi.mocked(resolveChatModel).mockResolvedValue(model);
  const bus = new EventBus();
  const outboxInsert = vi.fn(async () => ({ inserted: true, seq: 1 }));
  const processRow = { id: "", executor_id: "e1", status: "running", exit_code: null, started_at: "2026-01-01 00:00:00", finished_at: null };
  const storage = {
    projects: { getById: vi.fn(async () => ({ id: "p1", path: "/repo", executor_mode: "local" })) },
    workspaceRegistry: {
      getWorkspaceByProjectBranch: vi.fn(async () => ({ id: "w1" })),
      getWorkspaceById: vi.fn(async () => ({ id: "w1", branch: "dev" })),
    },
    executors: { getByWorkspaceId: vi.fn(async () => [executor]), getById: vi.fn(async () => executor) },
    executorProcesses: {
      getLastByExecutorId: vi.fn(async () => opts.lastRow ?? processRow),
    },
    remoteExecutorProcesses: {
      getById: vi.fn(async (id: string) => ({ ...(opts.lastRow ?? processRow), id })),
      // What getExecutorStatus reads: the latest run on a machine.
      getLastByExecutorId: vi.fn(async () => ({
        ...(opts.lastRow ?? processRow), local_process_id: "remote-e1-last", remote_server_id: "srv",
      })),
    },
    remoteServers: { getById: vi.fn(async () => null), getAll: vi.fn(async () => []) },
    projectRemotes: {
      getByProject: vi.fn(async () => [{ remote_server_id: "srv", remote_path: "/remote/repo" }]),
      getByProjectAndServer: vi.fn(async () => ({ remote_server_id: "srv", remote_path: "/remote/repo" })),
    },
    notificationOutbox: { insert: outboxInsert },
  } as unknown as Storage;
  // The worker's spawns, by the process id the hub correlates them under.
  const start = vi.fn((processId: string) => processId);
  const spawned = new Set<string>();
  class LiveRemoteProcesses extends Map<string, RemoteExecutorInfo> {
    override has(processId: string): boolean {
      return super.has(processId) || (spawned.has(processId) && (opts.running ?? true));
    }
  }
  const remoteExecutorMap = new LiveRemoteProcesses();
  const processManager = {
    getProcessesByExecutorId: vi.fn(() => []),
  } as unknown as ProcessManager;
  const emitBranchActivityIfChanged = vi.fn();
  const manager = new ChatSessionManager(
    storage,
    { emitBranchActivityIfChanged, getCurrentBranchActivity: vi.fn(() => "main-running") } as unknown as AgentSessionManager,
    new Map(), remoteExecutorMap, {} as RemotePatchCache,
  );
  manager.setEventBus(bus);
  manager.setRemoteExecutorStarts({
    start: vi.fn(async (request: RemoteStartRequest) => {
      const processId = `remote-e1-${request.processId}`;
      spawned.add(processId);
      start(processId);
      return { kind: "started", processId };
    }),
    isRetrying: vi.fn(() => false),
  } as unknown as RemoteExecutorStarts);
  managers.push(manager);
  const milestones = vi.fn();
  manager.setMilestoneListener(milestones);
  manager.stallRetryDelayMs = 1;
  vi.spyOn(manager as unknown as { getSystemPrompt: () => Promise<string> }, "getSystemPrompt").mockResolvedValue("Commander");
  const id = manager.getOrCreateSession("p1", "dev", "u1");
  const idle = () => vi.waitFor(() => expect(manager.getSession(id)!.abortController).toBeNull());
  const userMessages = () => manager.getMessages(id).filter((m): m is Extract<typeof m, { type: "user" }> => m.type === "user").map((m) => m.content);
  const continuations = () => userMessages().filter((content) => content.startsWith("[Plan Continuation]"));
  const stop = (processId: string, exitCode = 0) => bus.emit({
    type: "executor:stopped", projectId: "p1", executorId: "e1", processId, exitCode, tailOutput: "done",
  });
  return { manager, id, bus, idle, userMessages, continuations, stop, start, outboxInsert, milestones, emitBranchActivityIfChanged, storage };
}

const managers: ChatSessionManager[] = [];
// A test must leave nothing running: a background turn would call the next
// test's mocked model and corrupt its script.
afterEach(() => {
  for (const manager of managers.splice(0)) manager.shutdown();
});

type Internal = {
  deliver: (id: string, arrival: { source: "user" | "result" | "notice" | "nudge"; content: string }) => void;
  startRemoteTerminalWatcher: (sessionId: string, terminalId: string, info: { remoteServerId: string; remoteProcessId: string }, turnId: string | null) => void;
  reverseConnectManager: unknown;
  createTools: (projectId: string, branch: string | null, sessionId?: string) => Record<string, { needsApproval?: unknown }>;
};

const turnEnds = (manager: ChatSessionManager, id: string) => manager.getMessages(id).filter((m) => m.type === "turn_end").length;

describe("commander turns", () => {
  it("a run's result wakes the waiting turn instead of opening a new one", async () => {
    let phase = 0;
    const { manager, id, idle, userMessages, stop, start } = setup(async () => {
      switch (phase++) {
        case 0: return call("run", "runExecutor", { executorName: "build" });
        case 1: return finish("finish", "Built", "Built.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    await manager.sendMessage(id, "Build it");
    await idle();
    const turn = manager.getSession(id)!.turn;
    expect(turn).toMatchObject({ status: "waiting", openedBy: "user", streams: 1 });
    expect(turnEnds(manager, id)).toBe(0);

    stop(start.mock.calls[0][0]);
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    expect(phase).toBe(2);
    expect(turn!.streams).toBe(2);
    expect(turnEnds(manager, id)).toBe(1);
    expect(userMessages()).toHaveLength(2);
    expect(userMessages()[1]).toMatch(/^\[Executor Event: Process Finished\]/);
  });

  it("a user message during a stream joins the turn instead of starting a second stream", async () => {
    let phase = 0;
    let live = 0;
    let maxLive = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { manager, id, idle, userMessages } = setup(async (options) => {
      live++;
      maxLive = Math.max(maxLive, live);
      try {
        switch (phase++) {
          case 0: await gate; return text("Looking.");
          case 1:
            expect(JSON.stringify(options.prompt)).toContain("also check the tests");
            return call("status", "getExecutorStatus", { tailLines: 5 });
          case 2: return finish("finish", "Both checked.", "Both checked.");
          default: throw new Error(`Unexpected model call ${phase}`);
        }
      } finally {
        live--;
      }
    });
    const first = manager.sendMessage(id, "check the build");
    await vi.waitFor(() => expect(phase).toBe(1));
    await manager.sendMessage(id, "also check the tests");
    release();
    await first;
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    await idle();
    expect(maxLive).toBe(1);
    expect(userMessages()).toEqual(["check the build", "also check the tests"]);
    expect(turnEnds(manager, id)).toBe(1);
  });

  it("the user speaking into a waiting turn wakes it", async () => {
    let phase = 0;
    const { manager, id, idle } = setup(async () => {
      switch (phase++) {
        case 0: return call("run", "runExecutor", { executorName: "build" });
        case 1: return text("Still building; I'll report when it finishes.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    await manager.sendMessage(id, "Build it");
    await idle();
    const turn = manager.getSession(id)!.turn!;
    await manager.sendMessage(id, "How is it going?");
    await idle();
    expect(phase).toBe(2);
    // The run is still owed: the same turn waits on.
    expect(manager.getSession(id)!.turn).toBe(turn);
    expect(turn.status).toBe("waiting");
    expect(turnEnds(manager, id)).toBe(0);
  });

  it("a stream woken by a result needs approval for outbound agent actions; the user's own does not", async () => {
    let phase = 0;
    const { manager, id, idle, stop, start } = setup(async () => {
      switch (phase++) {
        case 0: return call("run", "runExecutor", { executorName: "build" });
        case 1: return call("run2", "runExecutor", { executorName: "build" });
        default: return text("ok");
      }
    });
    const internal = manager as unknown as Internal;
    let calls = 0;
    const approvalNeeded = (input: { stepId?: string } = {}, toolCallId = `call-${++calls}`) =>
      (internal.createTools("p1", "dev", id).sendToAgentSession.needsApproval as (input: { message: string; stepId?: string }, options: { toolCallId: string }) => Promise<boolean>)(
        { message: "next", ...input }, { toolCallId },
      );
    await manager.sendMessage(id, "Build it");
    await idle();
    expect(manager.getSession(id)!.turn!.userPresent).toBe(true);
    expect(await approvalNeeded()).toBe(false);

    stop(start.mock.calls[0][0]);
    await vi.waitFor(() => expect(phase).toBe(2));
    await idle();
    expect(manager.getSession(id)!.turn!.userPresent).toBe(false);
    expect(await approvalNeeded()).toBe(true);

    // A dispatch step of a plan the user confirmed goes out without asking; anything else still asks.
    const planState = manager.getSession(id)!.planState;
    const draft = chatPlanSchema.parse({
      goal: "Fix and test", completionCriteria: ["Tests pass"],
      steps: [{ id: "fix", title: "Have the agent fix it", dispatch: true }, { id: "test", title: "Run tests" }],
    });
    expect(planState.needsConfirmation(draft)).toBe(true);
    planState.apply(draft);
    expect(await approvalNeeded({ stepId: "fix" })).toBe(false);
    expect(await approvalNeeded({ stepId: "test" })).toBe(true);
    expect(await approvalNeeded()).toBe(true);
    // Two calls of one step checked before either runs compete for the last slot: the second asks.
    expect(await approvalNeeded({ stepId: "fix" }, "x")).toBe(false);
    expect(await approvalNeeded({ stepId: "fix" }, "a")).toBe(false);
    expect(await approvalNeeded({ stepId: "fix" }, "b")).toBe(true);
    expect(planState.reservation("a")).not.toBeNull();
    expect(planState.reservation("b")).toBeNull();

    await manager.sendMessage(id, "carry on");
    await idle();
    expect(manager.getSession(id)!.turn!.userPresent).toBe(true);
  });

  it("only a turn the user opened paints the orchestrator dot", async () => {
    const { manager, id, idle, emitBranchActivityIfChanged } = setup(async () => text("Noted."));
    const internal = manager as unknown as Internal;
    internal.deliver(id, { source: "notice", content: "[Executor Event: Process Finished]\nNot started by you" });
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    await idle();
    expect(emitBranchActivityIfChanged).not.toHaveBeenCalled();

    await manager.sendMessage(id, "hi");
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    expect(emitBranchActivityIfChanged).toHaveBeenCalledWith("p1", "dev", expect.objectContaining({ activity: "main-running" }));
  });

  it("stopping a stream ends its turn as cancelled", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { manager, id, idle } = setup(async () => { await gate; return text("late"); });
    const sent = manager.sendMessage(id, "do something long");
    await vi.waitFor(() => expect(manager.getSession(id)!.abortController).not.toBeNull());
    manager.stopGeneration(id);
    release();
    await sent;
    await idle();
    expect(manager.getSession(id)!.turn).toBeNull();
    expect(turnEnds(manager, id)).toBe(1);
  });

  it("a finish whose lookups outlast the stream it arrived in still joins that turn", async () => {
    let phase = 0;
    let releaseLookup!: () => void;
    const lookup = new Promise<void>((resolve) => { releaseLookup = resolve; });
    const ctx = setup(async () => {
      switch (phase++) {
        case 0: return call("run", "runExecutor", { executorName: "build" });
        case 1:
          // The finish lands mid-stream; its executor lookup is still pending when the stream ends.
          ctx.stop(ctx.start.mock.calls[0][0]);
          return text("Checking.");
        case 2: return finish("finish", "Built", "Built.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    const { manager, id, idle, storage, userMessages } = ctx;
    await manager.sendMessage(id, "Build it");
    await idle();
    const getById = vi.mocked(storage.executors.getById);
    const original = getById.getMockImplementation()!;
    getById.mockImplementation(async (executorId: string) => { await lookup; return original(executorId); });

    await manager.sendMessage(id, "How is it going?");
    await idle();
    expect(phase).toBe(2);
    const turn = manager.getSession(id)!.turn;
    expect(turn?.status).toBe("waiting");

    releaseLookup();
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    expect(phase).toBe(3);
    expect(turnEnds(manager, id)).toBe(1);
    expect(userMessages().filter((content) => content.startsWith("[System Invariant Violation]"))).toEqual([]);
    expect(userMessages().at(-1)).toMatch(/^\[Executor Event: Process Finished\]/);
  });
});

describe("terminal watch that goes quiet", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("a remote watch with no output reports that too", () => {
    vi.useFakeTimers();
    const { manager, id } = setup(async () => text("unused"));
    const internal = manager as unknown as Internal;
    internal.reverseConnectManager = {
      isConnected: () => true, setChannelAdapter: vi.fn(), openVirtualChannel: vi.fn(), closeChannel: vi.fn(), sendChannelData: vi.fn(),
    };
    const delivered: string[] = [];
    vi.spyOn(internal, "deliver").mockImplementation((_id, arrival) => { delivered.push(arrival.content); });
    manager.getSession(id)!.turn = openTurn({ source: "user", content: "watch it" }, "turn-1");
    internal.startRemoteTerminalWatcher(id, "remote-t1", { remoteServerId: "srv", remoteProcessId: "rp1" }, "turn-1");
    expect(manager.getSession(id)!.pending.isOpen("terminal_watch", "remote-t1")).toBe(true);

    vi.advanceTimersByTime(60_000);
    expect(manager.getSession(id)!.pending.hasOpen()).toBe(false);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatch(/^\[Terminal Event: No New Output\]\nTerminal: remote-t1/);
  });
});

describe("complete_task and wait", () => {
  const toolResults = (manager: ChatSessionManager, id: string, tool: string) => manager.getMessages(id)
    .filter((m): m is Extract<typeof m, { type: "tool_result" }> => m.type === "tool_result" && m.tool === tool)
    .map((m) => JSON.parse(m.output) as Record<string, unknown>);

  afterEach(() => { vi.useRealTimers(); });

  /**
   * A turn an event opened (a run's result the chat was listening for): the
   * wrap-up there is about work already done, so it is not held to this
   * turn's own work.
   */
  const wrapUp = async (manager: ChatSessionManager, id: string) => {
    (manager as unknown as Internal).deliver(id, { source: "result", content: "[Executor Event: Process Finished]\nbuild exited 0" });
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
  };

  it("complete_task is refused while a run is in flight, and accepted once it reported back", async () => {
    let phase = 0;
    const { manager, id, idle, stop, start } = setup(async () => {
      switch (phase++) {
        case 0: return call("run", "runExecutor", { executorName: "build" });
        case 1: return call("early", "complete_task", { summary: "Done" });
        case 2: return text("The build is still running.");
        case 3: return finish("finish", "Built", "Built.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    await manager.sendMessage(id, "Build it");
    await idle();
    await manager.sendMessage(id, "Done yet?");
    await idle();
    const [refused] = toolResults(manager, id, "complete_task");
    expect(refused).toMatchObject({ completed: false, stillRunning: [expect.objectContaining({ kind: "executor" })] });
    expect(manager.getSession(id)!.taskCompleted).toBe(false);
    expect(manager.getSession(id)!.turn?.status).toBe("waiting");

    stop(start.mock.calls[0][0]);
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    expect(toolResults(manager, id, "complete_task")[1]).toMatchObject({ completed: true });
    expect(turnEnds(manager, id)).toBe(1);
  });

  describe("a user's request is not closed on results from before it", () => {
    // The run the status lookup finds: it finished long before this request.
    const earlierRun = { id: "old", executor_id: "e1", status: "completed", exit_code: 0, started_at: "2026-01-01 00:00:00", finished_at: "2026-01-01 00:00:05" };
    const corrections = (messages: string[]) => messages.filter((content) => content.startsWith("[System Invariant Violation]"));

    it("refuses complete_task for a turn that ran nothing; the model answers in words instead", async () => {
      let phase = 0;
      const { manager, id, idle, start, userMessages, emitBranchActivityIfChanged } = setup(async () => {
        switch (phase++) {
          case 0: return call("status", "getExecutorStatus", { tailLines: 5 });
          case 1: return finish("done", "Already built", "The build already ran and passed; nothing to do.");
          case 2: return text("The build already ran earlier and passed. Run it again?");
          default: throw new Error(`Unexpected model call ${phase}`);
        }
      }, { lastRow: earlierRun });
      await manager.sendMessage(id, "Run the build");
      await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
      await idle();

      expect(phase).toBe(3);
      expect(toolResults(manager, id, "complete_task")).toEqual([
        expect.objectContaining({ completed: false, message: expect.stringContaining("have not run anything for this request") }),
      ]);
      expect(manager.getSession(id)!.taskCompleted).toBe(false);
      expect(start).not.toHaveBeenCalled();
      // Asking the user is a valid end of the turn: no correction is injected.
      expect(corrections(userMessages())).toEqual([]);
      expect(turnEnds(manager, id)).toBe(1);
      // The dot follows the turn, not complete_task: a turn that ended well is cyan.
      const dots = emitBranchActivityIfChanged.mock.calls.map((args) => (args[2] as { activity: string }).activity);
      expect(dots.at(-1)).toBe("main-completed");
    });

    it("a question answered with a stray complete_task keeps just the answer when the model then stops", async () => {
      let phase = 0;
      const { manager, id, idle, userMessages } = setup(async () => {
        switch (phase++) {
          case 0: return finish("done", "Answered", "The build runs `pnpm build`.");
          // Told its answer stands, the model writes nothing more.
          case 1: return text("");
          default: throw new Error(`Unexpected model call ${phase}`);
        }
      });
      await manager.sendMessage(id, "What does the build run?");
      await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
      await idle();

      expect(phase).toBe(2);
      const [refused] = toolResults(manager, id, "complete_task");
      expect(refused).toMatchObject({ completed: false, message: expect.stringContaining("write nothing more") });
      const replies = manager.getMessages(id)
        .filter((m) => m.type === "assistant")
        .map((m) => (m as { content: string }).content);
      // No second reply, not even an empty bubble.
      expect(replies).toEqual(["The build runs `pnpm build`."]);
      expect(corrections(userMessages())).toEqual([]);
      expect(manager.getMessages(id).filter((m) => m.type === "error")).toEqual([]);
    });

    it("once refused, running the request now is what lets the task close", async () => {
      let phase = 0;
      const { manager, id, stop, start } = setup(async () => {
        switch (phase++) {
          case 0: return finish("early", "Already built", "Already built.");
          case 1: return call("run", "runExecutor", { executorName: "build" });
          case 2: return finish("done", "Built", "Built.");
          default: throw new Error(`Unexpected model call ${phase}`);
        }
      }, { lastRow: earlierRun });
      await manager.sendMessage(id, "Run the build");
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
      stop(start.mock.calls[0][0]);
      await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());

      expect(toolResults(manager, id, "complete_task")).toEqual([
        expect.objectContaining({ completed: false }),
        expect.objectContaining({ completed: true, message: "Task marked complete: Built" }),
      ]);
      expect(manager.getSession(id)!.taskCompleted).toBe(true);
    });
  });

  it("an accepted complete_task ends the response: the model is not asked for another step", async () => {
    let phase = 0;
    const { manager, id, idle } = setup(async () => {
      switch (phase++) {
        // Had the response gone on, the model would have been asked again
        // with nothing left to do, and could invent work of its own.
        case 0: return call("done", "complete_task", { summary: "Done" });
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    await wrapUp(manager, id);
    await idle();
    expect(phase).toBe(1);
    expect(toolResults(manager, id, "complete_task")).toEqual([expect.objectContaining({ completed: true })]);
    expect(manager.getSession(id)!.taskCompleted).toBe(true);
    expect(manager.getSession(id)!.turn).toBeNull();
  });

  it("a bare complete_task's summary stands in for the reply the model never got to write", async () => {
    let phase = 0;
    const { manager, id, idle } = setup(async () => {
      switch (phase++) {
        case 0: return call("done", "complete_task", { summary: "Pushed and pulled." });
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    await wrapUp(manager, id);
    await idle();
    const entries = manager.getMessages(id);
    const result = entries.findIndex((m) => m.type === "tool_result" && m.tool === "complete_task");
    expect(entries[result + 1]).toMatchObject({ type: "assistant", content: "Pushed and pulled.", partial: false });
  });

  it("a reply written with complete_task is not repeated from its summary", async () => {
    let phase = 0;
    const { manager, id, idle } = setup(async () => {
      switch (phase++) {
        case 0: return finish("done", "Pushed and pulled.", "All three steps succeeded.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    await wrapUp(manager, id);
    await idle();
    const replies = manager.getMessages(id).filter((m) => m.type === "assistant").map((m) => (m as { content: string }).content);
    expect(replies).toEqual(["All three steps succeeded."]);
  });

  it("a second complete_task in the same step changes nothing", async () => {
    let phase = 0;
    const { manager, id, idle } = setup(async () => {
      switch (phase++) {
        case 0: return calls(["one", "complete_task", { summary: "Done" }], ["two", "complete_task", { summary: "Done again" }]);
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    await wrapUp(manager, id);
    await idle();
    expect(toolResults(manager, id, "complete_task")).toEqual([
      expect.objectContaining({ completed: true, message: "Task marked complete: Done" }),
      expect.objectContaining({ completed: true, message: "Task already marked complete." }),
    ]);
  });

  it("wait ends the response and its timeout wakes the turn, unattended", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let phase = 0;
    let woken = "";
    const { manager, id, idle } = setup(async (options) => {
      switch (phase++) {
        case 0: return call("run", "runExecutor", { executorName: "build" });
        case 1: return call("wait", "wait", { timeoutSeconds: 30 });
        case 2:
          woken = JSON.stringify(options.prompt);
          return text("Still building.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    await manager.sendMessage(id, "Build it");
    await idle();
    await manager.sendMessage(id, "Let me know");
    await idle();
    expect(phase).toBe(2);
    expect(toolResults(manager, id, "wait")[0]).toMatchObject({ success: true, timeoutSeconds: 30 });
    expect(manager.getSession(id)!.turn?.status).toBe("waiting");

    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(phase).toBe(3));
    await idle();
    expect(woken).toContain("[Wait Timeout]");
    expect(woken).toContain('executor \\"build\\" on srv');
    expect(manager.getSession(id)!.turn).toMatchObject({ status: "waiting", userPresent: false });
  });

  it("a result wakes a waiting turn before its wait runs out, and the timeout is dropped", async () => {
    let phase = 0;
    const { manager, id, idle, stop, start } = setup(async () => {
      switch (phase++) {
        case 0: return call("run", "runExecutor", { executorName: "build" });
        case 1: return call("wait", "wait", {});
        case 2: return finish("finish", "Built", "Built.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    await manager.sendMessage(id, "Build it");
    await idle();
    await manager.sendMessage(id, "Tell me when it is done");
    await idle();
    const timers = (manager as unknown as { waitTimers: Map<string, unknown> }).waitTimers;
    expect(timers.has(id)).toBe(true);

    stop(start.mock.calls[0][0]);
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    expect(timers.has(id)).toBe(false);
    expect(phase).toBe(3);
  });

  it("wait is refused when nothing is running", async () => {
    let phase = 0;
    const { manager, id, idle } = setup(async () => {
      switch (phase++) {
        case 0: return call("wait", "wait", {});
        case 1: return text("Nothing to wait for; here is the answer.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    await manager.sendMessage(id, "Anything running?");
    await idle();
    expect(toolResults(manager, id, "wait")[0]).toMatchObject({ success: false });
    expect(manager.getSession(id)!.turn).toBeNull();
  });

  it("new work after complete_task withdraws the completion, even when its result returns mid-stream", async () => {
    let phase = 0;
    const ctx = setup(async () => {
      switch (phase++) {
        case 0: return call("lint", "runExecutor", { executorName: "build" });
        // Both in one step: the completion is accepted before the run is on record.
        case 1: return calls(["done", "complete_task", { summary: "Done" }], ["run", "runExecutor", { executorName: "build" }]);
        case 2: return finish("again", "Built after all", "Built.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    const { manager, id, start, stop, emitBranchActivityIfChanged } = ctx;
    // Each run finishes before runExecutor even returns: its result lands in the inbox mid-stream.
    start.mockImplementation((processId: string) => {
      stop(processId);
      return processId;
    });
    await manager.sendMessage(id, "Build, wrap up, then build again");
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    expect(phase).toBe(3);
    expect(toolResults(manager, id, "complete_task")[0]).toMatchObject({ completed: true, message: "Task marked complete: Done" });
    expect(toolResults(manager, id, "complete_task")[1]).toMatchObject({ completed: true, message: "Task marked complete: Built after all" });
    // Cyan only once the turn is over, not when the first complete_task ran.
    const dots = emitBranchActivityIfChanged.mock.calls.map((args) => (args[2] as { activity: string }).activity);
    expect(dots.indexOf("main-completed")).toBe(dots.length - 1);
  });

  it("new work after complete_task that keeps running leaves the turn waiting, not complete", async () => {
    let phase = 0;
    const { manager, id, idle, emitBranchActivityIfChanged } = setup(async () => {
      switch (phase++) {
        // Both in one step: the completion is accepted before the run is on record.
        case 0: return calls(["done", "complete_task", { summary: "Done" }], ["run", "runExecutor", { executorName: "build" }]);
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    await manager.sendMessage(id, "Wrap up, then build");
    await idle();
    expect(manager.getSession(id)!.taskCompleted).toBe(false);
    expect(manager.getSession(id)!.turn?.status).toBe("waiting");
    // Waiting on the new work, never shown as completed.
    const dots = emitBranchActivityIfChanged.mock.calls.map((args) => (args[2] as { activity: string }).activity);
    expect(dots).not.toContain("main-completed");
    expect(dots.at(-1)).toBe("main-waiting");
  });

  it.each(["wait", "complete_task"] as const)("%s sees a result that arrived mid-stream before the model did", async (tool) => {
    let phase = 0;
    let after = "";
    const ctx = setup(async (options) => {
      switch (phase++) {
        case 0: return call("run", "runExecutor", { executorName: "build" });
        case 1:
          ctx.stop(ctx.start.mock.calls[0][0]);
          await vi.waitFor(() => expect(ctx.manager.getSession(ctx.id)!.turn!.inbox).toHaveLength(1));
          return call("t", tool, tool === "wait" ? {} : { summary: "Done" });
        // A refused complete_task leaves the rest of that stream to the model.
        case 2:
          if (tool === "complete_task") return text("Let me read that first.");
          after = JSON.stringify(options.prompt);
          return finish("done", "Built", "Built.");
        case 3:
          if (tool === "wait") throw new Error(`Unexpected model call ${phase}`);
          after = JSON.stringify(options.prompt);
          return finish("done", "Built", "Built.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    const { manager, id, idle } = ctx;
    await manager.sendMessage(id, "Build it");
    await idle();
    await manager.sendMessage(id, "Status?");
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    await idle();
    const [result] = toolResults(manager, id, tool);
    if (tool === "wait") expect(result).toMatchObject({ success: true, arrived: 1 });
    else expect(result).toMatchObject({ completed: false });
    expect(after).toContain("[Executor Event: Process Finished]");
    expect(phase).toBe(tool === "wait" ? 3 : 4);
    expect(turnEnds(manager, id)).toBe(1);
  });

  it("a run whose finish was never observed and has no exit code on record is reported as unknown, not failed", async () => {
    let phase = 0;
    let woken = "";
    const { manager, id, idle } = setup(async (options) => {
      switch (phase++) {
        case 0: return call("run", "runExecutor", { executorName: "build" });
        case 1:
          woken = JSON.stringify(options.prompt);
          return finish("done", "Reported", "I could not tell whether the build succeeded.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    }, { running: false, lastRow: { status: "failed", exit_code: null, started_at: "2026-01-01 00:00:00", finished_at: "2026-01-01 00:00:05" } });
    await manager.sendMessage(id, "Build it");
    await idle();
    const turn = manager.getSession(id)!.turn!;
    await manager.reconcileInFlight(Date.now() + 60_000);
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    expect(turn.streams).toBe(2);
    expect(woken).toContain("Exit Code: unknown (outcome unknown)");
    expect(woken).not.toContain("Exit Code: 1");
    expect(woken).toContain("whether this run succeeded is unknown");
  });

  it("a spawn that never comes up answers the model at its deadline, and the turn can end", async () => {
    let phase = 0;
    let spawnResult = "";
    const { manager, id } = setup(async (options) => {
      switch (phase++) {
        case 0: return call("spawn", "spawnAgentSession", { prompt: "Refactor the login page" });
        case 1:
          spawnResult = JSON.stringify(options.prompt);
          return finish("done", "Could not confirm the agent", "The coding agent did not come up; check it before retrying.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    (manager as unknown as { agentSessionManager: Record<string, unknown> }).agentSessionManager.getSessionByBranch = vi.fn(() => null);
    const never = { start: () => new Promise(() => {}) };
    manager.setSessionLifecycle(never as unknown as RemoteSessionLifecycleAdapter);
    manager.spawnDeadlineMs = 30;

    await manager.sendMessage(id, "Get an agent on the login page");
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    expect(phase).toBe(2);
    expect(spawnResult).toContain("startUnconfirmed");
    expect(turnEnds(manager, id)).toBe(1);
  });
});

describe("stopping a turn", () => {
  it("Stop ends a waiting turn as cancelled without touching the run; its later finish is dropped while not listening", async () => {
    let phase = 0;
    const { manager, id, idle, stop, start, emitBranchActivityIfChanged } = setup(async () => {
      switch (phase++) {
        case 0: return call("run", "runExecutor", { executorName: "build" });
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    await manager.sendMessage(id, "Build it");
    await idle();
    expect(manager.getSession(id)!.turn?.status).toBe("waiting");

    expect(manager.stopGeneration(id)).toBe(true);
    expect(manager.getSession(id)!.turn).toBeNull();
    expect(manager.getSession(id)!.pending.outcomeOf("executor", "run")).toBe("cancelled");
    expect(turnEnds(manager, id)).toBe(1);
    expect(emitBranchActivityIfChanged).toHaveBeenLastCalledWith("p1", "dev", expect.objectContaining({ activity: "stopped" }));

    stop(start.mock.calls[0][0]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(manager.getSession(id)!.turn).toBeNull();
    expect(phase).toBe(1);
  });

  it("with listening on, a stopped run's later finish arrives as an event in a turn of its own", async () => {
    let phase = 0;
    let woken = "";
    const { manager, id, idle, stop, start } = setup(async (options) => {
      switch (phase++) {
        case 0: return call("run", "runExecutor", { executorName: "build" });
        case 1:
          woken = JSON.stringify(options.prompt);
          return finish("noted", "Noted", "The stopped build finished.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    manager.setEventListening(id, true);
    await manager.sendMessage(id, "Build it");
    await idle();
    manager.stopGeneration(id);

    stop(start.mock.calls[0][0]);
    await vi.waitFor(() => expect(phase).toBe(2));
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    expect(woken).toContain("[Executor Event: Process Finished]");
    expect(turnEnds(manager, id)).toBe(2);
  });

  it("Stop mid-stream keeps the user's queued words for the next turn and drops unread results", async () => {
    let phase = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let next = "";
    const { manager, id, idle, userMessages } = setup(async (options) => {
      switch (phase++) {
        case 0: await gate; return text("late");
        case 1:
          next = JSON.stringify(options.prompt);
          return text("Done.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    const first = manager.sendMessage(id, "do something long");
    await vi.waitFor(() => expect(phase).toBe(1));
    void manager.sendMessage(id, "actually, do this instead");
    (manager as unknown as Internal).deliver(id, { source: "result", content: "[Terminal Event: Output]\nstale" });
    manager.stopGeneration(id);
    release();
    await first;
    await vi.waitFor(() => expect(phase).toBe(2));
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    await idle();
    expect(next).toContain("actually, do this instead");
    expect(userMessages().some((content) => content.includes("stale"))).toBe(false);
    expect(turnEnds(manager, id)).toBe(2);
  });

  it("Stop stops watching the turn's terminals", async () => {
    const { manager, id } = setup(async () => text("unused"));
    const internal = manager as unknown as Internal & { terminalWatchers: Map<string, unknown> };
    internal.reverseConnectManager = {
      isConnected: () => true, setChannelAdapter: vi.fn(), openVirtualChannel: vi.fn(), closeChannel: vi.fn(), sendChannelData: vi.fn(),
    };
    const session = manager.getSession(id)!;
    session.turn = openTurn({ source: "user", content: "watch it" }, "turn-1");
    session.turn.status = "waiting";
    internal.startRemoteTerminalWatcher(id, "remote-t1", { remoteServerId: "srv", remoteProcessId: "rp1" }, "turn-1");
    expect(internal.terminalWatchers.has("remote-t1")).toBe(true);

    manager.stopGeneration(id);
    expect(internal.terminalWatchers.has("remote-t1")).toBe(false);
    expect(session.pending.hasOpen()).toBe(false);
  });

  it("Stop drops a remote terminal's buffered output instead of delivering it", () => {
    const { manager, id } = setup(async () => text("unused"));
    const internal = manager as unknown as Internal;
    const setChannelAdapter = vi.fn();
    internal.reverseConnectManager = {
      isConnected: () => true, setChannelAdapter, openVirtualChannel: vi.fn(), closeChannel: vi.fn(), sendChannelData: vi.fn(),
    };
    const delivered: string[] = [];
    vi.spyOn(internal, "deliver").mockImplementation((_id, arrival) => { delivered.push(arrival.content); });
    const session = manager.getSession(id)!;
    session.turn = openTurn({ source: "user", content: "watch it" }, "turn-1");
    session.turn.status = "waiting";
    internal.startRemoteTerminalWatcher(id, "remote-t1", { remoteServerId: "srv", remoteProcessId: "rp1" }, "turn-1");
    const adapter = setChannelAdapter.mock.calls[0][2] as { emit: (event: string, data: string) => void };
    adapter.emit("message", JSON.stringify({ type: "stdout", data: "half a line" }));

    manager.stopGeneration(id);
    expect(delivered).toEqual([]);
    expect(session.turn).toBeNull();
  });

  it("a terminal command whose send answers after Stop is not watched, and a newer turn's watch on that terminal stays", () => {
    const { manager, id } = setup(async () => text("unused"));
    const internal = manager as unknown as Internal & { terminalWatchers: Map<string, { sessionId: string }> };
    const setChannelAdapter = vi.fn();
    internal.reverseConnectManager = {
      isConnected: () => true, setChannelAdapter, openVirtualChannel: vi.fn(), closeChannel: vi.fn(), sendChannelData: vi.fn(),
    };
    const delivered: string[] = [];
    vi.spyOn(internal, "deliver").mockImplementation((_id, arrival) => { delivered.push(arrival.content); });
    const session = manager.getSession(id)!;
    // turn-1 sent a command; its send is still in flight when the user stops it.
    session.turn = openTurn({ source: "user", content: "run it" }, "turn-1");
    session.turn.status = "waiting";
    manager.stopGeneration(id);
    // The user's next turn watches the same terminal.
    session.turn = openTurn({ source: "user", content: "run it again" }, "turn-2");
    internal.startRemoteTerminalWatcher(id, "remote-t1", { remoteServerId: "srv", remoteProcessId: "rp1" }, "turn-2");
    const watcher = internal.terminalWatchers.get("remote-t1");

    // turn-1's send finally answers.
    internal.startRemoteTerminalWatcher(id, "remote-t1", { remoteServerId: "srv", remoteProcessId: "rp1" }, "turn-1");
    expect(internal.terminalWatchers.get("remote-t1")).toBe(watcher);
    expect(setChannelAdapter).toHaveBeenCalledTimes(1);
    expect(session.pending.open().map((item) => item.id)).toEqual(["remote-t1"]);
    expect(delivered).toEqual([]);
  });
});

describe("long-running services", () => {
  const service = { ...executor, name: "dev", command: "npm run dev", lifecycle: "service" as const };
  const withService = (ctx: ReturnType<typeof setup>) => {
    vi.mocked(ctx.storage.executors.getByWorkspaceId).mockResolvedValue([service] as never);
    vi.mocked(ctx.storage.executors.getById).mockResolvedValue(service as never);
    return ctx;
  };

  it("a started service does not keep the turn waiting, and its step can be completed", async () => {
    let phase = 0;
    let started = "";
    const ctx = withService(setup(async (options) => {
      switch (phase++) {
        case 0: return call("plan", "setPlan", { ...explicitPlan(), steps: [{ id: "dev", title: "Start the dev server" }] });
        case 1: return call("run", "runExecutor", { executorName: "dev", stepId: "dev" });
        case 2: {
          started = JSON.stringify(options.prompt);
          const plan = manager.getSession(id)!.planState.current!;
          return call("done", "setPlan", { ...plan, steps: [{ ...plan.steps[0], status: "completed", result: "Dev server up" }] });
        }
        case 3: return finish("finish", "Dev server running", "The dev server is running.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    }));
    const { manager, id } = ctx;
    await manager.sendMessage(id, "Start the dev server");
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    expect(phase).toBe(4);
    // The start result is read in the same response: a service start is not a handoff.
    expect(started).toContain("long-running service");
    expect(manager.getMessages(id).filter((m) => m.type === "turn_end")).toHaveLength(1);
    expect(manager.getSession(id)!.planState.current).toBeNull();
    expect(turnEnds(manager, id)).toBe(1);
  });

  it("a service's later exit is reported even while not listening (D3)", async () => {
    let phase = 0;
    let news = "";
    const ctx = withService(setup(async (options) => {
      switch (phase++) {
        case 0: return call("run", "runExecutor", { executorName: "dev" });
        case 1: return finish("finish", "Started", "Started.");
        case 2:
          news = JSON.stringify(options.prompt);
          return finish("noted", "Noted", "The dev server stopped.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    }));
    const { manager, id, stop, start } = ctx;
    await manager.sendMessage(id, "Start the dev server");
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    expect(manager.getEventListening(id)).toBe(false);

    stop(start.mock.calls[0][0], 1);
    await vi.waitFor(() => expect(phase).toBe(3));
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    expect(news).toContain("[Executor Event: Process Finished]");
    expect(news).toContain("long-running service you started");
    expect(turnEnds(manager, id)).toBe(2);
  });

  it("a service that dies before it is confirmed up is the result the turn waits for", async () => {
    let phase = 0;
    let woken = "";
    const ctx = withService(setup(async (options) => {
      switch (phase++) {
        case 0: return call("run", "runExecutor", { executorName: "dev" });
        case 1: return text("The dev server is starting.");
        case 2:
          woken = JSON.stringify(options.prompt);
          return finish("finish", "It crashed", "The dev server crashed on start.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    }));
    const { manager, id, start, stop } = ctx;
    // Exits before start() even returns: the start is never confirmed.
    start.mockImplementationOnce((processId: string) => {
      stop(processId, 1);
      return processId;
    });
    await manager.sendMessage(id, "Start the dev server");
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    expect(woken).toContain("Exit Code: 1 (failed)");
    expect(turnEnds(manager, id)).toBe(1);
  });

  it("a service's exit is still reported after the turn that started it was stopped (D3)", async () => {
    let phase = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let news = "";
    const ctx = withService(setup(async (options) => {
      switch (phase++) {
        case 0: return call("run", "runExecutor", { executorName: "dev" });
        // Still working after starting it when the user stops the turn.
        case 1: await gate; return text("late");
        case 2:
          news = JSON.stringify(options.prompt);
          return finish("noted", "Noted", "The dev server stopped.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    }));
    const { manager, id, idle, stop, start } = ctx;
    const sent = manager.sendMessage(id, "Start the dev server, then look around");
    await vi.waitFor(() => expect(phase).toBe(2));
    manager.stopGeneration(id);
    release();
    await sent;
    await idle();
    expect(manager.getSession(id)!.turn).toBeNull();

    stop(start.mock.calls[0][0], 1);
    await vi.waitFor(() => expect(phase).toBe(3));
    expect(news).toContain("long-running service you started");
  });

  it("a remote service whose start was unknown wakes its waiting turn once it is confirmed up", async () => {
    let phase = 0;
    let woken = "";
    const ctx = withService(setup(async (options) => {
      switch (phase++) {
        case 0: return call("run", "runExecutor", { executorName: "dev" });
        case 1:
          woken = JSON.stringify(options.prompt);
          return finish("finish", "Dev server up", "The dev server is up.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    }));
    const { manager, id, idle, bus, storage } = ctx;
    vi.mocked(storage.projects.getById).mockResolvedValue({ id: "p1", path: "/repo", executor_mode: "srv" } as never);
    vi.mocked(storage.remoteServers.getById).mockResolvedValue({ id: "srv" } as never);
    (storage.projectRemotes as unknown as Record<string, unknown>).getByProjectAndServer = vi.fn(async () => ({ remote_path: "/remote/repo" }));
    const remoteStart = vi.fn(async () => ({ kind: "unknown", error: "Remote server unreachable" }) as RemoteStartOutcome);
    manager.setRemoteExecutorStarts({ start: remoteStart, isRetrying: vi.fn(() => false) } as unknown as RemoteExecutorStarts);

    await manager.sendMessage(id, "Start the dev server");
    await idle();
    expect(phase).toBe(1);
    expect(manager.getSession(id)!.turn?.status).toBe("waiting");

    // The worker reconnects and confirms the process: no user message, no exit.
    const processId = `remote-e1-${(remoteStart.mock.calls[0] as unknown as [{ processId: string }])[0].processId}`;
    bus.emit({ type: "executor:started", projectId: "p1", executorId: "e1", processId, target: "srv" });
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    expect(phase).toBe(2);
    expect(woken).toContain("[Executor Event: Service Started]");
    expect(turnEnds(manager, id)).toBe(1);
  });
});

describe("what the UI sees of a turn", () => {
  it("a waiting turn reports status waiting and what it waits for; Stop reports stopped and idle", async () => {
    let phase = 0;
    const { manager, id, idle, emitBranchActivityIfChanged } = setup(async () => {
      switch (phase++) {
        case 0: return call("run", "runExecutor", { executorName: "build" });
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    const sent: Array<Record<string, unknown>> = [];
    manager.subscribe(id, { readyState: 1, send: (data: string) => sent.push(JSON.parse(data)) } as unknown as WebSocket);
    const statuses = () => sent.flatMap((frame) => (frame.JsonPatch as Array<{ path: string; value: { content: string } }> | undefined)
      ?.filter((op) => op.path === "/status").map((op) => op.value.content) ?? []);
    const turnStates = () => sent.filter((frame) => "TurnState" in frame).map((frame) => frame.TurnState);

    await manager.sendMessage(id, "Build it");
    await idle();
    expect(statuses().at(-1)).toBe("waiting");
    expect(turnStates().at(-1)).toEqual({ status: "waiting", waitingFor: ['executor "build" on srv'] });
    expect(emitBranchActivityIfChanged).toHaveBeenLastCalledWith("p1", "dev", expect.objectContaining({ activity: "main-waiting" }));

    manager.stopGeneration(id);
    expect(statuses().at(-1)).toBe("stopped");
    expect(turnStates().at(-1)).toEqual({ status: "idle", waitingFor: [] });
  });
});

describe("what the model is shown (design §11)", () => {
  type Summarizer = { summarize: (session: unknown, previous: string | null, transcript: string) => Promise<string> };

  it("a later stream of the same turn sees the earlier stream's tool results; an ended turn keeps its calls in short", async () => {
    let phase = 0;
    const prompts: string[] = [];
    const { manager, id, idle, stop, start } = setup(async (options) => {
      prompts.push(JSON.stringify(options.prompt));
      switch (phase++) {
        case 0: return call("run", "runExecutor", { executorName: "build" });
        case 1: return finish("finish", "Built", "Built.");
        case 2: return call("status", "getExecutorStatus", { tailLines: 5 });
        case 3: return text("All quiet.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    await manager.sendMessage(id, "Build it");
    await idle();
    stop(start.mock.calls[0][0]);
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    // Woken by the finish, the model still has its own runExecutor call and result.
    expect(prompts[1]).toContain('"toolName":"runExecutor"');
    expect(prompts[1]).toContain("Started \\\"build\\\"");

    await manager.sendMessage(id, "Anything running?");
    await idle();
    // The previous turn keeps its words and its calls, so the steps read as run by calls, not by narration.
    expect(prompts[2]).toContain("Build it");
    expect(prompts[2]).toContain("Built.");
    expect(prompts[2]).toContain('"toolName":"runExecutor"');
  });

  it("past three ended turns the oldest are folded into a rolling summary", async () => {
    const prompts: string[] = [];
    const { manager, id, idle } = setup(async (options) => {
      prompts.push(JSON.stringify(options.prompt));
      return call(`done-${prompts.length}`, "complete_task", { summary: "ok" });
    });
    const summarize = vi.spyOn(manager as unknown as Summarizer, "summarize")
      .mockImplementation(async (_session, previous, transcript) => `${previous ? `${previous} + ` : ""}summary of [${transcript.match(/question \d/g)?.join(", ")}]`);
    for (const n of [1, 2, 3, 4, 5]) {
      await manager.sendMessage(id, `question ${n}`);
      await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
      await idle();
    }
    // Ended turns 1-4: turn 1 folded; after turn 5, turn 2 as well.
    expect(summarize).toHaveBeenCalledTimes(2);
    expect(manager.getSession(id)!.summary?.text).toBe("summary of [question 1] + summary of [question 2]");

    await manager.sendMessage(id, "question 6");
    await idle();
    const last = prompts.at(-1)!;
    expect(last).toContain("[Earlier conversation, summarized]");
    expect(last).not.toContain('"text":"question 1"');
    expect(last).not.toContain('"text":"question 2"');
    for (const kept of ["question 3", "question 4", "question 5", "question 6"]) expect(last).toContain(kept);
  });

  it("a reset drops the summary, even one still being written", async () => {
    const { manager, id, idle } = setup(async () => call("done", "complete_task", { summary: "ok" }));
    let finish!: (text: string) => void;
    vi.spyOn(manager as unknown as Summarizer, "summarize").mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    for (const n of [1, 2, 3, 4]) {
      await manager.sendMessage(id, `question ${n}`);
      await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
      await idle();
    }
    manager.resetSession(id);
    finish("stale summary");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(manager.getSession(id)!.summary).toBeNull();
  });

  it("a turn longer than one summarizer call is folded in batch by batch, its first words included", async () => {
    let turns = 0;
    const { manager, id, idle } = setup(async () => {
      // Every turn: a reply in words. The first reply is very long.
      const n = turns++;
      return text(n === 0 ? "z".repeat(70_000) : "ok");
    });
    const inputs: string[] = [];
    vi.spyOn(manager as unknown as Summarizer, "summarize").mockImplementation(async (_session, previous, transcript) => {
      inputs.push(transcript);
      return `${previous ?? ""}[batch ${inputs.length}]`;
    });
    for (const question of ["Constraint: never touch the payments module.", "q2", "q3", "q4"]) {
      await manager.sendMessage(id, question);
      await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
      await idle();
    }
    await vi.waitFor(() => expect(manager.getSession(id)!.summarizing).toBe(false));
    // Turn 1 (the constraint plus a 70k reply) is folded; it does not fit one call.
    expect(inputs.length).toBe(2);
    expect(inputs[0]).toContain("Constraint: never touch the payments module.");
    expect(inputs[1]).toContain("z".repeat(1_000));
    expect(manager.getSession(id)!.summary!.uptoEntryIndex).toBe(manager.getSession(id)!.turnStarts[1]);
  });
});

