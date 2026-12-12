"use client";

import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Check, Copy, Download, ExternalLink, Loader2, RefreshCw, RotateCcw } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { getAgentInstallStatus, type AgentInstallStatus, type AgentType } from "@/lib/api";
import { getAgentMetadata } from "@/lib/agent-metadata";
import { remoteServerIdOf } from "@/lib/remote-session-id";
import { useOptionalAgentConversation } from "./agent-conversation";
import { triggeringUserMessage } from "./agent-login-card";

export interface AgentInstallHint {
  agentType: AgentType;
}

type CheckState =
  | { kind: "loading" }
  /** `rechecked`: the user asked again and the CLI is still not there. */
  | { kind: "ready"; status: AgentInstallStatus; rechecked: boolean }
  | { kind: "error"; message: string };

/** "curl and bash" / "curl" — the commands a machine lacks for an installer. */
export function listMissing(missing: readonly string[]): string {
  if (missing.length <= 1) return missing[0] ?? "";
  return `${missing.slice(0, -1).join(", ")} and ${missing[missing.length - 1]}`;
}

/**
 * Rendered in place of the error row for a not-installed error (error entry
 * with `install`): the agent CLI is not on the session's machine, or is there
 * and does not run. Shows the
 * agent's official install command for that machine, checks again on demand,
 * and offers to resend the message whose turn failed — never on its own. The
 * entry's `message` is for UIs without this card.
 */
