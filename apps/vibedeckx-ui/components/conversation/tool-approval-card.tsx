"use client";

import { useState } from "react";
import { TaskPlanCard, parseTaskPlan } from "./task-plan-card";
import { ExecutorProposalCard, parseExecutorProposal } from "./executor-proposal-card";
import { api } from "@/lib/api";
import { useOptionalProjectRemotesContext } from "@/hooks/project-remotes-context";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { CheckCircle2, XCircle, Loader2, Bot } from "lucide-react";

interface ToolApprovalCardProps {
  sessionId: string;
  approvalId: string;
  tool: string;
  input: unknown;
  resolved?: "approved" | "denied";
  embedded?: boolean;
}

function extractMessage(input: unknown): string {
  if (input !== null && typeof input === "object") {
    const obj = input as { message?: string; prompt?: string };
    if (typeof obj.message === "string") return obj.message;
    if (typeof obj.prompt === "string") return obj.prompt;
  }
  return JSON.stringify(input);
}

/** The session a sendToAgentSession call names, when it is not this workspace's own. */
function sessionTarget(input: unknown): { title: string | null; branch: string | null } | null {
  const target = input !== null && typeof input === "object" ? (input as { target?: unknown }).target : undefined;
  if (target === null || typeof target !== "object") return null;
  const { title, branch } = target as { title?: unknown; branch?: unknown };
  return { title: typeof title === "string" ? title : null, branch: typeof branch === "string" ? branch : null };
}

/** The machine an openTerminal call names, by its name when known; omitted means the primary. */
function machineLabel(input: unknown, remotes: { remote_server_id: string; server_name: string }[] | undefined): string {
  const remoteId = input !== null && typeof input === "object" ? (input as { remoteId?: unknown }).remoteId : undefined;
  if (typeof remoteId !== "string" || remoteId === "") {
    return remotes?.[0]?.server_name ?? "the primary machine";
  }
  return remotes?.find((remote) => remote.remote_server_id === remoteId)?.server_name ?? remoteId;
}

export function ToolApprovalCard({
  sessionId,
  approvalId,
  tool,
  input,
  resolved,
  embedded = false,
}: ToolApprovalCardProps) {
  const [pending, setPending] = useState<null | "approve" | "deny">(null);

  const plan = tool === "setPlan" ? parseTaskPlan(input) : null;
  const [error, setError] = useState<string | null>(null);

  const remotes = useOptionalProjectRemotesContext()?.remotes;
  const terminalMachine = tool === "openTerminal" ? machineLabel(input, remotes) : null;

  const executorProposal = tool === "createExecutor" ? parseExecutorProposal(input) : null;
  if (executorProposal) {
    return (
      <ExecutorProposalCard
        sessionId={sessionId}
        approvalId={approvalId}
        proposal={executorProposal}
        resolved={resolved}
        embedded={embedded}
      />
    );
  }

  const otherSession = tool === "sendToAgentSession" ? sessionTarget(input) : null;

  const label =
    tool === "setPlan" ? "Review task plan"
      : tool === "spawnAgentSession" ? "Start a new coding agent"
      : tool === "openTerminal" ? `Open a terminal on ${terminalMachine}`
      : otherSession ? "Send to a session in another workspace"
      : "Send to the coding agent";

  const message = tool === "openTerminal"
    ? `Commander wants to open a shell in this workspace on ${terminalMachine}, to run commands in it.`
    : extractMessage(input);

  const decide = async (approved: boolean) => {
    if (pending || resolved) return;
    const action = approved ? "approve" : "deny";
    setPending(action);
    setError(null);
    try {
      await api.chatToolApproval(sessionId, approvalId, approved);
    } catch {
      setError("Could not submit your decision. Please try again.");
    } finally {
      setPending(null);
    }
  };

  return (
    <div className={embedded ? "@container/approval min-w-0" : "@container/approval min-w-0 mx-4 my-1"}>
      <div className={embedded ? "space-y-2" : "rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 space-y-2"}>
        <div className="flex items-center gap-2">
          <Bot className="h-3.5 w-3.5 text-amber-500 shrink-0" />
          <span className="text-xs font-medium text-amber-600 dark:text-amber-400">
            Approval needed · {label}
          </span>
        </div>

        {otherSession && (
          <p className="text-xs text-muted-foreground break-words">
            To <span className="font-medium text-foreground">{otherSession.title ?? "an untitled session"}</span>
            {" on "}
            <span className="font-medium text-foreground">{otherSession.branch ?? "the main workspace"}</span>
          </p>
        )}

        {plan ? <TaskPlanCard plan={plan} draft /> : <pre
          className="bg-muted/50 p-2 rounded overflow-x-auto max-w-full whitespace-pre-wrap break-all text-foreground/80"
          style={{ fontSize: "var(--conv-font-size, 12px)" }}
        >
          {message}
        </pre>}
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}

        {resolved ? (
          <Badge
            variant="default"
            className={
              resolved === "approved"
                ? "bg-green-600 hover:bg-green-700 text-white"
                : "bg-red-600 hover:bg-red-700 text-white"
            }
          >
            {resolved === "approved" ? (
              <CheckCircle2 className="h-3 w-3 mr-1" />
            ) : (
              <XCircle className="h-3 w-3 mr-1" />
            )}
            {plan ? (resolved === "approved" ? "Plan confirmed" : "Plan declined — describe changes in chat") : (tool === "openTerminal"
              ? (resolved === "approved" ? "Approved" : "Denied — not opened.")
              : (resolved === "approved" ? "Approved — sent." : "Denied — not sent."))}
          </Badge>
        ) : (
          <div className={plan ? "grid grid-cols-1 gap-2 @min-[24rem]/approval:grid-cols-2" : "flex flex-wrap gap-2"}>
            <Button
              onClick={() => decide(true)}
              disabled={pending !== null}
              className="h-auto min-h-8 min-w-0 whitespace-normal py-1.5 border-transparent bg-green-600 hover:bg-green-700 text-white"
              size="sm"
            >
              {pending === "approve" ? (
                <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />
              ) : (
                <CheckCircle2 className="h-3.5 w-3.5 mr-1" />
              )}
              {plan ? "Confirm and execute" : "Approve"}
            </Button>
            <Button
              onClick={() => decide(false)}
              disabled={pending !== null}
              variant="outline"
              className="h-auto min-h-8 min-w-0 whitespace-normal py-1.5"
              size="sm"
            >
              {pending === "deny" ? (
                <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />
              ) : (
                <XCircle className="h-3.5 w-3.5 mr-1" />
              )}
              {plan ? "Decline and revise" : "Deny"}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
