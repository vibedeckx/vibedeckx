// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectTaskPlans, TaskPlanPanel, type PinnedTaskPlan } from "./task-plan-panel";
import type { TaskPlan } from "./task-plan-card";
import type { AgentMessage } from "@/hooks/use-chat-session";
import { api } from "@/lib/api";

vi.mock("@/lib/api", () => ({ api: { chatToolApproval: vi.fn(async () => {}) } }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const plan = (): TaskPlan => ({
  planId: "plan-1", goal: "Verify and preview", completionCriteria: ["Tests pass", "Preview accessible"],
  steps: [{ id: "test", title: "Run tests", status: "in_progress" }, { id: "preview", title: "Start preview", status: "pending" }],
});
const result = (value: TaskPlan): AgentMessage => ({ type: "tool_result", tool: "setPlan", output: JSON.stringify({ success: true, plan: value }), timestamp: 0 });
const task = (value = plan()): PinnedTaskPlan => ({ key: `plan:${value.planId}`, plan: value });

describe("collectTaskPlans", () => {
  it("stops showing waitingOn once the user has replied, until the next plan snapshot", () => {
    const asking = { ...plan(), waitingOn: "Which suite?" };
    const messages: AgentMessage[] = [result(asking)];
    expect(collectTaskPlans(messages).current?.plan.waitingOn).toBe("Which suite?");
    messages.push({ type: "user", content: "The unit suite", timestamp: 1 });
    expect(collectTaskPlans(messages).current?.plan.waitingOn).toBeUndefined();
    messages.push(result(asking));
    expect(collectTaskPlans(messages).current?.plan.waitingOn).toBe("Which suite?");
    // System-injected turns are not the user's answer.
    messages.push({ type: "user", content: "[Plan Continuation]\nact", origin: "commander", timestamp: 2 });
    expect(collectTaskPlans(messages).current?.plan.waitingOn).toBe("Which suite?");
  });

  it("retires a plan, running or awaiting confirmation, once Stop cancelled it", () => {
    const cancelled: AgentMessage = { type: "system", content: '[Plan Cancelled] Stopped by you: "Verify and preview" will not be continued.', timestamp: 1 };
    const running: AgentMessage[] = [result(plan()), cancelled];
    expect(collectTaskPlans(running).current).toBeNull();
    // The snapshot stays in history for the inline cards, marked cancelled.
    expect(collectTaskPlans(running).history.get("plan-1")).toBeDefined();
    expect(collectTaskPlans(running).cancelled.has("plan-1")).toBe(true);
    expect(collectTaskPlans([result(plan())]).cancelled.size).toBe(0);
    const proposed: AgentMessage[] = [
      { type: "tool_approval_request", tool: "setPlan", input: plan(), approvalId: "a1", resolved: "denied", timestamp: 0 },
      cancelled,
    ];
    expect(collectTaskPlans(proposed).current).toBeNull();
    // A later plan is shown again.
    expect(collectTaskPlans([...running, result({ ...plan(), planId: "plan-2" })]).current?.plan.planId).toBe("plan-2");
  });

  it("retires a finished plan once the user speaks again, keeping an unfinished one", () => {
    const done = { ...plan(), steps: plan().steps.map((step) => ({ ...step, status: "completed" as const })) };
    const messages: AgentMessage[] = [result(done)];
    expect(collectTaskPlans(messages).current?.plan.planId).toBe("plan-1");
    messages.push({ type: "user", content: "[Plan Continuation]\nact", origin: "commander", timestamp: 1 });
    expect(collectTaskPlans(messages).current?.plan.planId).toBe("plan-1");
    // Bracket-prefixed text the user typed is still the user speaking.
    messages.push({ type: "user", content: "[Follow-up] What changed?", timestamp: 2 });
    const state = collectTaskPlans(messages);
    expect(state.current).toBeNull();
    expect(state.history.get("plan-1")?.plan).toEqual(done);
    expect(collectTaskPlans([result(plan()), { type: "user", content: "Go on", timestamp: 3 }]).current?.plan.planId).toBe("plan-1");
  });

  it("marks a plan failed when complete_task closes its task as failed, and retires it once the user speaks", () => {
    const failedPlan: TaskPlan = { ...plan(), steps: [
      { id: "test", title: "Run tests", status: "failed", result: "3 tests fail" },
      { id: "preview", title: "Start preview", status: "pending" },
    ] };
    const close = (output: unknown): AgentMessage => ({ type: "tool_result", tool: "complete_task", output: JSON.stringify(output), timestamp: 1 });
    const messages: AgentMessage[] = [result(failedPlan), close({ completed: true, outcome: "failed", planId: "plan-1", message: "Task closed as failed: tests fail" })];
    let state = collectTaskPlans(messages);
    expect(state.current).toMatchObject({ failed: true });
    expect(state.failed.has("plan-1")).toBe(true);
    // A refused close or a completed one does not mark it failed.
    expect(collectTaskPlans([result(failedPlan), close({ completed: false, message: "no" })]).current?.failed).toBeUndefined();
    expect(collectTaskPlans([result(plan()), close({ completed: true, outcome: "completed" })]).failed.size).toBe(0);
    // Commander-injected messages keep it; the user speaking retires it, though steps never finished.
    messages.push({ type: "user", content: "[Plan Continuation]\nact", origin: "commander", timestamp: 2 });
    expect(collectTaskPlans(messages).current?.failed).toBe(true);
    messages.push({ type: "user", content: "Try another way", timestamp: 3 });
    state = collectTaskPlans(messages);
    expect(state.current).toBeNull();
    expect(state.failed.has("plan-1")).toBe(true);
  });

  it("a later failure without a plan does not mark the earlier finished plan failed", () => {
    const done: TaskPlan = { ...plan(), steps: plan().steps.map((step) => ({ ...step, status: "completed" as const, result: "ok" })) };
    const messages: AgentMessage[] = [
      result(done),
      { type: "tool_result", tool: "complete_task", output: JSON.stringify({ completed: true, outcome: "completed" }), timestamp: 1 },
      // An event opens another turn (not the user), which fails with no plan.
      { type: "user", content: "[Executor Event] dev server exited", origin: "commander", timestamp: 2 },
      { type: "tool_result", tool: "complete_task", output: JSON.stringify({ completed: true, outcome: "failed", message: "Task closed as failed: offline" }), timestamp: 3 },
    ];
    const state = collectTaskPlans(messages);
    expect(state.current?.plan.planId).toBe("plan-1");
    expect(state.current?.failed).toBeUndefined();
    expect(state.failed.size).toBe(0);
  });
});

describe("pinned task plan", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => { vi.clearAllMocks(); host = document.createElement("div"); root = createRoot(host); });
  afterEach(async () => { await act(async () => root.unmount()); });
  const render = async (value: PinnedTaskPlan) => {
    await act(async () => root.render(<TaskPlanPanel key={value.key} task={value} sessionId="chat" />));
  };
  const toggle = () => host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;

  it("opens a new plan and preserves collapse while progress keeps updating", async () => {
    await render(task());
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector("ol")).not.toBeNull();
    await act(async () => toggle().click());
    const updated = plan();
    updated.steps[0] = { ...updated.steps[0], status: "completed", result: "Tests passed" };
    updated.steps[1].status = "in_progress";
    await render(task(updated));
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector("ol")).toBeNull();
    expect(host.textContent).toContain("1/2");
    expect(host.textContent).toContain("Start preview");
  });

  it("collapses on completion, allows reopening and opens the next task", async () => {
    await render(task());
    const completed = plan();
    completed.steps = completed.steps.map((step) => ({ ...step, status: "completed", result: "Passed" }));
    await render(task(completed));
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(host.textContent).toContain("Completed");
    await act(async () => toggle().click());
    expect(host.querySelector("ol")).not.toBeNull();
    await render(task({ ...plan(), planId: "plan-2", goal: "Next task" }));
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(host.textContent).toContain("Next task");
  });

  it("shows a task closed as failed as failed, collapsed, with unfinished steps not done", async () => {
    const failedPlan: TaskPlan = { ...plan(), steps: [
      { id: "test", title: "Run tests", status: "failed", result: "3 tests fail" },
      { id: "preview", title: "Start preview", status: "pending" },
    ] };
    await render(task(failedPlan));
    expect(host.textContent).toContain("Failed · Run tests");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    await render({ ...task(failedPlan), failed: true, stalled: true });
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(host.textContent).toContain("Task failed · Run tests");
    expect(host.textContent).not.toContain("Completed");
    expect(host.textContent).not.toContain("Stalled");
    await act(async () => toggle().click());
    expect(host.textContent).toContain("Failed · 0/2");
    expect(host.querySelectorAll('[aria-label="Not done"]')).toHaveLength(1);
    expect(host.querySelectorAll(".animate-spin")).toHaveLength(0);
  });

  it("opens a confirmation request even after collapsing the existing plan", async () => {
    await render(task());
    await act(async () => toggle().click());
    const approval: Extract<AgentMessage, { type: "tool_approval_request" }> = {
      type: "tool_approval_request", tool: "setPlan", input: plan(), approvalId: "approval", timestamp: 1,
    };
    await render({ key: "approval:approval", plan: plan(), approval });
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(host.textContent).toContain("Needs confirmation");
    const approve = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("Confirm and execute"))!;
    await act(async () => approve.click());
    expect(api.chatToolApproval).toHaveBeenCalledWith("chat", "approval", true);
    await render({ key: "approval:approval", plan: plan(), approval: { ...approval, resolved: "denied" } });
    expect(host.textContent).toContain("Plan declined");
    expect(host.textContent).not.toContain("Needs confirmation");
  });

  it("retains history snapshots and pins only the latest plan or approval", () => {
    const first = plan();
    const next = { ...plan(), planId: "plan-2", goal: "Second task" };
    const update = { ...next, steps: next.steps.map((step) => ({ ...step, status: "completed" as const, result: "Done" })) };
    const messages: AgentMessage[] = [result(first), result(next), result(update),
      { type: "tool_result", tool: "setPlan", output: '{"success":false}', timestamp: 1 },
    ];
    const state = collectTaskPlans(messages);
    expect(state.history.size).toBe(2);
    expect(state.history.get("plan-2")).toEqual({ firstIndex: 1, plan: update });
    expect(state.current?.plan).toEqual(update);
    const approval: Extract<AgentMessage, { type: "tool_approval_request" }> = {
      type: "tool_approval_request", tool: "setPlan", input: { ...next, goal: "Revised task" }, approvalId: "new", timestamp: 2,
    };
    expect(collectTaskPlans([...messages, approval]).current?.key).toBe("approval:new");
    expect(collectTaskPlans([]).current).toBeNull();
  });
});
