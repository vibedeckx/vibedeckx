"use client";

import { Bot, CheckCircle2, Circle, CircleSlash, Loader2, XCircle, MinusCircle } from "lucide-react";

export interface TaskPlan {
  planId?: string;
  goal: string;
  /** What the commander needs from the user before the next step; cleared when they reply. */
  waitingOn?: string;
  completionCriteria: string[];
  /** `dispatch`: the step hands work to a coding agent; confirming the plan lets it go out without asking again. */
  steps: { id: string; title: string; status: "pending" | "in_progress" | "completed" | "failed" | "skipped"; result?: string; dispatch?: boolean }[];
}

export function parseTaskPlan(value: unknown): TaskPlan | null {
  if (!value || typeof value !== "object") return null;
  const plan = value as TaskPlan;
  if (typeof plan.goal !== "string" || !Array.isArray(plan.completionCriteria) ||
      !plan.completionCriteria.every((criterion) => typeof criterion === "string") ||
      !Array.isArray(plan.steps) || !plan.steps.every((step) => step &&
        typeof step.id === "string" && typeof step.title === "string" &&
        ["pending", "in_progress", "completed", "failed", "skipped"].includes(step.status) &&
        (step.result === undefined || typeof step.result === "string") &&
        (step.dispatch === undefined || typeof step.dispatch === "boolean")) ||
      (plan.planId !== undefined && typeof plan.planId !== "string") ||
      (plan.waitingOn !== undefined && typeof plan.waitingOn !== "string")) return null;
  return plan;
}

export function readPlanResult(output: string): TaskPlan | null {
  try {
    const result = JSON.parse(output);
    return result.success ? parseTaskPlan(result.plan) : null;
  } catch { return null; }
}

const icons = { pending: Circle, in_progress: Loader2, completed: CheckCircle2, failed: XCircle, skipped: MinusCircle };
const labels = { pending: "Pending", in_progress: "In progress", completed: "Completed", failed: "Failed", skipped: "Skipped" };

/** How a plan ended other than by finishing its steps. */
export type PlanClosed = "cancelled" | "failed";

/**
 * `closed`: the user's Stop dropped this plan ("cancelled"), or the commander
 * closed its task as failed ("failed"). Its last snapshot may still say a step
 * is in progress; shown as is, the card would look like it is still running,
 * so steps it never finished are shown as not done instead.
 */
export function TaskPlanCard({ plan, draft = false, closed }: { plan: TaskPlan; draft?: boolean; closed?: PlanClosed }) {
  const done = plan.steps.filter((step) => step.status === "completed" || step.status === "skipped").length;
  const progress = `${done}/${plan.steps.length}`;
  return (
    <div className="rounded-lg border bg-muted/20 p-3 space-y-3 text-sm">
      <div className="flex items-start justify-between gap-3">
        <span className="font-medium break-words">{plan.goal}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{draft ? "Plan draft" : closed === "cancelled" ? `Cancelled · ${progress}` : closed === "failed" ? <span className="text-destructive">Failed · {progress}</span> : progress}</span>
      </div>
      {plan.waitingOn && !draft && !closed && (
        <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-xs text-amber-700 dark:text-amber-300 break-words">
          Waiting for you: {plan.waitingOn}
        </div>
      )}
      <div className="text-xs text-muted-foreground space-y-1">
        <div className="font-medium">Completion criteria</div>
        {plan.completionCriteria.map((criterion, index) => <div key={index} className="break-words">• {criterion}</div>)}
      </div>
      <ol className="space-y-2">
        {plan.steps.map((step) => {
          const notDone = Boolean(closed) && (step.status === "pending" || step.status === "in_progress");
          if (notDone) {
            return (
              <li key={step.id} className="flex gap-2">
                <CircleSlash aria-label="Not done" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0">
                  <div className="break-words text-muted-foreground">{step.title}</div>
                  {step.result && <div className="text-xs text-muted-foreground whitespace-pre-wrap break-words">{step.result}</div>}
                </div>
              </li>
            );
          }
          const Icon = icons[step.status];
          return (
            <li key={step.id} className="flex gap-2">
              <Icon aria-label={labels[step.status]} className={`mt-0.5 h-4 w-4 shrink-0 ${step.status === "in_progress" ? "animate-spin text-primary" : step.status === "completed" ? "text-emerald-600" : step.status === "failed" ? "text-destructive" : "text-muted-foreground"}`} />
              <div className="min-w-0">
                <div className="break-words">
                  {step.title}
                  {step.dispatch && (
                    <span className="ml-1.5 inline-flex items-center gap-0.5 whitespace-nowrap rounded border px-1 align-middle text-[10px] text-muted-foreground" title="Hands work to a coding agent. Confirming the plan lets this go out without asking again.">
                      <Bot className="h-3 w-3" aria-hidden />Coding agent
                    </span>
                  )}
                </div>
                {step.result && <div className="text-xs text-muted-foreground whitespace-pre-wrap break-words">{step.result}</div>}
              </div>
            </li>
          );
        })}
      </ol>
      {draft && plan.steps.some((step) => step.dispatch) && (
        <p className="text-xs text-muted-foreground">Confirming also lets each step marked Coding agent start or message a coding agent without asking again, up to 3 times per step.</p>
      )}
      {draft && <p className="text-xs text-muted-foreground">To change this plan, decline it and describe the changes in chat.</p>}
    </div>
  );
}
