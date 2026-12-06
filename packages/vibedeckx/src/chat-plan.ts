import { randomUUID } from "crypto";
import { z } from "zod";

export const chatPlanSchema = z.object({
  planId: z.string().optional().describe("Omit for a new task; reuse the returned ID for progress updates."),
  goal: z.string().trim().min(1).max(500),
  completionCriteria: z.array(z.string().trim().min(1).max(500)).min(1).max(12),
  requireConfirmation: z.boolean().default(true).describe(
    "False only when the user spelled out the steps themselves. If you worked out the steps (a broad goal, \"you decide the steps\"), it must be true. Writing the completion criteria yourself does not count.",
  ),
  waitingOn: z.string().trim().min(1).max(300).optional().describe(
    "Set only when the next step cannot proceed without a user decision; say what you need. Cleared automatically when the user replies.",
  ),
  steps: z.array(z.object({
    id: z.string().min(1).max(80),
    title: z.string().trim().min(1).max(300),
    status: z.enum(["pending", "in_progress", "completed", "failed", "skipped"]).default("pending"),
    result: z.string().max(2000).optional(),
  })).min(1).max(20),
}).refine((plan) => new Set(plan.steps.map((step) => step.id)).size === plan.steps.length, {
  message: "Step IDs must be unique", path: ["steps"],
}).refine((plan) => plan.planId || plan.steps.every((step) =>
  step.status === "pending" || (step.status === "in_progress" && plan.requireConfirmation === false)), {
  // A plan the user still has to confirm has not started; one that needs no
  // confirmation may already mark the step it is starting.
  message: "New plans must start with pending steps (a plan that needs no confirmation may mark its first step in_progress)", path: ["steps"],
}).refine((plan) => plan.steps.every((step) =>
  !["completed", "failed", "skipped"].includes(step.status) || step.result?.trim()), {
  message: "Finished steps need a result or reason", path: ["steps"],
});

export type ChatPlanInput = z.infer<typeof chatPlanSchema>;

/** How complete_task closes the user's task: goal reached, or not reachable. */
export type TaskOutcome = "completed" | "failed";
export type ChatPlan = ChatPlanInput & { planId: string };

/** Session-local MVP. Conversation tool results are the reconnect snapshot. */
export class ChatPlanState {
  current: ChatPlan | null = null;
  blocked = false;
  /**
   * Turn-contract nudges (plan continuations and no-tool corrections) sent
   * since the last compliant turn, async start, or user message. The watchdog
   * gives up once this passes its budget — stalling an unfinished plan — so a
   * model that only talks cannot burn tokens forever.
   */
  nudges = 0;
  /** Set when the watchdog gave up; cleared by the next user message or plan update. */
  stalled = false;

  needsConfirmation(input: ChatPlanInput): boolean {
    const samePlan = input.planId && input.planId === this.current?.planId;
    // Invalid IDs must reach execute as a recoverable tool result, not throw
    // inside the SDK approval predicate (which emits an unhandled stream error).
    if (input.planId && !samePlan) return false;
    const scope = (plan: ChatPlanInput) => JSON.stringify([
      plan.goal, plan.completionCriteria, plan.steps.map(({ id, title }) => ({ id, title })),
    ]);
    const changed = samePlan && this.current && scope(input) !== scope(this.current);
    const needsApproval = this.blocked || Boolean(changed) || (!samePlan && input.requireConfirmation);
    if (needsApproval) this.blocked = true;
    return needsApproval;
  }

  apply(input: ChatPlanInput): ChatPlan {
    // Called only after the SDK's approval boundary has been satisfied.
    if (input.planId && input.planId !== this.current?.planId) throw new Error("Unknown plan ID.");
    const samePlan = Boolean(input.planId) && input.planId === this.current?.planId;
    this.current = { ...input, planId: input.planId || randomUUID() };
    this.blocked = false;
    this.stalled = false;
    if (!samePlan) this.nudges = 0;
    return this.current;
  }

  /** Steps the plan still owes before complete_task may be called. */
  unfinishedSteps(): ChatPlan["steps"] {
    return this.current?.steps.filter((step) => step.status !== "completed" && step.status !== "skipped") ?? [];
  }

  /**
   * The user spoke after the plan finished: it is history now, so it stops
   * riding along as `<current-plan>` and pulling new requests into it.
   */
  releaseFinished(): void {
    if (this.current && !this.blocked && this.current.steps.length > 0 && this.unfinishedSteps().length === 0) {
      this.current = null;
    }
  }

  /**
   * The user stopped the task: its plan, whether running or still awaiting
   * confirmation, is dropped. It no longer rides along as `<current-plan>`
   * and the watchdog no longer re-drives it. Returns the dropped plan's goal,
   * or null when there was nothing left to drop.
   */
  discard(proposedGoal?: string): string | null {
    const goal = this.unfinishedSteps().length > 0 ? this.current!.goal
      : this.blocked ? proposedGoal ?? this.current?.goal ?? "the proposed plan"
      : null;
    if (goal === null) return null;
    this.current = null;
    this.blocked = false;
    this.stalled = false;
    this.nudges = 0;
    return goal;
  }

  /** The user spoke or async work started: the nudge budget is fresh again. */
  resetNudges(): void {
    this.nudges = 0;
    this.stalled = false;
  }
}

/**
 * Whether complete_task may close the task with this outcome, given the plan.
 * Returns the refusal message, or null when the task may close.
 *
 * - completed: every step is completed or skipped. A failed step is not
 *   papered over: the model retries it or closes the task as failed.
 * - failed: the reason is required, and a plan must show what failed (a
 *   failed step), so the card and the closing agree. Steps never reached
 *   after the failure may stay pending; a task without a plan just needs the
 *   reason.
 */
export function checkTaskOutcome(state: ChatPlanState, outcome: TaskOutcome, summary: string | undefined): string | null {
  const steps = state.current?.steps ?? [];
  const failed = steps.filter((step) => step.status === "failed");
  if (outcome === "failed") {
    if (!summary?.trim()) return "Say in summary what failed and why: it is the user's account of the failed task.";
    if (state.current && failed.length === 0) {
      return "No step of the plan is marked failed. Call setPlan to record the step that failed (status \"failed\", result = what went wrong), then close the task as failed.";
    }
    return null;
  }
  if (failed.length > 0) {
    return `Step ${failed.map((step) => `"${step.id}"`).join(", ")} failed, so the task is not completed. Retry it or try another way if that can still reach the goal; otherwise call complete_task with outcome "failed" and say why. Do not relabel a failed step as skipped.`;
  }
  if (steps.some((step) => step.status !== "completed" && step.status !== "skipped")) {
    return "The plan still has unfinished steps. Update their results before completing the task.";
  }
  return null;
}
