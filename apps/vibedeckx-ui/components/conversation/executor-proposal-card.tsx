"use client";

import { useState } from "react";
import { api, type ExecutorLifecycle, type ExecutorType } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { CheckCircle2, XCircle, Loader2, Bot, Terminal, MessageSquare } from "lucide-react";

/** The executor Commander proposes, as the hub resolved it (preset filled in). */
export interface ExecutorProposal {
  name: string;
  command: string;
  executorType: ExecutorType;
  lifecycle: ExecutorLifecycle;
  cwd: string | null;
}

export function parseExecutorProposal(input: unknown): ExecutorProposal | null {
  if (input === null || typeof input !== "object") return null;
  const value = input as Record<string, unknown>;
  if (typeof value.name !== "string" || typeof value.command !== "string") return null;
  return {
    name: value.name,
    command: value.command,
    executorType: value.executorType === "prompt" ? "prompt" : "command",
    lifecycle: value.lifecycle === "service" ? "service" : "oneshot",
    cwd: typeof value.cwd === "string" && value.cwd ? value.cwd : null,
  };
}

interface ExecutorProposalCardProps {
  sessionId: string;
  approvalId: string;
  proposal: ExecutorProposal;
  resolved?: "approved" | "denied";
  embedded?: boolean;
}

/**
 * Commander's createExecutor call, waiting for the user. Nothing is stored
 * until they confirm, and what they confirm is what the fields say — the
 * proposal is a filled-in form, not a yes/no question.
 */
export function ExecutorProposalCard({ sessionId, approvalId, proposal, resolved, embedded = false }: ExecutorProposalCardProps) {
  const [name, setName] = useState(proposal.name);
  const [command, setCommand] = useState(proposal.command);
  const [cwd, setCwd] = useState(proposal.cwd ?? "");
  const [service, setService] = useState(proposal.lifecycle === "service");
  const [pending, setPending] = useState<null | "approve" | "deny">(null);
  const [error, setError] = useState<string | null>(null);

  const prompt = proposal.executorType === "prompt";
  const valid = name.trim() !== "" && command.trim() !== "";

  const decide = async (approved: boolean) => {
    if (pending || resolved) return;
    if (approved && !valid) return;
    setPending(approved ? "approve" : "deny");
    setError(null);
    try {
      await api.chatToolApproval(
        sessionId,
        approvalId,
        approved,
        approved
          ? { name: name.trim(), command: command.trim(), cwd: cwd.trim() || null, lifecycle: !prompt && service ? "service" : "oneshot" }
          : undefined,
      );
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "Could not submit your decision. Please try again.");
    } finally {
      setPending(null);
    }
  };

  const TypeIcon = prompt ? MessageSquare : Terminal;
  const labelClass = "text-[11px] font-medium text-muted-foreground";

  return (
    <div className={embedded ? "@container/approval min-w-0" : "@container/approval min-w-0 mx-4 my-1"}>
      <div className={embedded ? "space-y-2" : "rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 space-y-2"}>
        <div className="flex items-center gap-2">
          <Bot className="h-3.5 w-3.5 text-amber-500 shrink-0" />
          <span className="text-xs font-medium text-amber-600 dark:text-amber-400">
            {resolved ? "Executor proposal" : "Approval needed · Create an executor"}
          </span>
          <span className="ml-auto inline-flex items-center gap-1 text-[11px] text-muted-foreground">
            <TypeIcon className="h-3 w-3" />
            {prompt ? "Agent prompt" : "Command"}
          </span>
        </div>

        {resolved ? (
          // The entry carries what was confirmed, edits included.
          <div className="space-y-1">
            <div className="text-sm font-medium break-words">{proposal.name}</div>
            <pre
              className="bg-muted/50 p-2 rounded overflow-x-auto max-w-full max-h-40 whitespace-pre-wrap break-all text-foreground/80"
              style={{ fontSize: "var(--conv-font-size, 12px)" }}
            >
              {proposal.command}
            </pre>
            {(proposal.cwd || proposal.lifecycle === "service") && (
              <p className="text-[11px] text-muted-foreground">
                {[proposal.cwd ? `in ${proposal.cwd}` : null, proposal.lifecycle === "service" ? "keeps running" : null].filter(Boolean).join(" · ")}
              </p>
            )}
          </div>
        ) : (
          <div className="space-y-2">
            <label className="block space-y-1">
              <span className={labelClass}>Name</span>
              <Input value={name} onChange={(e) => setName(e.target.value)} disabled={pending !== null} className="h-8 text-sm" />
            </label>
            <label className="block space-y-1">
              <span className={labelClass}>{prompt ? "Prompt" : "Command"}</span>
              <Textarea
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                disabled={pending !== null}
                rows={prompt ? 5 : 2}
                spellCheck={false}
                className="min-h-0 max-h-60 font-mono text-xs"
              />
            </label>
            <label className="block space-y-1">
              <span className={labelClass}>Working directory</span>
              <Input
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
                disabled={pending !== null}
                placeholder="Workspace root"
                className="h-8 text-sm"
              />
            </label>
            {!prompt && (
              <label className="flex items-center gap-2 text-xs text-foreground/80">
                <Checkbox checked={service} onCheckedChange={(checked) => setService(checked === true)} disabled={pending !== null} />
                Keeps running until stopped (dev server, watcher)
              </label>
            )}
            <p className="text-[11px] text-muted-foreground">
              Saved to this workspace&apos;s Executor panel. Creating it does not run it.
            </p>
          </div>
        )}

        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}

        {resolved ? (
          <Badge
            variant="default"
            className={resolved === "approved" ? "bg-green-600 hover:bg-green-700 text-white" : "bg-red-600 hover:bg-red-700 text-white"}
          >
            {resolved === "approved" ? <CheckCircle2 className="h-3 w-3 mr-1" /> : <XCircle className="h-3 w-3 mr-1" />}
            {resolved === "approved" ? "Confirmed" : "Declined — not created."}
          </Badge>
        ) : (
          <div className="flex flex-wrap gap-2">
            <Button
              onClick={() => decide(true)}
              disabled={pending !== null || !valid}
              className="h-auto min-h-8 min-w-0 whitespace-normal py-1.5 bg-green-600 hover:bg-green-700 text-white"
              size="sm"
            >
              {pending === "approve" ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5 mr-1" />}
              Create executor
            </Button>
            <Button
              onClick={() => decide(false)}
              disabled={pending !== null}
              variant="destructive"
              className="h-auto min-h-8 min-w-0 whitespace-normal py-1.5"
              size="sm"
            >
              {pending === "deny" ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <XCircle className="h-3.5 w-3.5 mr-1" />}
              Don&apos;t create
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
