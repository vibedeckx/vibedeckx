"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import dynamic from "next/dynamic";
import { Check, Copy, Download, ExternalLink, Loader2, RefreshCw, RotateCcw, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  AgentInstallStartError,
  cancelAgentInstallFlow,
  getAgentInstallStatus,
  getFreshToken,
  setAgentNpxChoice,
  getWebSocketUrl,
  startAgentInstallFlow,
  type AgentAuthStatus,
  type AgentInstallFlowEvent,
  type AgentInstallStatus,
  type AgentType,
} from "@/lib/api";
import { getAgentMetadata } from "@/lib/agent-metadata";
import { remoteServerIdOf } from "@/lib/remote-session-id";
import { useOptionalAgentConversation } from "./agent-conversation";
import { AgentLoginCard, createFeed, triggeringUserMessage } from "./agent-login-card";

const AgentLoginTerminal = dynamic(() => import("./agent-login-terminal"), { ssr: false });

export interface AgentInstallHint {
  agentType: AgentType;
}

type CheckState =
  | { kind: "loading" }
  /** `rechecked`: the user asked again and the CLI is still not there. */
  | { kind: "ready"; status: AgentInstallStatus; rechecked: boolean }
  | { kind: "error"; message: string };

type InstallResult = "succeeded" | "failed" | "cancelled" | "timeout";

/** An install run from this card. */
type RunPhase =
  | { kind: "idle"; error?: string }
  | { kind: "starting" }
  | { kind: "running"; flowId: string; connection: "connecting" | "open" | "lost" }
  | { kind: "done"; result: InstallResult; message?: string };

/** "curl and bash" / "curl" — the commands a machine lacks for an installer. */
export function listMissing(missing: readonly string[]): string {
  if (missing.length <= 1) return missing[0] ?? "";
  return `${missing.slice(0, -1).join(", ")} and ${missing[missing.length - 1]}`;
}

/** Signed out (or expired) for sure: the sign-in card comes next. Unknown is not sure. */
export function needsSignIn(auth: AgentAuthStatus | undefined): boolean {
  return auth?.state === "missing" || auth?.state === "expired";
}

