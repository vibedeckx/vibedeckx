"use client";

import { useId, useState } from "react";
import { CheckCircle2, ChevronDown, ChevronRight, Circle, Loader2, TriangleAlert, XCircle } from "lucide-react";
import type { AgentMessage } from "@/hooks/use-chat-session";
import { TaskPlanCard, parseTaskPlan, readPlanResult, type TaskPlan } from "./task-plan-card";
import { ToolApprovalCard } from "./tool-approval-card";

type PlanApproval = Extract<AgentMessage, { type: "tool_approval_request" }>;
export interface PinnedTaskPlan {
  key: string;
  plan: TaskPlan;
  approval?: PlanApproval;
  /** The watchdog gave up on this plan; the user has to re-drive it. */
  stalled?: boolean;
  /** The commander closed this plan's task as failed (complete_task outcome "failed"). */
  failed?: boolean;
}

/**
 * The plan a complete_task result closed as failed, by the planId the backend
 * names. A failure without one (a task with no plan) marks no plan: the plan
 * still pinned may be an earlier one that finished.
 */
function planClosedAsFailed(output: string): string | null {
  try {
    const result = JSON.parse(output);
    return result?.completed === true && result.outcome === "failed" && typeof result.planId === "string" ? result.planId : null;
  } catch { return null; }
}

/** Prefix of the system entry the backend pushes when it gives up on a plan. */
export const PLAN_STALLED_PREFIX = "[Plan Stalled]";
/** Same, for a task the commander ran without a plan; it does not touch the plan panel. */
export const COMMANDER_STALLED_PREFIX = "[Commander Stalled]";
/** Prefix of the system entry the backend pushes when the user's Stop drops the plan. */
export const PLAN_CANCELLED_PREFIX = "[Plan Cancelled]";
/** Prefix of the synthetic user message that re-drives an unfinished plan. */
export const PLAN_CONTINUATION_PREFIX = "[Plan Continuation]";

const isFinished = (plan: TaskPlan) =>
  plan.steps.length > 0 && plan.steps.every((step) => step.status === "completed" || step.status === "skipped");

/** The same snapshots drive the pinned panel and the cards in chat history. */
export function collectTaskPlans(messages: AgentMessage[]) {
  const history = new Map<string, { plan: TaskPlan; firstIndex: number }>();
  /** Plans the user's Stop dropped, for the history cards. */
  const cancelled = new Set<string>();
  /** Plans whose task the commander closed as failed, for the history cards. */
  const failed = new Set<string>();
  let current: PinnedTaskPlan | null = null;
  // The backend's stall marker applies to the plan on screen until the plan is
  // updated again or the user speaks (which resets the stall server-side).
  let stalled = false;
  // The user's reply also clears `waitingOn` server-side before any new
  // setPlan snapshot arrives; mirror that so the card stops asking.
  let answered = false;
  for (const [index, message] of messages.entries()) {
    if (message.type === "tool_result" && message.tool === "setPlan") {
      const plan = readPlanResult(message.output);
      if (!plan?.planId) continue;
      history.set(plan.planId, { plan, firstIndex: history.get(plan.planId)?.firstIndex ?? index });
      current = { key: `plan:${plan.planId}`, plan };
      stalled = false;
      answered = false;
    } else if (message.type === "tool_result" && message.tool === "complete_task") {
      const planId = planClosedAsFailed(message.output);
      if (!planId) continue;
      failed.add(planId);
      // The plan stays on screen as failed until the user speaks, like a finished one.
      const closing = current as PinnedTaskPlan | null;
      if (closing && !closing.approval && closing.plan.planId === planId) {
        current = { ...closing, failed: true };
        stalled = false;
      }
    } else if (message.type === "tool_approval_request" && message.tool === "setPlan") {
      const plan = parseTaskPlan(message.input);
      if (plan) current = { key: `approval:${message.approvalId}`, plan, approval: message };
      stalled = false;
    } else if (message.type === "system" && message.content.startsWith(PLAN_STALLED_PREFIX)) {
      stalled = true;
    } else if (message.type === "system" && message.content.startsWith(PLAN_CANCELLED_PREFIX)) {
      // Stopped by the user: the backend dropped the plan, so the panel goes too.
      if (current && !current.approval && current.plan.planId) cancelled.add(current.plan.planId);
      current = null;
      stalled = false;
    } else if (message.type === "user" && message.origin !== "commander") {
      stalled = false;
      answered = true;
      // The backend retires a finished plan once the user speaks again.
      if (current && !current.approval && (isFinished(current.plan) || current.failed)) current = null;
    }
  }
  if (current && stalled && !current.approval) current = { ...current, stalled: true };
  if (current && answered && !current.approval && current.plan.waitingOn) {
    const { waitingOn: _answered, ...plan } = current.plan;
    void _answered;
    current = { ...current, plan };
  }
  return { current, history, cancelled, failed };
}

