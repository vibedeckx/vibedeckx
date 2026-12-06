import { describe, expect, it, vi } from "vitest";
import { ChatPlanState, MAX_PLAN_AUTHORIZED_DISPATCHES, chatPlanSchema, checkTaskOutcome, type ChatPlanInput } from "./chat-plan.js";
import { ChatSessionManager } from "./chat-session-manager.js";
import type { Storage } from "./storage/types.js";
import type { ProcessManager } from "./process-manager.js";
import type { AgentSessionManager } from "./agent-session-manager.js";
import type { RemotePatchCache } from "./remote-patch-cache.js";

const input = (): ChatPlanInput => chatPlanSchema.parse({
  goal: "Verify the change", completionCriteria: ["Tests pass"],
  steps: [{ id: "test", title: "Run tests" }],
});

describe("Commander task plans", () => {
  it("assigns a usable ID when the model supplies an empty new-plan ID", () => {
    const state = new ChatPlanState();
    const plan = state.apply(chatPlanSchema.parse({ ...input(), planId: "" }));
    expect(plan.planId).toBeTruthy();
    const progress = chatPlanSchema.parse({
      ...plan, steps: [{ ...plan.steps[0], status: "completed", result: "Tests passed" }],
    });
    expect(state.needsConfirmation(progress)).toBe(false);
    state.apply(progress);
    expect(state.unfinishedSteps()).toEqual([]);
  });

  it("requires confirmation for broad goals and allows progress updates after approval", () => {
    const state = new ChatPlanState();
    expect(state.needsConfirmation(input())).toBe(true);
    expect(state.blocked).toBe(true);
    const plan = state.apply(input());
    expect(state.blocked).toBe(false);
    expect(state.needsConfirmation({ ...plan, steps: [{ ...plan.steps[0], status: "completed", result: "Exit code 0" }] })).toBe(false);
    expect(state.needsConfirmation({ ...plan, goal: "Also deploy it", requireConfirmation: false })).toBe(true);
    expect(state.blocked).toBe(true);
  });

  it("does not let an unconfirmed plan bypass confirmation using a new explicit plan", () => {
    const state = new ChatPlanState();
    state.needsConfirmation(input());
    expect(state.needsConfirmation({ ...input(), requireConfirmation: false })).toBe(true);
    expect(state.blocked).toBe(true);
  });

  it("allows explicit instructions and keeps independent task IDs", () => {
    const state = new ChatPlanState();
    expect(state.needsConfirmation({ ...input(), requireConfirmation: false })).toBe(false);
    const first = state.apply(input());
    const second = state.apply(input());
    expect(second.planId).not.toBe(first.planId);
    expect(state.needsConfirmation(first)).toBe(false);
    expect(state.current).toEqual(second);
    expect(chatPlanSchema.safeParse({ ...input(), steps: [input().steps[0], input().steps[0]] }).success).toBe(false);
  });

  it("retires only a finished, unblocked plan when the user speaks", () => {
    const state = new ChatPlanState();
    const plan = state.apply(input());
    state.releaseFinished();
    expect(state.current?.planId).toBe(plan.planId);
    state.apply({ ...plan, steps: [{ ...plan.steps[0], status: "completed", result: "Exit code 0" }] });
    state.needsConfirmation({ ...plan, goal: "Also deploy it" });
    state.releaseFinished();
    expect(state.current?.planId).toBe(plan.planId);
    state.blocked = false;
    state.releaseFinished();
    expect(state.current).toBeNull();
  });

  it("blocks execution tools before plan approval without calling the executor", async () => {
    const getWorkspaceByProjectBranch = vi.fn();
    const manager = new ChatSessionManager(
      { workspaceRegistry: { getWorkspaceByProjectBranch } } as unknown as Storage,
      {} as AgentSessionManager,
      new Map(), new Map(), {} as RemotePatchCache,
    );
    const planState = new ChatPlanState();
    const internal = manager as unknown as {
      sessions: Map<string, unknown>;
      createTools: (projectId: string, branch: string, sessionId: string) => Record<string, {
        needsApproval?: (input: ChatPlanInput, options: unknown) => boolean;
        execute: (input: unknown, options: unknown) => Promise<unknown>;
      }>;
    };
    internal.sessions.set("chat", { planState });
    const tools = internal.createTools("project", "dev", "chat");
    const options = { toolCallId: "call", messages: [] };
    expect(tools.setPlan.needsApproval?.(input(), options)).toBe(true);
    expect(await tools.runExecutor.execute({ executorName: "test" }, options)).toMatchObject({ success: false });
    expect(getWorkspaceByProjectBranch).not.toHaveBeenCalled();
    const unknown = { ...input(), planId: "invented-id" };
    expect(tools.setPlan.needsApproval?.(unknown, options)).toBe(false);
    expect(await tools.setPlan.execute(unknown, options)).toMatchObject({ success: false, message: expect.stringContaining("Unknown plan ID") });
    expect(planState.blocked).toBe(true);
    expect(await tools.setPlan.execute(input(), options)).toMatchObject({ success: true, plan: { goal: "Verify the change" } });
    await tools.runExecutor.execute({ executorName: "test" }, options);
    expect(getWorkspaceByProjectBranch).toHaveBeenCalledOnce();
  });
});