/**
 * Rendered in place of the error row for a not-installed error (error entry
 * with `install`): the agent CLI is not on the session's machine, or is there
 * and does not run. Shows the agent's official install command for that
 * machine and, when the machine's worker can, runs it right here (Install →
 * terminal output → result). Success is the machine's word that the CLI is
 * found and reports a version — never the installer's exit code. Once
 * installed, the sign-in card follows inline when the agent is not signed
 * in; otherwise the card offers to resend the message whose turn failed —
 * never on its own. The entry's `message` is for UIs without this card.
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
  /** "Run with npx instead": saving the choice on the machine, then resending. */
  const [npxPick, setNpxPick] = useState<{ kind: "idle"; error?: string } | { kind: "saving" }>({ kind: "idle" });
  const [run, setRun] = useState<RunPhase>({ kind: "idle" });
  /** The last run started from this card was an update of an out-of-date CLI. */
  const [updating, setUpdating] = useState(false);
  const updatingRef = useRef(false);
  // Bumped when a (re)connection starts replaying: remounts the terminal so
  // the replay is not written on top of what it already shows.
  const [terminalKey, setTerminalKey] = useState(0);
  const feed = useMemo(() => createFeed(), []);
  const wsRef = useRef<WebSocket | null>(null);
  const sizeRef = useRef<{ cols: number; rows: number } | null>(null);

  // `quiet`: keep what is shown while asking, and keep it if asking fails.
  const load = useCallback(async (rechecked: boolean, quiet = false) => {
    if (!serverId) return;
    if (!quiet) setCheck({ kind: "loading" });
    try {
      setCheck({ kind: "ready", status: await getAgentInstallStatus(serverId, install.agentType), rechecked });
    } catch (err) {
      if (!quiet) setCheck({ kind: "error", message: err instanceof Error ? err.message : "Could not check the machine." });
    }
  }, [serverId, install.agentType]);

  useEffect(() => { void load(false); }, [load]);
  useEffect(() => () => { wsRef.current?.close(); }, []);

  const connect = useCallback(async (flowId: string) => {
    wsRef.current?.close();
    setRun({ kind: "running", flowId, connection: "connecting" });
    const token = await getFreshToken().catch(() => null);
    const ws = new WebSocket(getWebSocketUrl(`/api/agent-install/flows/${encodeURIComponent(flowId)}/stream`, token));
    wsRef.current = ws;
    let finished = false;
    let first = true;
    ws.onmessage = (msg) => {
      let event: AgentInstallFlowEvent;
      try { event = JSON.parse(String(msg.data)); } catch { return; }
      if (first) {
        // A (re)connection replays everything from the start of the install.
        first = false;
        feed.reset();
        setTerminalKey((k) => k + 1);
        setRun({ kind: "running", flowId, connection: "open" });
        if (sizeRef.current) ws.send(JSON.stringify({ type: "resize", ...sizeRef.current }));
      }
      if (event.type === "output") feed.push(event.data);
      else if (event.type === "done") {
        finished = true;
        setRun({ kind: "done", result: event.result, message: event.message });
        if (event.result !== "succeeded") {
          // Not proof the CLI is missing: a result that expired while the
          // connection was down reads as failed too. Ask the machine before
          // offering to run the installer again.
          void load(false);
          return;
        }
        // The machine's own reading after the installer exited.
        setCheck((c) => {
          const base = c.kind === "ready" ? c.status : { installed: false, methods: [], docsUrl: "" };
          const status: AgentInstallStatus = { ...base, installed: true, binary: event.binary, auth: event.auth, outdated: undefined };
          return { kind: "ready", status, rechecked: false };
        });
        // After an update: "out of date" is the hub's call (from its own
        // minimum; an older worker reports success without one), so ask once
        // more rather than assume the update cleared it.
        if (updatingRef.current) void load(false, true);
      }
    };
    ws.onclose = () => {
      if (wsRef.current === ws) wsRef.current = null;
      if (!finished) setRun((p) => (p.kind === "running" && p.flowId === flowId ? { ...p, connection: "lost" } : p));
    };
  }, [feed, load]);

  const status = check.kind === "ready" ? check.status : null;
  // The first method the machine can run, else the first one (shown with what is missing).
  const method = status ? (status.methods.find((m) => m.available) ?? status.methods[0] ?? null) : null;
  const canRun = status?.canRun === true && method?.available === true;

  const start = useCallback(async () => {
    if (!serverId || !method) return;
    setRun({ kind: "starting" });
    updatingRef.current = status?.outdated !== undefined;
    setUpdating(updatingRef.current);
    feed.reset();
    try {
      const { flowId } = await startAgentInstallFlow(serverId, install.agentType, method.id);
      await connect(flowId);
    } catch (err) {
      // Already installing on that machine (another session's card, this one
      // reloaded): re-attach — the replay shows everything printed so far.
      if (err instanceof AgentInstallStartError && err.code === "install_in_progress" && err.flowId) {
        await connect(err.flowId);
        return;
      }
      setRun({ kind: "idle", error: err instanceof Error ? err.message : "Could not start the install." });
      // The machine may have changed (a tool removed, installed elsewhere).
      if (err instanceof AgentInstallStartError && err.code === "method_unavailable") void load(false);
    }
  }, [serverId, method, status?.outdated, install.agentType, connect, feed, load]);

  const cancel = useCallback(async () => {
    if (run.kind !== "running") return;
    // A refused cancel leaves the install running; its own `done` still comes.
    await cancelAgentInstallFlow(run.flowId).catch((err) => console.warn("Install cancel failed:", err));
  }, [run]);

  const send = useCallback((payload: object) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
  }, []);
  const onInput = useCallback((data: string) => send({ type: "input", data }), [send]);
  const onResize = useCallback((cols: number, rows: number) => {
    sizeRef.current = { cols, rows };
    send({ type: "resize", cols, rows });
  }, [send]);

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

  const chooseNpx = useCallback(async () => {
    if (!serverId) return;
    setNpxPick({ kind: "saving" });
    try {
      await setAgentNpxChoice(serverId, install.agentType, true);
    } catch (err) {
      setNpxPick({ kind: "idle", error: err instanceof Error ? err.message : "Could not save the choice on the machine." });
      return;
    }
    setNpxPick({ kind: "idle" });
    setCheck((c) => (c.kind === "ready" && c.status.npx ? { ...c, status: { ...c.status, npx: { ...c.status.npx, chosen: true } } } : c));
    if (retryContent !== null) await resend();
  }, [serverId, install.agentType, retryContent, resend]);

  if (!serverId) return <>{fallback}</>;

  const installed = status?.installed === true;
  /** Installed, but too old: offered an update, which is the same installer run again. */
  const outdated = installed ? status?.outdated ?? null : null;
  /** Installed and new enough: nothing left to do here. */
  const current = installed && !outdated;
  const where = `"${machineName}"`;
  const version = status?.binary?.version;
  // Found but it did not report a version: a broken install, not an install.
  const broken = status && !installed && status.binary ? status.binary.path : null;
  const running = run.kind === "starting" || run.kind === "running";
  const failed = run.kind === "done" && run.result !== "succeeded" && !current;
  const justInstalled = run.kind === "done" && run.result === "succeeded";
  const signInNext = current && needsSignIn(status?.auth);
  // Native is the default; npx is the user's alternative while it is not installed.
  const offerNpx = !installed && !broken && !running && status?.npx?.available === true && !status.npx.chosen && retry === "idle";
  // A failed install shows what the installer printed (its tail is the reason).
  const showTerminal = run.kind === "running" || (failed && run.result === "failed" && feed.snapshot().length > 0);

  const copy = async () => {
    if (!method || !navigator?.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(method.display);
      setCopied(true);
    } catch { /* permission denied: the command is selectable */ }
  };

  const outdatedAtStart = updating && run.kind !== "idle";
  const named = `${agentName}${version ? ` ${version}` : ""}`;
  const title = current
    ? (justInstalled ? `${outdatedAtStart ? "Updated" : "Installed"} ${named} on ${where}` : `${named} is installed on ${where}`)
    : running ? `${outdatedAtStart ? "Updating" : "Installing"} ${agentName} on ${where}`
    : failed ? (outdatedAtStart ? "Update didn't complete" : "Install didn't complete")
    : outdated ? `${named} on ${where} is out of date`
    : broken ? `${agentName} on ${where} didn't run`
    : `${agentName} isn't installed on ${where}`;
  const subtitle = current
    ? (signInNext ? `Sign in to ${agentName} on ${where} next.` : "Resend your message to continue.")
    : running ? (run.kind === "starting" ? "Starting the installer…" : "This usually takes a minute. The output shows below.")
    : failed ? (run.kind === "done" ? run.message : undefined) ?? "The installer ended without installing it."
    : check.kind === "loading" ? `Checking ${where}…`
    : check.kind === "error" ? check.message
    : outdated ? (canRun
      ? `Vibedeckx needs ${outdated.minVersion} or newer. Update it from here, or run the command in a terminal there.`
      : `Vibedeckx needs ${outdated.minVersion} or newer. Run this in a terminal on ${where} as the user running the worker, then check again.`)
    : broken ? `Found ${broken}, but it didn't report a version. Reinstall it on ${where}, then check again.`
    : canRun ? `Install it on ${where} from here, or run the command in a terminal there.`
    : method ? `Run this in a terminal on ${where} as the user running the worker, then check again.`
    : `Follow the install guide on ${where}, as the user running the worker, then check again.`;

  const resendButton = (primary: boolean) => retryContent !== null && (
    <Button size="sm" variant={primary ? "default" : "outline"} className="h-7" onClick={resend} disabled={retry !== "idle" || npxPick.kind === "saving"}>
      {retry === "sending" ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="mr-1.5 h-3.5 w-3.5" />}
      {retry === "sent" ? "Sent" : "Resend"}
    </Button>
  );

  const installCard = (
    <div className="overflow-hidden rounded-xl border border-border bg-card shadow-xs" data-testid="agent-install-card">
      <div className="flex items-start gap-2.5 border-b border-border/60 bg-muted/40 px-3 py-2.5">
        <span
          className={cn(
            "grid h-[26px] w-[26px] shrink-0 place-items-center rounded-[7px] border",
            current
              ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
              : "border-amber-500/25 bg-amber-500/10 text-amber-600 dark:text-amber-400",
          )}
        >
          {current ? <Check className="h-3.5 w-3.5" strokeWidth={2.2} />
            : running ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
            : failed ? <TriangleAlert className="h-3.5 w-3.5" />
            : <Download className="h-3.5 w-3.5" />}
        </span>
        <div className="min-w-0">
          <div className="text-[13px] font-semibold tracking-tight text-foreground break-words">{title}</div>
          <div className="text-[11.5px] text-muted-foreground break-words">{subtitle}</div>
        </div>
      </div>

      <div className="space-y-2 px-3 py-2.5 text-[12px]">
        {!current && method && (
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

        {!current && !running && method && !method.available && (
          <p className="text-amber-600 dark:text-amber-400 break-words">
            This needs {listMissing(method.missing)}, which {method.missing.length > 1 ? "aren't" : "isn't"} on {where}.
          </p>
        )}

        {check.kind === "ready" && !installed && !broken && !running && !failed && check.rechecked && (
          <p className="text-muted-foreground break-words">
            Still not found on {where}. The worker looks on its PATH and in the installer&apos;s own directory.
          </p>
        )}

        {showTerminal && (
          <AgentLoginTerminal key={terminalKey} feed={feed} onInput={onInput} onResize={onResize} readOnly={run.kind !== "running"} />
        )}

        <div className="flex flex-wrap items-center gap-2">
          {current ? (!signInNext && resendButton(true)) : running ? (
            run.kind === "running" && run.connection === "lost" ? (
              <>
                <span className="text-amber-600 dark:text-amber-400">Connection to the machine was lost.</span>
                <Button size="sm" variant="outline" className="h-7" onClick={() => connect(run.flowId)}>Reconnect</Button>
              </>
            ) : (
              <Button size="sm" variant="outline" className="h-7" onClick={cancel} disabled={run.kind !== "running"}>Cancel</Button>
            )
          ) : (
            <>
              {canRun && (
                <Button size="sm" className="h-7" onClick={start} disabled={check.kind === "loading" || npxPick.kind === "saving"}>
                  <Download className="mr-1.5 h-3.5 w-3.5" />
                  {failed ? "Try again" : outdated ? "Update" : "Install"}
                </Button>
              )}
              <Button
                size="sm"
                variant={canRun ? "outline" : "default"}
                className="h-7"
                onClick={() => { setRun({ kind: "idle" }); void load(true); }}
                disabled={check.kind === "loading"}
              >
                {check.kind === "loading"
                  ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  : <RefreshCw className="mr-1.5 h-3.5 w-3.5" />}
                Check again
              </Button>
              {resendButton(false)}
            </>
          )}
          {status?.docsUrl && !current && (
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

        {run.kind === "idle" && run.error && <p className="text-destructive break-words">{run.error}</p>}

        {offerNpx && (
          <p className="text-muted-foreground break-words" data-testid="agent-install-npx">
            Or run {agentName} through npx without installing it; it is downloaded on first use.{" "}
            <button
              type="button"
              className="font-medium text-foreground underline underline-offset-2 hover:no-underline disabled:opacity-50"
              onClick={chooseNpx}
              disabled={npxPick.kind === "saving"}
            >
              {npxPick.kind === "saving" ? "Saving…" : retryContent !== null ? "Use npx and resend" : "Use npx"}
            </button>
          </p>
        )}
        {npxPick.kind === "idle" && npxPick.error && <p className="text-destructive break-words">{npxPick.error}</p>}

        {current && !signInNext && status?.auth === undefined && (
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
    </div>
  );

  return frame(
    signInNext ? (
      <div className="space-y-2">
        {installCard}
        {/* Same message, same machine: its Resend is the one that continues the turn. */}
        <AgentLoginCard
          auth={{ agentType: install.agentType }}
          messageIndex={messageIndex}
          fallback={null}
          // Gone again (uninstalled meanwhile): this card asks the machine and shows it.
          onCliMissing={() => { setRun({ kind: "idle" }); void load(false); }}
        />
      </div>
    ) : installCard,
  );
}
