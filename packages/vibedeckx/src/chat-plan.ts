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
    dispatch: z.boolean().optional().describe(
      "True for a step that hands work to a coding agent (spawnAgentSession / sendToAgentSession). The user confirms it with the plan.",
    ),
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

/** How many agent dispatches one confirmed `dispatch` step may make without asking again. */
export const MAX_PLAN_AUTHORIZED_DISPATCHES = 3;

/** Session-local MVP. Conversation tool results are the reconnect snapshot. */
export class ChatPlanState {
  current: ChatPlan | null = null;
  blocked = false;
  /**
   * The plan whose current scope the user confirmed on its card. A plan that
   * never needed confirmation (requireConfirmation=false) is not confirmed:
   * the user never saw it. Cleared by a new plan; a scope change re-blocks it
   * until the user confirms again.
   */
  confirmedPlanId: string | null = null;
  /** Tool calls let through without asking on the confirmed plan's authority, by step id. */
  private dispatches = new Map<string, Set<string>>();
  /** The same, by tool call id: what a waived call was authorized by. */
  private reservations = new Map<string, { planId: string; stepId: string }>();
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
    // Which steps dispatch coding agents is part of what the user confirms.
    const scope = (plan: ChatPlanInput) => JSON.stringify([
      plan.goal, plan.completionCriteria, plan.steps.map(({ id, title, dispatch }) => ({ id, title, dispatch: dispatch === true })),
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
    const confirmed = this.blocked;
    this.current = { ...input, planId: input.planId || randomUUID() };
    if (confirmed) {
      // The user just confirmed this scope: its dispatch steps start fresh.
      this.confirmedPlanId = this.current.planId;
      this.clearDispatches();
    } else if (!samePlan) {
      this.confirmedPlanId = null;
      this.clearDispatches();
    }
    this.blocked = false;
    this.stalled = false;
    if (!samePlan) this.nudges = 0;
    return this.current;
  }

  /**
   * Whether a spawn/send for this step goes out without asking, because the
   * user confirmed it as part of the plan: the plan is the one they confirmed
   * and is not awaiting a renewed confirmation, the step is marked `dispatch`
   * and not finished, and its budget of dispatches is not used up. Returns
   * the authorizing step, or null.
   */
  dispatchAuthorization(stepId: string | undefined): { planId: string; stepId: string } | null {
    const plan = this.current;
    if (!stepId || !plan || this.blocked || plan.planId !== this.confirmedPlanId) return null;
    const step = plan.steps.find((candidate) => candidate.id === stepId);
    if (!step?.dispatch || (step.status !== "pending" && step.status !== "in_progress")) return null;
    if ((this.dispatches.get(stepId)?.size ?? 0) >= MAX_PLAN_AUTHORIZED_DISPATCHES) return null;
    return { planId: plan.planId, stepId };
  }

  /**
   * Take one of the step's slots for this tool call, at the moment its
   * approval is waived — not when it runs: calls of one step are all checked
   * before any runs, so counting later would let them all through. Asking
   * again for the same call returns its reservation. Null when not
   * authorized (the call then asks the user).
   */
  reserveDispatch(stepId: string | undefined, toolCallId: string): { planId: string; stepId: string } | null {
    const held = this.reservations.get(toolCallId);
    if (held) return held;
    const authority = this.dispatchAuthorization(stepId);
    if (!authority) return null;
    const calls = this.dispatches.get(authority.stepId) ?? new Set<string>();
    calls.add(toolCallId);
    this.dispatches.set(authority.stepId, calls);
    this.reservations.set(toolCallId, authority);
    return authority;
  }

  /**
   * Whether the user confirmed the current plan on its card, it is not
   * awaiting a renewed confirmation, and it still has steps to do — the
   * authority under which preparatory actions (opening a terminal) go ahead
   * without asking even in a stream nobody is watching.
   */
  confirmedAndUnfinished(): boolean {
    const plan = this.current;
    return Boolean(plan) && !this.blocked && plan!.planId === this.confirmedPlanId && this.unfinishedSteps().length > 0;
  }

  /** What let this tool call through without asking, if anything. */
  reservation(toolCallId: string): { planId: string; stepId: string } | null {
    return this.reservations.get(toolCallId) ?? null;
  }

  private clearDispatches(): void {
    this.dispatches.clear();
    this.reservations.clear();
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
    this.confirmedPlanId = null;
    this.clearDispatches();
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