describe("checkTaskOutcome", () => {
  const withSteps = (statuses: Array<"pending" | "completed" | "failed" | "skipped">) => {
    const state = new ChatPlanState();
    const plan = state.apply(chatPlanSchema.parse({
      goal: "Ship", completionCriteria: ["Deployed"],
      steps: statuses.map((_, index) => ({ id: `s${index}`, title: `Step ${index}` })),
    }));
    state.apply(chatPlanSchema.parse({
      ...plan, steps: plan.steps.map((step, index) => ({
        ...step, status: statuses[index], ...(statuses[index] === "pending" ? {} : { result: "done" }),
      })),
    }));
    return state;
  };

  it("completes only when every step is completed or skipped", () => {
    expect(checkTaskOutcome(withSteps(["completed", "skipped"]), "completed", undefined)).toBeNull();
    expect(checkTaskOutcome(withSteps(["completed", "pending"]), "completed", undefined)).toMatch(/unfinished/);
    expect(checkTaskOutcome(withSteps(["failed", "pending"]), "completed", undefined)).toMatch(/"s0" failed/);
    expect(checkTaskOutcome(new ChatPlanState(), "completed", undefined)).toBeNull();
  });

  it("fails only with a reason and, under a plan, a failed step; unreached steps may stay pending", () => {
    expect(checkTaskOutcome(withSteps(["completed", "failed", "pending"]), "failed", "Deploy rejected")).toBeNull();
    expect(checkTaskOutcome(withSteps(["completed", "failed"]), "failed", "  ")).toMatch(/summary/);
    expect(checkTaskOutcome(withSteps(["completed", "pending"]), "failed", "Gave up")).toMatch(/No step/);
    expect(checkTaskOutcome(new ChatPlanState(), "failed", "Machine offline")).toBeNull();
  });
});

describe("new plan step statuses", () => {
  const plan = (requireConfirmation: boolean, status: string) => chatPlanSchema.safeParse({
    goal: "Ship", completionCriteria: ["Deployed"], requireConfirmation,
    steps: [{ id: "a", title: "Build", status }, { id: "b", title: "Deploy" }],
  }).success;
  it("lets a plan that needs no confirmation mark the step it starts, but nothing finished", () => {
    expect(plan(false, "in_progress")).toBe(true);
    expect(plan(true, "in_progress")).toBe(false);
    expect(plan(false, "completed")).toBe(false);
  });
});

describe("plan-authorized agent dispatches", () => {
  const draft = (overrides: Partial<ChatPlanInput> = {}) => chatPlanSchema.parse({
    goal: "Fix and test", completionCriteria: ["Tests pass"],
    steps: [{ id: "fix", title: "Have the agent fix it", dispatch: true }, { id: "test", title: "Run tests" }],
    ...overrides,
  });
  const confirmed = () => {
    const state = new ChatPlanState();
    expect(state.needsConfirmation(draft())).toBe(true);
    return { state, plan: state.apply(draft()) };
  };

  it("authorizes only the dispatch steps of the plan the user confirmed", () => {
    const { state, plan } = confirmed();
    expect(state.dispatchAuthorization("fix")).toEqual({ planId: plan.planId, stepId: "fix" });
    expect(state.dispatchAuthorization("test")).toBeNull();
    expect(state.dispatchAuthorization("nope")).toBeNull();
    expect(state.dispatchAuthorization(undefined)).toBeNull();
  });

  it("a plan the user never saw authorizes nothing", () => {
    const state = new ChatPlanState();
    const plan = draft({ requireConfirmation: false });
    expect(state.needsConfirmation(plan)).toBe(false);
    state.apply(plan);
    expect(state.dispatchAuthorization("fix")).toBeNull();
  });

  it("is limited per step, and ends when the step is finished", () => {
    const { state, plan } = confirmed();
    for (let i = 0; i < MAX_PLAN_AUTHORIZED_DISPATCHES; i++) {
      expect(state.reserveDispatch("fix", `call-${i}`)).not.toBeNull();
    }
    expect(state.dispatchAuthorization("fix")).toBeNull();
    expect(state.reserveDispatch("fix", "one-more")).toBeNull();
    // A reserved call keeps its reservation when asked again.
    expect(state.reserveDispatch("fix", "call-0")).toEqual({ planId: plan.planId, stepId: "fix" });
    expect(state.reservation("call-1")).toEqual({ planId: plan.planId, stepId: "fix" });
    expect(state.reservation("one-more")).toBeNull();

    const fresh = confirmed();
    const done = chatPlanSchema.parse({ ...fresh.plan, steps: [{ ...fresh.plan.steps[0], status: "completed", result: "Fixed" }, fresh.plan.steps[1]] });
    expect(fresh.state.needsConfirmation(done)).toBe(false);
    fresh.state.apply(done);
    expect(fresh.state.dispatchAuthorization("fix")).toBeNull();
    void plan;
  });

  it("a progress update keeps the authorization; changing which steps dispatch needs a new confirmation", () => {
    const { state, plan } = confirmed();
    const progress = chatPlanSchema.parse({ ...plan, steps: [{ ...plan.steps[0], status: "in_progress" }, plan.steps[1]] });
    expect(state.needsConfirmation(progress)).toBe(false);
    state.apply(progress);
    expect(state.dispatchAuthorization("fix")).not.toBeNull();

    const widened = chatPlanSchema.parse({ ...plan, steps: [plan.steps[0], { ...plan.steps[1], dispatch: true }] });
    expect(state.needsConfirmation(widened)).toBe(true);
    // Awaiting the renewed confirmation: nothing goes out on the old authority.
    expect(state.dispatchAuthorization("fix")).toBeNull();
    state.apply(widened);
    expect(state.dispatchAuthorization("test")).not.toBeNull();
  });

  it("a new plan or a discarded one ends the authorization", () => {
    const { state } = confirmed();
    state.apply(draft({ requireConfirmation: false }));
    expect(state.dispatchAuthorization("fix")).toBeNull();
    const again = confirmed();
    again.state.discard();
    expect(again.state.dispatchAuthorization("fix")).toBeNull();
  });
});
