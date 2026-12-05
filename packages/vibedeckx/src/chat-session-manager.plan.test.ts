import { describe, expect, it, vi } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import { ChatSessionManager } from "./chat-session-manager.js";
import { chatPlanSchema, type ChatPlan } from "./chat-plan.js";
import { resolveChatModel } from "./utils/chat-model.js";
import type { Storage } from "./storage/types.js";
import type { ProcessManager } from "./process-manager.js";
import type { AgentSessionManager } from "./agent-session-manager.js";
import type { RemotePatchCache } from "./remote-patch-cache.js";

vi.mock("./utils/chat-model.js", () => ({ resolveChatModel: vi.fn() }));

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
const draft = () => chatPlanSchema.parse({
  goal: "Verify the change", completionCriteria: ["Tests pass"],
  steps: [{ id: "test", title: "Run tests" }],
});

function setup(doStream: MockLanguageModelV3["doStream"]) {
  const model = new MockLanguageModelV3({ doStream });
  vi.mocked(resolveChatModel).mockResolvedValue(model);
  const emitActivity = vi.fn();
  const manager = new ChatSessionManager(
    {} as Storage,
    {
      emitBranchActivityIfChanged: emitActivity,
      getCurrentBranchActivity: vi.fn(() => "main-running"),
    } as unknown as AgentSessionManager,
    new Map(), new Map(), {} as RemotePatchCache,
  );
  vi.spyOn(manager as unknown as { getSystemPrompt: () => Promise<string> }, "getSystemPrompt").mockResolvedValue("Commander");
  const id = manager.getOrCreateSession("project", "dev", "user");
  return { manager, id, model, emitActivity };
}

function currentPlan(options: CallOptions): ChatPlan | null {
  const system = options.prompt.find((message) => message.role === "system");
  const json = system?.content.match(/<current-plan>\n(.*?)\n<\/current-plan>/s)?.[1];
  return json ? JSON.parse(json) : null;
}