export function AgentInstallCard({ install, detail, messageIndex, fallback, frame = (card) => card }: {
  install: AgentInstallHint;
  detail?: string;
  messageIndex: number;
  /** Shown instead when there is no machine to check (not a remote session). */
  fallback: ReactNode;
  /** Wraps the card (the message row it sits in). */
  frame?: (card: ReactNode) => ReactNode;
}) {
  const conversation = useOptionalAgentConversation();
  const serverId = remoteServerIdOf(conversation?.sessionId ?? null);
  const machineName = conversation?.targetLabel || "this machine";
  const agentName = getAgentMetadata(install.agentType, conversation?.providers ?? []).displayName;

  const [check, setCheck] = useState<CheckState>({ kind: "loading" });
  const [copied, setCopied] = useState(false);
  const [retry, setRetry] = useState<"idle" | "sending" | "sent">("idle");

  const load = useCallback(async (rechecked: boolean) => {
    if (!serverId) return;
    setCheck({ kind: "loading" });
    try {
      setCheck({ kind: "ready", status: await getAgentInstallStatus(serverId, install.agentType), rechecked });
    } catch (err) {
      setCheck({ kind: "error", message: err instanceof Error ? err.message : "Could not check the machine." });
    }
  }, [serverId, install.agentType]);

  useEffect(() => { void load(false); }, [load]);

  const retryContent = conversation ? triggeringUserMessage(conversation.messages, messageIndex) : null;
  const resend = useCallback(async () => {
    if (!conversation || retryContent === null) return;
    setRetry("sending");
    // The session hook reports a failed send by returning false (it toasts the
    // error itself); only a delivered message disables the button.
    let ok = false;
    try { ok = (await conversation.sendMessage(retryContent)) !== false; } catch { ok = false; }
    setRetry(ok ? "sent" : "idle");
  }, [conversation, retryContent]);

  if (!serverId) return <>{fallback}</>;

  const status = check.kind === "ready" ? check.status : null;
  const installed = status?.installed === true;
  // The first method the machine can run, else the first one (shown with what is missing).
  const method = status ? (status.methods.find((m) => m.available) ?? status.methods[0] ?? null) : null;
  const where = `"${machineName}"`;
  const version = status?.binary?.version;
  // Found but it did not report a version: a broken install, not an install.
  const broken = status && !installed && status.binary ? status.binary.path : null;

  const copy = async () => {
    if (!method || !navigator?.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(method.display);
      setCopied(true);
    } catch { /* permission denied: the command is selectable */ }
  };

  const title = installed
    ? `${agentName}${version ? ` ${version}` : ""} is installed on ${where}`
    : broken ? `${agentName} on ${where} didn't run`
    : `${agentName} isn't installed on ${where}`;
  const subtitle = installed
    ? "Resend your message to continue."
    : check.kind === "loading" ? `Checking ${where}…`
    : check.kind === "error" ? check.message
    : broken ? `Found ${broken}, but it didn't report a version. Reinstall it on ${where}, then check again.`
    : method ? `Run this in a terminal on ${where} as the user running the worker, then check again.`
    : `Follow the install guide on ${where}, as the user running the worker, then check again.`;

  const resendButton = (primary: boolean) => retryContent !== null && (
    <Button size="sm" variant={primary ? "default" : "outline"} className="h-7" onClick={resend} disabled={retry !== "idle"}>
      {retry === "sending" ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="mr-1.5 h-3.5 w-3.5" />}
      {retry === "sent" ? "Sent" : "Resend"}
    </Button>
  );

  return frame(
    <div className="overflow-hidden rounded-xl border border-border bg-card shadow-xs" data-testid="agent-install-card">
      <div className="flex items-start gap-2.5 border-b border-border/60 bg-muted/40 px-3 py-2.5">
        <span
          className={cn(
            "grid h-[26px] w-[26px] shrink-0 place-items-center rounded-[7px] border",
            installed
              ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
              : "border-amber-500/25 bg-amber-500/10 text-amber-600 dark:text-amber-400",
          )}
        >
          {installed ? <Check className="h-3.5 w-3.5" strokeWidth={2.2} /> : <Download className="h-3.5 w-3.5" />}
        </span>
        <div className="min-w-0">
          <div className="text-[13px] font-semibold tracking-tight text-foreground break-words">{title}</div>
          <div className="text-[11.5px] text-muted-foreground break-words">{subtitle}</div>
        </div>
      </div>

      <div className="space-y-2 px-3 py-2.5 text-[12px]">
        {!installed && method && (
          <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2">
            <code className="min-w-0 flex-1 select-all break-all font-mono text-[11.5px] text-foreground" data-testid="agent-install-command">
              {method.display}
            </code>
            <Button size="sm" variant="outline" className="h-7 shrink-0" onClick={copy} aria-label="Copy command">
              {copied ? <Check className="mr-1.5 h-3.5 w-3.5" /> : <Copy className="mr-1.5 h-3.5 w-3.5" />}
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
        )}

        {!installed && method && !method.available && (
          <p className="text-amber-600 dark:text-amber-400 break-words">
            This needs {listMissing(method.missing)}, which {method.missing.length > 1 ? "aren't" : "isn't"} on {where}.
          </p>
        )}

        {check.kind === "ready" && !installed && !broken && check.rechecked && (
          <p className="text-muted-foreground break-words">
            Still not found on {where}. The worker looks on its PATH and in the installer&apos;s own directory.
          </p>
        )}

        <div className="flex flex-wrap items-center gap-2">
          {installed ? resendButton(true) : (
            <>
              <Button size="sm" className="h-7" onClick={() => load(true)} disabled={check.kind === "loading"}>
                {check.kind === "loading"
                  ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  : <RefreshCw className="mr-1.5 h-3.5 w-3.5" />}
                Check again
              </Button>
              {resendButton(false)}
            </>
          )}
          {status?.docsUrl && !installed && (
            <a
              href={status.docsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-[11.5px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            >
              Install guide<ExternalLink className="h-3 w-3" />
            </a>
          )}
        </div>

        {installed && (
          <p className="text-muted-foreground break-words">
            If {agentName} isn&apos;t signed in on {where} yet, a sign-in card follows.
          </p>
        )}

        {detail && (
          <details className="text-muted-foreground">
            <summary className="cursor-pointer select-none text-[11px]">Details</summary>
            <div className="mt-1.5 text-[11.5px] leading-relaxed">
              <p className="font-medium text-foreground">Original error</p>
              <pre className="mt-0.5 whitespace-pre-wrap break-words font-mono text-[11px]">{detail}</pre>
            </div>
          </details>
        )}
      </div>
    </div>,
  );
}
