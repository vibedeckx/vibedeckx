"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { CheckCircle2, KeyRound, Loader2, RotateCcw, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AgentAuthStartError,
  cancelAgentAuthFlow,
  getAgentAuthMethods,
  getFreshToken,
  getWebSocketUrl,
  startAgentAuthFlow,
  type AgentAuthFlowEvent,
  type AgentAuthMethod,
  type AgentType,
} from "@/lib/api";
import { getAgentMetadata } from "@/lib/agent-metadata";
import { remoteServerIdOf } from "@/lib/remote-session-id";
import type { AgentMessage, ContentPart } from "@/hooks/use-agent-session";
import type { LoginTerminalFeed } from "./agent-login-terminal";
import { useOptionalAgentConversation } from "./agent-conversation";

const AgentLoginTerminal = dynamic(() => import("./agent-login-terminal"), { ssr: false });

export interface AgentAuthHint {
  agentType: AgentType;
  suggestedMethodId?: string;
}

type Phase =
  | { kind: "idle"; error?: string }
  | { kind: "starting" }
  /** The CLI already reported a login on the machine; nothing was run. */
  | { kind: "already"; account?: string }
  | { kind: "running"; flowId: string; connection: "connecting" | "open" | "lost" }
  | { kind: "done"; result: "succeeded" | "failed" | "cancelled" | "timeout"; message?: string };

/**
 * The user message that started the turn this error ended — the one "Resend"
 * resends. Bound to the error's own position, not "the last unanswered
 * message": the user may have sent more since.
 */
export function triggeringUserMessage(messages: readonly AgentMessage[], errorIndex: number): string | ContentPart[] | null {
  for (let i = Math.min(errorIndex, messages.length) - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.type === "user") return m.content;
    if (m.type === "turn_end") return null;
  }
  return null;
}

/** A tiny pub/sub the terminal attaches to, so output that arrives before it mounts is not lost. */
function createFeed(): LoginTerminalFeed & { push(data: string): void; reset(): void } {
  let buffer = "";
  const listeners = new Set<(d: string) => void>();
  return {
    snapshot: () => buffer,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    push(data) { buffer += data; for (const l of listeners) l(data); },
    reset() { buffer = ""; },
  };
}

/**
 * Sign-in card under a session error whose agent CLI is not logged in on the
 * session's machine (error entry `auth` field). Runs the CLI's login in a
 * terminal on that machine; afterwards offers to resend the message whose
 * turn failed. Never resends on its own.
 */