export function TaskPlanPanel({ task, sessionId }: { task: PinnedTaskPlan; sessionId: string }) {
  const { plan, approval } = task;
  const bodyId = useId();
  const done = plan.steps.filter((step) => step.status === "completed" || step.status === "skipped").length;
  const closedFailed = !approval && Boolean(task.failed);
  const completed = !approval && !closedFailed && plan.steps.length > 0 && done === plan.steps.length;
  // Ended either way: collapsed by default, nothing left to wait for.
  const ended = completed || closedFailed;
  // A preference applies to the current phase. Completion defaults to collapsed,
  // but the user can still reopen the result. Progress updates keep the choice.
  const [choice, setChoice] = useState<{ ended: boolean; expanded: boolean } | null>(null);
  const expanded = choice?.ended === ended ? choice.expanded : !ended;
  const running = plan.steps.find((step) => step.status === "in_progress");
  const failed = plan.steps.find((step) => step.status === "failed");
  const next = plan.steps.find((step) => step.status === "pending");
  const waiting = approval && !approval.resolved;
  const stalled = Boolean(task.stalled) && !ended;
  const summary = waiting ? "Needs confirmation"
    : approval?.resolved === "denied" ? "Plan declined"
    : approval?.resolved === "approved" ? "Confirmed"
    : completed ? "Completed"
    : closedFailed ? (failed ? `Task failed · ${failed.title}` : "Task failed")
    : stalled ? "Stalled · send a message to continue"
    : plan.waitingOn ? `Waiting for you: ${plan.waitingOn}`
    : running ? running.title
    : failed ? `Failed · ${failed.title}`
    : next ? `Next: ${next.title}` : "Task plan";
  const StatusIcon = closedFailed ? XCircle : waiting || approval?.resolved === "denied" || failed || stalled || plan.waitingOn ? TriangleAlert : approval ? Circle : completed ? CheckCircle2 : running ? Loader2 : Circle;

  return (
    <section aria-label="Current task plan" className="mb-2 overflow-hidden rounded-lg border bg-muted/20">
      <button
        type="button"
        className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-muted/50"
        aria-label={expanded ? "Collapse task plan" : "Expand task plan"}
        aria-expanded={expanded}
        aria-controls={bodyId}
        onClick={() => setChoice({ ended, expanded: !expanded })}
      >
        {expanded ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
        <StatusIcon className={`h-3 w-3 shrink-0 ${StatusIcon === Loader2 ? "animate-spin" : ""} ${closedFailed ? "text-destructive" : waiting || stalled || plan.waitingOn ? "text-amber-500" : completed ? "text-emerald-600" : failed ? "text-destructive" : ""}`} />
        <span className="min-w-0 flex-1 truncate text-xs font-medium" title={plan.goal}>{plan.goal}</span>
        <span className="max-w-[45%] truncate text-xs text-muted-foreground" aria-live="polite" title={summary}>{summary}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{done}/{plan.steps.length}</span>
      </button>
      {expanded && (
        <div id={bodyId} className="max-h-[min(16rem,35dvh)] overflow-y-auto overscroll-contain border-t p-2">
          {approval ? (
            <ToolApprovalCard
              key={approval.approvalId}
              sessionId={sessionId}
              approvalId={approval.approvalId}
              tool="setPlan"
              input={approval.input}
              resolved={approval.resolved}
              embedded
            />
          ) : <TaskPlanCard plan={plan} closed={closedFailed ? "failed" : undefined} />}
        </div>
      )}
    </section>
  );
}