describe("Commander plans across real SDK turns", () => {
  it("keeps an approved plan across turns, re-drives it while it idles, then clears it after completion", async () => {
    let phase = 0;
    let approvedId = "";
    const seen: ChatPlan[] = [];
    const { manager, id } = setup(async (options) => {
      switch (phase++) {
        case 0: return call("create", "setPlan", draft());
        case 1: {
          // The approval-resume pass receives the executed setPlan result.
          const plan = manager.getSession(id)!.planState.current!;
          approvedId = plan.planId;
          return call("progress", "setPlan", { ...plan, steps: [{ ...plan.steps[0], status: "in_progress" }] });
        }
        // Talking without starting anything: the plan still owes a step and
        // nothing is in flight, so the watchdog re-drives the model.
        case 2: return text("Tests are running.");
        case 3: {
          expect(JSON.stringify(options.prompt)).toContain("[Plan Continuation]");
          const plan = currentPlan(options)!;
          seen.push(plan);
          return call("still-running", "setPlan", plan);
        }
        case 4: return text("Waiting for the test result.");
        case 5: {
          const plan = currentPlan(options)!;
          seen.push(plan);
          return call("finish-step", "setPlan", {
            ...plan, steps: [{ ...plan.steps[0], status: "completed", result: "Test process exited with code 0" }],
          });
        }
        case 6: return finish("finish-task", "Tests passed", "Tests passed.");
        case 7:
          expect(currentPlan(options)).toBeNull();
          return finish("unrelated", "Answered the question", "Here is the answer.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });

    await manager.sendMessage(id, "Verify the change");
    const approval = manager.getMessages(id).find((message) => message.type === "tool_approval_request");
    expect(approval?.type).toBe("tool_approval_request");
    if (approval?.type !== "tool_approval_request") throw new Error("Missing approval");
    expect(manager.resolveToolApproval(id, approval.approvalId, true)).toBe(true);
    await vi.waitFor(() => expect(manager.getSession(id)!.taskCompleted).toBe(true));
    await vi.waitFor(() => expect(manager.getSession(id)!.abortController).toBeNull());

    expect(seen).toHaveLength(2);
    for (const snapshot of seen) {
      expect(snapshot.planId).toBe(approvedId);
      expect(snapshot.steps[0]).toMatchObject({ id: "test", status: "in_progress" });
      expect(snapshot.completionCriteria).toEqual(["Tests pass"]);
    }
    const continuations = manager.getMessages(id).filter((message) => message.type === "user" && message.content.startsWith("[Plan Continuation]"));
    expect(continuations).toHaveLength(2);
    expect(continuations.every((message) => message.type === "user" && message.origin === "commander")).toBe(true);
    const typed = manager.getMessages(id).find((message) => message.type === "user" && message.content === "Verify the change");
    expect(typed?.type === "user" && typed.origin).toBeUndefined();
    expect(manager.getMessages(id).filter((message) => message.type === "tool_approval_request")).toHaveLength(1);
    // Only the confirmed call says so; the progress update that follows is a plain success.
    const planResults = manager.getMessages(id).flatMap((message) =>
      message.type === "tool_result" && message.tool === "setPlan" ? [JSON.parse(message.output)] : []);
    expect(planResults[0]).toMatchObject({ success: true, confirmedByUser: true, message: expect.stringContaining("Start its first step now") });
    expect(planResults[1]).not.toHaveProperty("confirmedByUser");
    expect(manager.getMessages(id).filter((message) => message.type === "system")).toEqual([]);
    expect(manager.getSession(id)!.planState.current).toBeNull();
    await manager.sendMessage(id, "An unrelated question");
    expect(manager.getSession(id)!.taskCompleted).toBe(true);
    expect(manager.getMessages(id).filter((message) => message.type === "error")).toEqual([]);
    const completions = manager.getMessages(id).filter((message) => message.type === "tool_result" && message.tool === "complete_task");
    expect(completions).toHaveLength(2);
    for (const message of completions) {
      if (message.type === "tool_result") expect(JSON.parse(message.output).completed).toBe(true);
    }
  });

  it("returns an unknown ID as a visible tool result and lets the model recover in the same turn", async () => {
    let phase = 0;
    const { manager, id } = setup(async (options) => {
      switch (phase++) {
        case 0: return call("bad-id", "setPlan", { ...draft(), planId: "plan-1" });
        case 1:
          expect(JSON.stringify(options.prompt)).toContain("Unknown plan ID");
          return call("corrected", "setPlan", { ...draft(), requireConfirmation: false });
        case 2: return text("Plan created.");
        // Re-driven once; a plan waiting on the user is left alone.
        case 3: {
          const plan = currentPlan(options)!;
          return call("ask", "setPlan", { ...plan, waitingOn: "Which test suite should run?" });
        }
        case 4: return text("Which test suite should run?");
        // The user's reply clears the wait before the model sees the plan again.
        case 5: {
          const plan = currentPlan(options)!;
          expect(plan.waitingOn).toBeUndefined();
          return call("done", "setPlan", { ...plan, steps: [{ ...plan.steps[0], status: "skipped", result: "User chose not to run tests" }] });
        }
        case 6: return finish("finish", "Nothing to run", "Nothing to run.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    await manager.sendMessage(id, "Run the tests");
    const result = manager.getMessages(id).find((message) => message.type === "tool_result" && message.toolUseId === "bad-id");
    expect(result?.type).toBe("tool_result");
    if (result?.type === "tool_result") expect(JSON.parse(result.output)).toMatchObject({ success: false, message: expect.stringContaining("Unknown plan ID") });
    expect(manager.getSession(id)!.planState.current?.goal).toBe("Verify the change");
    await vi.waitFor(() => expect(manager.getSession(id)!.planState.current?.waitingOn).toBe("Which test suite should run?"));
    await vi.waitFor(() => expect(manager.getSession(id)!.abortController).toBeNull());
    expect(phase).toBe(5);
    expect(manager.getMessages(id).filter((message) => message.type === "tool_approval_request" || message.type === "error")).toEqual([]);

    await manager.sendMessage(id, "Skip the tests");
    await vi.waitFor(() => expect(manager.getSession(id)!.abortController).toBeNull());
    expect(phase).toBe(7);
    expect(manager.getSession(id)!.taskCompleted).toBe(true);
    expect(manager.getSession(id)!.planState.current).toBeNull();
  });
});

describe("Stop cancels the plan", () => {
  const cancelled = (manager: ChatSessionManager, id: string) => manager.getMessages(id)
    .filter((message) => message.type === "system" && message.content.startsWith("[Plan Cancelled]"));

  it("a plan card awaiting confirmation is declined and dropped, and the session is free again", async () => {
    let phase = 0;
    const { manager, id } = setup(async () => {
      switch (phase++) {
        case 0: return call("create", "setPlan", draft());
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    await manager.sendMessage(id, "Verify the change");
    const session = manager.getSession(id)!;
    expect(session.status).toBe("running");
    expect(session.planState.blocked).toBe(true);

    expect(manager.stopGeneration(id)).toBe(true);
    const card = manager.getMessages(id).find((message) => message.type === "tool_approval_request");
    expect(card).toMatchObject({ resolved: "denied" });
    expect(session.planState).toMatchObject({ current: null, blocked: false });
    expect(cancelled(manager, id)).toEqual([expect.objectContaining({ content: expect.stringContaining('"Verify the change"') })]);
    expect(session.status).toBe("stopped");
    expect(phase).toBe(1);
  });

  it("a running plan is dropped: the next message neither carries it nor is re-driven by it", async () => {
    let phase = 0;
    let next = "";
    const { manager, id } = setup(async (options) => {
      switch (phase++) {
        case 0: return call("create", "setPlan", { ...draft(), requireConfirmation: false });
        case 1:
          // The user hits Stop while the model is working on the plan.
          expect(manager.stopGeneration(id)).toBe(true);
          return text("Running the tests.");
        case 2:
          next = JSON.stringify(options.prompt);
          expect(currentPlan(options)).toBeNull();
          return finish("answer", "Answered", "Here is the answer.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    await manager.sendMessage(id, "Verify the change");
    await vi.waitFor(() => expect(manager.getSession(id)!.abortController).toBeNull());
    expect(manager.getSession(id)!.planState.current).toBeNull();
    expect(cancelled(manager, id)).toHaveLength(1);

    await manager.sendMessage(id, "An unrelated question");
    await vi.waitFor(() => expect(manager.getSession(id)!.abortController).toBeNull());
    expect(phase).toBe(3);
    expect(next).not.toContain("[Plan Continuation]");
  });

  it("a plan approved just before Stop is not restored by the stopped resume", async () => {
    let phase = 0;
    const { manager, id } = setup(async (options) => {
      // As a real provider's fetch does, a stopped stream's call fails at once.
      if (options.abortSignal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
      switch (phase++) {
        case 0: return call("create", "setPlan", draft());
        // The next user message: the dropped plan is not carried.
        case 1:
          expect(currentPlan(options)).toBeNull();
          return finish("answer", "Answered", "Here is the answer.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    await manager.sendMessage(id, "Verify the change");
    const approval = manager.getMessages(id).find((message) => message.type === "tool_approval_request");
    if (approval?.type !== "tool_approval_request") throw new Error("Missing approval");

    // Hold the approval resume in its setup, then Stop before it reaches the model.
    let release!: (prompt: string) => void;
    vi.spyOn(manager as unknown as { getSystemPrompt: () => Promise<string> }, "getSystemPrompt")
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    expect(manager.resolveToolApproval(id, approval.approvalId, true)).toBe(true);
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(manager.stopGeneration(id)).toBe(true);
    release("Commander");
    await vi.waitFor(() => expect(manager.getSession(id)!.abortController).toBeNull());
    expect(manager.getSession(id)!.planState.current).toBeNull();

    await manager.sendMessage(id, "An unrelated question");
    await vi.waitFor(() => expect(manager.getSession(id)!.abortController).toBeNull());
    expect(phase).toBe(2);
  });

  it("Stop with no plan adds nothing", async () => {
    const { manager, id } = setup(async () => {
      expect(manager.stopGeneration(id)).toBe(true);
      return text("Hello.");
    });
    await manager.sendMessage(id, "Hi");
    await vi.waitFor(() => expect(manager.getSession(id)!.abortController).toBeNull());
    expect(cancelled(manager, id)).toEqual([]);
  });
});

describe("complete_task outcomes", () => {
  const closing = (id: string, input: unknown, words?: string) => response([
    ...(words ? [
      { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: words },
      { type: "text-end", id: "text" },
    ] as StreamPart[] : []),
    { type: "tool-call", toolCallId: id, toolName: "complete_task", input: JSON.stringify(input) },
  ], true);
  const results = (manager: ChatSessionManager, id: string) => manager.getMessages(id)
    .flatMap((message) => message.type === "tool_result" && message.tool === "complete_task" ? [JSON.parse(message.output)] : []);
  const dots = (emitActivity: ReturnType<typeof vi.fn>) =>
    emitActivity.mock.calls.map((args) => (args[2] as { activity: string }).activity);
  const twoSteps = () => chatPlanSchema.parse({
    goal: "Ship the fix", completionCriteria: ["Deployed"], requireConfirmation: false,
    steps: [{ id: "build", title: "Build" }, { id: "deploy", title: "Deploy" }],
  });

  it("a failed step blocks a completed close; the task closes as failed with a reason, and the dot turns amber", async () => {
    let phase = 0;
    const { manager, id, emitActivity } = setup(async () => {
      const plan = manager.getSession(id)!.planState.current;
      switch (phase++) {
        case 0: return call("create", "setPlan", twoSteps());
        case 1: return call("fail-build", "setPlan", {
          ...plan, steps: [{ ...plan!.steps[0], status: "failed", result: "Build exited 1: missing dependency" }, plan!.steps[1]],
        });
        case 2: return closing("as-done", {});
        case 3: return closing("no-reason", { outcome: "failed" });
        case 4: return closing("as-failed", { outcome: "failed", summary: "The build fails on a missing dependency" }, "The build failed, so nothing was deployed.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    await manager.sendMessage(id, "Ship the fix");
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());

    const [asDone, noReason, asFailed] = results(manager, id);
    expect(asDone).toMatchObject({ completed: false, message: expect.stringContaining('outcome "failed"') });
    expect(noReason).toMatchObject({ completed: false, message: expect.stringContaining("summary") });
    expect(asFailed).toMatchObject({ completed: true, outcome: "failed", planId: expect.any(String) });
    expect(phase).toBe(5);
    const session = manager.getSession(id)!;
    expect(session).toMatchObject({ taskCompleted: true, taskFailed: true });
    expect(session.planState.current).toBeNull();
    expect(dots(emitActivity)).not.toContain("main-completed");
    expect(dots(emitActivity).at(-1)).toBe("stopped");
  });

  it("closing as failed needs the plan to show what failed", async () => {
    let phase = 0;
    const { manager, id } = setup(async () => {
      switch (phase++) {
        case 0: return call("create", "setPlan", twoSteps());
        case 1: return closing("unrecorded", { outcome: "failed", summary: "It cannot work" });
        // Refused: the plan owes steps, so the watchdog re-drives; the user stops it.
        case 2: expect(manager.stopGeneration(id)).toBe(true); return text("Stopping.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    await manager.sendMessage(id, "Ship the fix");
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    expect(results(manager, id)[0]).toMatchObject({ completed: false, message: expect.stringContaining("No step of the plan is marked failed") });
    expect(manager.getSession(id)!.taskFailed).toBe(false);
  });

  it("a refused failed close followed by text only never turns the dot cyan", async () => {
    let phase = 0;
    const { manager, id, emitActivity } = setup(async () => {
      switch (phase++) {
        case 0: return closing("no-reason", { outcome: "failed" });
        case 1: return text("The machine is offline, so I could not restart the dev server.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    await manager.sendMessage(id, "Restart the dev server");
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    expect(results(manager, id)[0]).toMatchObject({ completed: false });
    expect(manager.getSession(id)!.taskCompleted).toBe(false);
    expect(dots(emitActivity)).not.toContain("main-completed");
    expect(dots(emitActivity).at(-1)).toBe("stopped");
  });

  it("a refused failed close at the step limit is asked for again, and the failure gets its reason", async () => {
    let phase = 0;
    let retried = "";
    const { manager, id, emitActivity } = setup(async (options) => {
      const step = phase++;
      // Five lookups, then a refused close as the sixth and last step.
      if (step < 5) return call(`look-${step}`, "listTerminals", {});
      if (step === 5) return closing("no-reason", { outcome: "failed" });
      if (step === 6) {
        retried = JSON.stringify(options.prompt);
        return closing("with-reason", { outcome: "failed", summary: "The machine is offline" }, "The machine is offline, so I could not restart it.");
      }
      throw new Error(`Unexpected model call ${phase}`);
    });
    await manager.sendMessage(id, "Restart the dev server");
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    expect(phase).toBe(7);
    expect(retried).toContain("Your complete_task call was refused");
    expect(results(manager, id)).toEqual([
      expect.objectContaining({ completed: false }),
      expect.objectContaining({ completed: true, outcome: "failed" }),
    ]);
    expect(manager.getSession(id)).toMatchObject({ taskCompleted: true, taskFailed: true });
    expect(dots(emitActivity)).not.toContain("main-completed");
    expect(dots(emitActivity).at(-1)).toBe("stopped");
  });

  it("a task without a plan closes as failed with a reason; the next request starts clean", async () => {
    let phase = 0;
    const { manager, id, emitActivity } = setup(async () => {
      switch (phase++) {
        case 0: return closing("failed", { outcome: "failed", summary: "The machine is offline" }, "I cannot reach the machine.");
        case 1: return finish("done", "Answered", "Here is the answer.");
        default: throw new Error(`Unexpected model call ${phase}`);
      }
    });
    await manager.sendMessage(id, "Restart the dev server");
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    expect(manager.getSession(id)!.taskFailed).toBe(true);
    expect(results(manager, id)[0]).not.toHaveProperty("planId");
    expect(dots(emitActivity).at(-1)).toBe("stopped");

    await manager.sendMessage(id, "An unrelated question");
    await vi.waitFor(() => expect(manager.getSession(id)!.turn).toBeNull());
    expect(manager.getSession(id)).toMatchObject({ taskCompleted: true, taskFailed: false });
    expect(dots(emitActivity).at(-1)).toBe("main-completed");
  });
});