export function AgentLoginCard({ auth, messageIndex }: { auth: AgentAuthHint; messageIndex: number }) {
  const conversation = useOptionalAgentConversation();
  const sessionId = conversation?.sessionId ?? null;
  const serverId = remoteServerIdOf(sessionId);
  const machineName = conversation?.targetLabel || "this machine";
  const agentName = getAgentMetadata(auth.agentType, conversation?.providers ?? []).displayName;

  const [methods, setMethods] = useState<AgentAuthMethod[] | null>(null);
  const [methodId, setMethodId] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [open, setOpen] = useState(false);
  const [retry, setRetry] = useState<"idle" | "sending" | "sent">("idle");
  // Bumped when a (re)connection starts replaying: remounts the terminal so
  // the replay is not written on top of what it already shows.
  const [terminalKey, setTerminalKey] = useState(0);
  const feed = useMemo(() => createFeed(), []);
  const wsRef = useRef<WebSocket | null>(null);
  const sizeRef = useRef<{ cols: number; rows: number } | null>(null);

  useEffect(() => {
    if (!open || methods) return;
    let cancelled = false;
    getAgentAuthMethods(auth.agentType)
      .then((list) => {
        if (cancelled) return;
        setMethods(list);
        const suggested = list.find((m) => m.id === auth.suggestedMethodId);
        setMethodId(suggested?.available ? suggested.id : (list.find((m) => m.available)?.id ?? null));
      })
      .catch(() => { if (!cancelled) setPhase({ kind: "idle", error: "Could not load sign-in methods." }); });
    return () => { cancelled = true; };
  }, [open, methods, auth.agentType, auth.suggestedMethodId]);

  useEffect(() => () => { wsRef.current?.close(); }, []);

  const connect = useCallback(async (flowId: string) => {
    wsRef.current?.close();
    setPhase({ kind: "running", flowId, connection: "connecting" });
    const token = await getFreshToken().catch(() => null);
    const ws = new WebSocket(getWebSocketUrl(`/api/agent-auth/flows/${encodeURIComponent(flowId)}/stream`, token));
    wsRef.current = ws;
    let finished = false;
    let first = true;
    ws.onmessage = (msg) => {
      let event: AgentAuthFlowEvent;
      try { event = JSON.parse(String(msg.data)); } catch { return; }
      if (first) {
        // A (re)connection replays everything from the start of the flow.
        first = false;
        feed.reset();
        setTerminalKey((k) => k + 1);
        setPhase({ kind: "running", flowId, connection: "open" });
        if (sizeRef.current) ws.send(JSON.stringify({ type: "resize", ...sizeRef.current }));
      }
      if (event.type === "output") feed.push(event.data);
      else if (event.type === "done") {
        finished = true;
        setPhase({ kind: "done", result: event.result, message: event.message });
      }
      // `steps`: P1 renders every step kind — known or not — as the terminal.
    };
    ws.onclose = () => {
      if (wsRef.current === ws) wsRef.current = null;
      if (!finished) setPhase((p) => (p.kind === "running" && p.flowId === flowId ? { ...p, connection: "lost" } : p));
    };
  }, [feed]);

  // `force` ("Sign in again"): run the login even though the CLI says it is
  // signed in — its status can be wrong (an invalid API key in the env still
  // reads as logged in), or the user wants another account.
  const start = useCallback(async (force = false) => {
    if (!serverId || !methodId) return;
    setPhase({ kind: "starting" });
    feed.reset();
    try {
      const started = await startAgentAuthFlow(serverId, auth.agentType, methodId, { skipIfSignedIn: !force });
      if ("alreadySignedIn" in started) {
        setPhase({ kind: "already", account: started.status.account });
        return;
      }
      await connect(started.flowId);
    } catch (err) {
      // Already running on that machine (this card was reloaded, another tab,
      // a hub restart): re-attach — the replay shows everything printed so far.
      if (err instanceof AgentAuthStartError && err.code === "flow_in_progress" && err.flowId) {
        await connect(err.flowId);
        return;
      }
      setPhase({ kind: "idle", error: err instanceof Error ? err.message : "Could not start sign-in." });
    }
  }, [serverId, methodId, auth.agentType, connect, feed]);

  const cancel = useCallback(async () => {
    if (phase.kind !== "running") return;
    await cancelAgentAuthFlow(phase.flowId).catch(() => {});
  }, [phase]);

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

  // No machine to sign in on (not a remote session) — keep the plain error text.
  if (!serverId) return null;

  const suggested = methods?.find((m) => m.id === auth.suggestedMethodId);
  const suggestedUnavailable = suggested && !suggested.available;
  const showTerminal = phase.kind === "running" || (phase.kind === "done" && feed.snapshot().length > 0);

  // Always offered, not only after this card's own sign-in: the user may have
  // signed in from another session's card or a terminal on the machine. The
  // session sends it to a fresh agent process (see needsAuthRecovery on the
  // worker), so no login state has to reach this card.
  const retryButton = (primary: boolean) => retryContent !== null && (
    <Button size="sm" variant={primary ? "default" : "outline"} onClick={resend} disabled={retry !== "idle"}>
      {retry === "sending" ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="mr-1.5 h-3.5 w-3.5" />}
      {retry === "sent" ? "Sent" : "Resend"}
    </Button>
  );

  if (!open) {
    return (
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
          <KeyRound className="mr-1.5 h-3.5 w-3.5" />
          Sign in
        </Button>
        {retryButton(false)}
      </div>
    );
  }

  return (
    <div className="mt-2 space-y-2 rounded-md border bg-muted/30 p-3 text-sm" data-testid="agent-login-card">
      <p className="text-muted-foreground">
        Signs in {agentName} on <span className="font-medium text-foreground">{machineName}</span> as the user running
        the worker. This affects every session that uses {agentName} on that machine.
      </p>

      {suggestedUnavailable && (
        <p className="text-amber-600 dark:text-amber-400">
          Your configured sign-in ({suggested.label}) needs a browser on the machine itself and cannot be completed
          here yet — follow the instructions in the error above, or pick another method.
        </p>
      )}

      {(phase.kind === "idle" || phase.kind === "starting") && (
        <div className="flex flex-wrap items-center gap-2">
          {methods === null ? (
            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
          ) : (
            methods.filter((m) => m.available).length > 1 && (
              <select
                className="h-8 rounded-md border bg-background px-2 text-sm"
                value={methodId ?? ""}
                onChange={(e) => setMethodId(e.target.value)}
                aria-label="Sign-in method"
              >
                {methods.filter((m) => m.available).map((m) => (
                  <option key={m.id} value={m.id}>{m.label}</option>
                ))}
              </select>
            )
          )}
          <Button size="sm" onClick={() => start()} disabled={!methodId || phase.kind === "starting"}>
            {phase.kind === "starting" ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <KeyRound className="mr-1.5 h-3.5 w-3.5" />}
            Sign in
          </Button>
          {phase.kind === "idle" && phase.error && <span className="text-destructive">{phase.error}</span>}
        </div>
      )}

      {showTerminal && (
        <>
          {phase.kind === "running" && (
            <p className="text-muted-foreground">
              Follow the instructions in the terminal. Open links by clicking them; paste codes into the terminal.
            </p>
          )}
          <AgentLoginTerminal key={terminalKey} feed={feed} onInput={onInput} onResize={onResize} readOnly={phase.kind !== "running"} />
        </>
      )}

      {phase.kind === "running" && (
        <div className="flex items-center gap-2">
          {phase.connection === "lost" ? (
            <>
              <span className="text-amber-600 dark:text-amber-400">Connection to the machine was lost.</span>
              <Button size="sm" variant="outline" onClick={() => connect(phase.flowId)}>Reconnect</Button>
            </>
          ) : (
            <Button size="sm" variant="ghost" onClick={cancel}>Cancel</Button>
          )}
        </div>
      )}

      {phase.kind === "already" && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
            <CheckCircle2 className="h-4 w-4" />
            {phase.account ? `Already signed in as ${phase.account}.` : "Already signed in."}
          </span>
          {retryButton(true)}
          <Button size="sm" variant="outline" onClick={() => start(true)}>Sign in again</Button>
        </div>
      )}

      {phase.kind === "done" && (
        <div className="flex flex-wrap items-center gap-2">
          {phase.result === "succeeded" ? (
            <>
              <span className="flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                <CheckCircle2 className="h-4 w-4" /> Signed in.
              </span>
              {retryButton(true)}
            </>
          ) : (
            <>
              <span className="flex items-center gap-1 text-destructive">
                <XCircle className="h-4 w-4" /> {phase.message ?? "Sign-in did not complete."}
              </span>
              <Button size="sm" variant="outline" onClick={() => setPhase({ kind: "idle" })}>Try again</Button>
            </>
          )}
        </div>
      )}

      {(phase.kind === "idle" || (phase.kind === "done" && phase.result !== "succeeded")) && retryContent !== null && (
        <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
          <span>Already signed in on this machine?</span>
          {retryButton(false)}
        </div>
      )}
    </div>
  );
}
