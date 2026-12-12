"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { Check, ChevronDown, KeyRound, Loader2, RotateCcw, TriangleAlert } from "lucide-react";
import { AgentLoginOpenUrl } from "./agent-login-open-url";
import { AgentLoginAskText, AgentLoginLoopbackPaste, AgentLoginSecretForm } from "./agent-login-inputs";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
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
  type AgentAuthStep,
  type AgentType,
} from "@/lib/api";
import { getAgentMetadata } from "@/lib/agent-metadata";
import { remoteServerIdOf } from "@/lib/remote-session-id";
import type { AgentMessage, ContentPart } from "@/hooks/use-agent-session";
import type { LoginTerminalFeed } from "./agent-login-terminal";
import { useOptionalAgentConversation } from "./agent-conversation";
import { AgentInstallCard } from "./agent-install-card";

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

const STRUCTURED_KINDS: ReadonlySet<string> = new Set(["open_url", "ask_text", "loopback_paste"]);

/**
 * How a running flow is shown. `structured` only when every step is one the
 * card renders itself (a link, a code box, a callback paste box); anything
 * else — raw_terminal, kinds this UI does not know yet — is the terminal. No
 * steps yet: the CLI is still starting.
 */
export function flowView(steps: readonly AgentAuthStep[] | null, preferTerminal: boolean): "starting" | "structured" | "terminal" {
  if (preferTerminal) return "terminal";
  if (!steps || steps.length === 0) return "starting";
  return steps.every((s) => STRUCTURED_KINDS.has(s.kind)) ? "structured" : "terminal";
}

/** A tiny pub/sub the terminal attaches to, so output that arrives before it mounts is not lost. */
export function createFeed(): LoginTerminalFeed & { push(data: string): void; reset(): void } {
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
 * Rendered in place of the error row for a login error (error entry with
 * `auth`): the agent CLI is not signed in on the session's machine. Runs the
 * CLI's login in a terminal on that machine and offers to resend the message
 * whose turn failed — never on its own. The entry's `message` is for UIs
 * without this card; here the title says it, and `detail` (the CLI's own
 * words) sits under Details. A sign-in that finds no CLI on the machine
 * (`cli_missing`) turns into the install card: there is nothing to sign in to
 * yet, and the install card brings the sign-in back once it is installed.
 */
export function AgentLoginCard({ auth, detail, messageIndex, fallback, frame = (card) => card, onCliMissing }: {
  auth: AgentAuthHint;
  detail?: string;
  messageIndex: number;
  /** Shown instead when there is no machine to sign in on (not a remote session). */
  fallback: ReactNode;
  /** Wraps the card (the message row it sits in). */
  frame?: (card: ReactNode) => ReactNode;
  /**
   * The CLI is not on the machine. Set by an install card that shows this one:
   * it re-checks itself. Without it this card becomes the install card.
   */
  onCliMissing?: () => void;
}) {
  const conversation = useOptionalAgentConversation();
  const sessionId = conversation?.sessionId ?? null;
  const serverId = remoteServerIdOf(sessionId);
  const machineName = conversation?.targetLabel || "this machine";
  const agentName = getAgentMetadata(auth.agentType, conversation?.providers ?? []).displayName;

  const [methods, setMethods] = useState<AgentAuthMethod[] | null>(null);
  const [manualCommand, setManualCommand] = useState<string | null>(null);
  const [methodId, setMethodId] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  /** Sign-in found no CLI on the machine: shown as the install card from then on. */
  const [cliMissing, setCliMissing] = useState(false);
  const [retry, setRetry] = useState<"idle" | "sending" | "sent">("idle");
  /** The user picked a method from the menu (then it is "known" even without a suggestion). */
  const [picked, setPicked] = useState(false);
  // Bumped when a (re)connection starts replaying: remounts the terminal so
  // the replay is not written on top of what it already shows.
  const [terminalKey, setTerminalKey] = useState(0);
  /** The flow's current steps (null until the first `steps` event). */
  const [steps, setSteps] = useState<AgentAuthStep[] | null>(null);
  /** "Use terminal instead": show the PTY even though the link and code were recognised. */
  const [preferTerminal, setPreferTerminal] = useState(false);
  /** Picked another method while a flow runs: start it once the cancelled one is done. */
  const [switchTo, setSwitchTo] = useState<string | null>(null);
  /**
   * The method of the flow this card is attached to; null when unknown (it
   * re-attached to a flow started elsewhere — the 409 names no method).
   */
  const [runningMethodId, setRunningMethodId] = useState<string | null>(null);
  /** A switch whose cancel the machine refused; the original flow keeps running. */
  const [switchError, setSwitchError] = useState<string | null>(null);
  /**
   * Bumped by every switch and by every flow's `done` (in the WS handler):
   * a cancel request that fails late may only undo the switch it belongs to,
   * never a later one.
   */
  const switchSeqRef = useRef(0);
  const feed = useMemo(() => createFeed(), []);
  const wsRef = useRef<WebSocket | null>(null);
  const sizeRef = useRef<{ cols: number; rows: number } | null>(null);

  useEffect(() => {
    if (!serverId || methods) return;
    let cancelled = false;
    getAgentAuthMethods(auth.agentType)
      .then(({ methods: list, manualCommand: command }) => {
        if (cancelled) return;
        setMethods(list);
        setManualCommand(command ?? null);
        const suggested = list.find((m) => m.id === auth.suggestedMethodId);
        setMethodId(suggested?.available ? suggested.id : (list.find((m) => m.available)?.id ?? null));
      })
      .catch(() => { if (!cancelled) setPhase({ kind: "idle", error: "Could not load sign-in methods." }); });
    return () => { cancelled = true; };
  }, [serverId, methods, auth.agentType, auth.suggestedMethodId]);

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
      else if (event.type === "steps") setSteps(event.steps);
      else if (event.type === "done") {
        finished = true;
        // Synchronously, not in the effect that starts the next method: a
        // cancel error arriving right after this must already be stale.
        switchSeqRef.current++;
        setPhase({ kind: "done", result: event.result, message: event.message });
      }
    };
    ws.onclose = () => {
      if (wsRef.current === ws) wsRef.current = null;
      if (!finished) setPhase((p) => (p.kind === "running" && p.flowId === flowId ? { ...p, connection: "lost" } : p));
    };
  }, [feed]);

  // `force` ("Sign in again"): run the login even though the CLI says it is
  // signed in — its status can be wrong (an invalid API key in the env still
  // reads as logged in), or the user wants another account.
  // An API-key method without its key only selects it: the card then asks
  // for the key, and starts with it (never skipped — a key just entered is
  // meant to be saved).
  const start = useCallback(async ({ force = false, method, secret }: { force?: boolean; method?: string; secret?: string } = {}) => {
    const chosen = method ?? methodId;
    if (!serverId || !chosen) return;
    if (method) { setMethodId(method); setPicked(true); }
    const keyMethod = methods?.find((m) => m.id === chosen)?.secretInput !== undefined;
    if (keyMethod && secret === undefined) {
      setPhase({ kind: "idle" });
      setSteps(null);
      return;
    }
    setPhase({ kind: "starting" });
    setSteps(null);
    setPreferTerminal(false);
    setRunningMethodId(null);
    setSwitchError(null);
    feed.reset();
    try {
      const started = await startAgentAuthFlow(serverId, auth.agentType, chosen, keyMethod ? { secret } : { skipIfSignedIn: !force });
      if ("alreadySignedIn" in started) {
        setPhase({ kind: "already", account: started.status.account });
        return;
      }
      setRunningMethodId(chosen);
      await connect(started.flowId);
    } catch (err) {
      // Already running on that machine (this card was reloaded, another tab,
      // a hub restart): re-attach — the replay shows everything printed so far.
      if (err instanceof AgentAuthStartError && err.code === "flow_in_progress" && err.flowId) {
        await connect(err.flowId);
        return;
      }
      if (err instanceof AgentAuthStartError && err.code === "cli_missing") {
        setPhase({ kind: "idle" });
        if (onCliMissing) onCliMissing();
        else setCliMissing(true);
        return;
      }
      setPhase({ kind: "idle", error: err instanceof Error ? err.message : "Could not start sign-in." });
    }
  }, [serverId, methodId, methods, auth.agentType, connect, feed, onCliMissing]);

  const cancel = useCallback(async () => {
    if (phase.kind !== "running") return;
    await cancelAgentAuthFlow(phase.flowId).catch(() => {});
  }, [phase]);

  // Switching methods mid-flow: cancel the running one (one flow per agent on
  // a machine), then start the picked one when its `done` arrives — unless the
  // cancelled one had completed the login after all.
  useEffect(() => {
    if (!switchTo || phase.kind !== "done") return;
    setSwitchTo(null);
    if (phase.result !== "succeeded") void start({ method: switchTo });
  }, [switchTo, phase, start]);
  const switchMethod = useCallback(async (id: string) => {
    if (phase.kind !== "running") { void start({ method: id }); return; }
    const previous = methodId;
    setMethodId(id);
    setPicked(true);
    setSwitchError(null);
    setSwitchTo(id);
    const seq = ++switchSeqRef.current;
    try {
      await cancelAgentAuthFlow(phase.flowId);
    } catch (err) {
      // The flow ended anyway (its `done` came first) or the user switched
      // again since: this switch is no longer the one on screen.
      if (switchSeqRef.current !== seq) return;
      // No `done` will come: undo the switch so the running flow (its code,
      // Cancel, the menu) is usable again.
      setSwitchTo(null);
      setMethodId(previous);
      setSwitchError(`Couldn't switch: ${err instanceof Error ? err.message : "the sign-in could not be cancelled"}. Try again.`);
    }
  }, [phase, methodId, start]);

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

  if (!serverId) return <>{fallback}</>;
  if (cliMissing) {
    return <AgentInstallCard install={{ agentType: auth.agentType }} detail={detail} messageIndex={messageIndex} fallback={fallback} frame={frame} />;
  }

  const available = methods?.filter((m) => m.available) ?? [];
  const suggested = methods?.find((m) => m.id === auth.suggestedMethodId);
  /** The API-key method picked (idle: the card asks for the key) or running (saving it). */
  const keyMethod = methods?.find((m) => m.id === (phase.kind === "running" ? runningMethodId : methodId))?.secretInput;
  const failed = phase.kind === "done" && phase.result !== "succeeded" && switchTo === null;
  const signedIn = phase.kind === "already" || (phase.kind === "done" && phase.result === "succeeded");
  const view = flowView(steps, preferTerminal);
  const openUrl = steps?.find((s): s is Extract<AgentAuthStep, { kind: "open_url" }> => s.kind === "open_url");
  const askText = steps?.find((s): s is Extract<AgentAuthStep, { kind: "ask_text" }> => s.kind === "ask_text");
  const loopback = steps?.find((s): s is Extract<AgentAuthStep, { kind: "loopback_paste" }> => s.kind === "loopback_paste");
  const switching = switchTo !== null;
  // A FAILED flow shows whatever the CLI printed (read-only), whatever the
  // view was: a CLI that errors out before printing a link has nothing else
  // to explain why. Not after cancel or timeout — the output then holds only
  // a dead link and code, and the card's message says what happened.
  const ended = phase.kind === "done" ? phase.result : null;
  const showTerminal = (phase.kind === "running" && view === "terminal") || (failed && ended === "failed" && feed.snapshot().length > 0);
  const where = `"${machineName}"`;

  const title = phase.kind === "already"
    ? `${agentName} is already signed in on ${where}`
    : signedIn ? `${agentName} is signed in on ${where}`
    : failed ? "Sign-in didn't complete"
    : `${agentName} isn't signed in on ${where}`;
  const subtitle = phase.kind === "already"
    ? (phase.account ? `Signed in as ${phase.account}. Resend your message to continue.` : "Resend your message to continue.")
    : signedIn ? "Resend your message to continue."
    : failed ? (phase.kind === "done" ? phase.message : undefined) ?? "The sign-in ended without a login."
    : phase.kind === "running" && switching ? "Switching sign-in method…"
    : phase.kind === "running" && view === "starting" ? (keyMethod ? `Saving the key on ${where}…` : `Starting the sign-in on ${where}…`)
    : phase.kind === "running" && view === "structured" && loopback ? "Open the sign-in page and approve, then paste the address the browser lands on."
    : phase.kind === "running" && view === "structured" && askText ? "Open the sign-in page and sign in, then paste the code it shows."
    : phase.kind === "running" && view === "structured" && openUrl?.code ? "Open the sign-in page and enter the code there. This card updates when you approve."
    : phase.kind === "running" && view === "structured" ? "Open the sign-in page and approve. This card updates when you're done."
    : phase.kind === "idle" && keyMethod && (suggested?.available === true || picked) ? `Paste the ${keyMethod.label}. This signs in ${agentName} for every session on that machine.`
    : phase.kind === "running" ? "Follow the steps in the terminal — click a link to open it, paste codes into the terminal."
    : `Sign in to continue. This signs in ${agentName} for every session on that machine.`;

  // Always offered: the user may have signed in from another session's card
  // or a terminal on the machine. The session sends it to a fresh agent
  // process (needsAuthRecovery on the worker), so no login state has to
  // reach this card.
  const resendButton = (primary: boolean) => retryContent !== null && (
    <Button size="sm" variant={primary ? "default" : "outline"} className="h-7" onClick={resend} disabled={retry !== "idle"}>
      {retry === "sending" ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="mr-1.5 h-3.5 w-3.5" />}
      {retry === "sent" ? "Sent" : "Resend"}
    </Button>
  );

  // One method: a plain "Sign in". Several, with a known source (configured,
  // suggested or picked): "Sign in" uses it and a "Use another method" link
  // opens a menu of the others. Unknown source: "Sign in" itself opens the
  // menu. Picking from the menu starts right away; the menu floats, so
  // nothing in the row moves.
  const sourceKnown = suggested?.available === true || picked;
  const busy = phase.kind === "starting" || methods === null;
  const keyIcon = busy ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <KeyRound className="mr-1.5 h-3.5 w-3.5" />;
  const methodMenu = (
    <DropdownMenuContent align="start" className="min-w-[260px]">
      {(methods ?? []).map((m) => (
        <DropdownMenuItem
          key={m.id}
          disabled={!m.available}
          onSelect={() => { if (m.available && !(phase.kind === "running" && m.id === runningMethodId)) void switchMethod(m.id); }}
          className="flex flex-col items-start gap-0"
        >
          <span className="flex w-full items-center gap-2">
            {m.label}
            {(phase.kind === "running" ? m.id === runningMethodId : m.id === methodId && sourceKnown) && <Check className="ml-auto h-3.5 w-3.5" />}
          </span>
          {!m.available && <span className="text-[11px] text-muted-foreground">Not available in this window</span>}
        </DropdownMenuItem>
      ))}
    </DropdownMenuContent>
  );
  // An API-key method shows its key form as a block of its own above the
  // action row (Resend, Use another method), not as one item in that row.
  const keyForm = keyMethod && sourceKnown;
  const signInControl = keyForm ? null : available.length <= 1 ? (
    <Button size="sm" className="h-7" onClick={() => start()} disabled={!methodId || busy}>
      {keyIcon}Sign in
    </Button>
  ) : sourceKnown ? (
    <Button size="sm" className="h-7" onClick={() => start()} disabled={!methodId || busy}>
      {keyIcon}Sign in
    </Button>
  ) : (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" className="h-7" disabled={busy}>
          {keyIcon}Sign in<ChevronDown className="ml-1 h-3.5 w-3.5" />
        </Button>
      </DropdownMenuTrigger>
      {methodMenu}
    </DropdownMenu>
  );
  const linkButton = "text-[11.5px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:opacity-50";
  const otherMethodsLink = available.length > 1 && (sourceKnown || phase.kind === "running") && (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          disabled={busy || switching}
          className={linkButton}
        >
          Use another method
        </button>
      </DropdownMenuTrigger>
      {methodMenu}
    </DropdownMenu>
  );

  return frame(
    <div className="overflow-hidden rounded-xl border border-border bg-card shadow-xs" data-testid="agent-login-card">
      <div className="flex items-start gap-2.5 border-b border-border/60 bg-muted/40 px-3 py-2.5">
        <span
          className={cn(
            "grid h-[26px] w-[26px] shrink-0 place-items-center rounded-[7px] border",
            signedIn
              ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
              : "border-amber-500/25 bg-amber-500/10 text-amber-600 dark:text-amber-400",
          )}
        >
          {signedIn ? <Check className="h-3.5 w-3.5" strokeWidth={2.2} /> : failed ? <TriangleAlert className="h-3.5 w-3.5" /> : <KeyRound className="h-3.5 w-3.5" />}
        </span>
        <div className="min-w-0">
          <div className="text-[13px] font-semibold tracking-tight text-foreground break-words">{title}</div>
          <div className="text-[11.5px] text-muted-foreground break-words">{subtitle}</div>
        </div>
      </div>

      <div className="space-y-2 px-3 py-2.5 text-[12px]">
        {phase.kind === "running" && view === "starting" && !switching && (
          <div className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {keyMethod ? `Waiting for ${agentName} to save the key…` : `Waiting for ${agentName} to print the sign-in link…`}
          </div>
        )}

        {phase.kind === "running" && view === "structured" && !switching && (
          <>
            {openUrl && <AgentLoginOpenUrl step={openUrl} waiting={phase.connection === "open" && !askText && !loopback} />}
            {askText && <AgentLoginAskText key={`${phase.flowId}:${askText.id}`} step={askText} flowId={phase.flowId} agentName={agentName} />}
            {loopback && <AgentLoginLoopbackPaste key={`${phase.flowId}:${loopback.id}`} step={loopback} flowId={phase.flowId} agentName={agentName} />}
          </>
        )}

        {showTerminal && (
          <AgentLoginTerminal key={terminalKey} feed={feed} onInput={onInput} onResize={onResize} readOnly={phase.kind !== "running"} />
        )}

        {keyForm && keyMethod && (phase.kind === "idle" || phase.kind === "starting") && (
          // Keyed by method: a key typed for one provider must never carry over to another.
          <AgentLoginSecretForm
            key={methodId ?? ""}
            label={keyMethod.label}
            note={`Saved by ${agentName} on ${where}. Vibedeckx doesn't keep it.`}
            busy={busy}
            onSubmit={(secret) => start({ secret })}
          />
        )}

        <div className="flex flex-wrap items-center gap-2">
          {(phase.kind === "idle" || phase.kind === "starting") && (
            <>
              {signInControl}
              {resendButton(false)}
              {otherMethodsLink}
            </>
          )}

          {phase.kind === "running" && (phase.connection === "lost" ? (
            <>
              <span className="text-amber-600 dark:text-amber-400">Connection to the machine was lost.</span>
              <Button size="sm" variant="outline" className="h-7" onClick={() => connect(phase.flowId)}>Reconnect</Button>
            </>
          ) : (
            <>
              <Button size="sm" variant="outline" className="h-7" onClick={cancel} disabled={switching}>Cancel</Button>
              {view !== "terminal" && (
                <button type="button" className={linkButton} onClick={() => setPreferTerminal(true)} disabled={switching}>
                  Use terminal instead
                </button>
              )}
              {preferTerminal && openUrl && (
                <button type="button" className={linkButton} onClick={() => setPreferTerminal(false)} disabled={switching}>
                  Show link and code
                </button>
              )}
              {otherMethodsLink}
            </>
          ))}

          {phase.kind === "already" && (
            <>
              {resendButton(true)}
              <Button size="sm" variant="outline" className="h-7" onClick={() => start({ force: true })}>Sign in again</Button>
            </>
          )}

          {signedIn && phase.kind !== "already" && resendButton(true)}

          {failed && (
            <>
              <Button size="sm" className="h-7" onClick={() => setPhase({ kind: "idle" })}>Try again</Button>
              {resendButton(false)}
            </>
          )}
        </div>

        {phase.kind === "idle" && phase.error && <p className="text-destructive break-words">{phase.error}</p>}
        {phase.kind === "running" && switchError && <p className="text-destructive break-words">{switchError}</p>}

        {(detail || manualCommand) && (
          <details className="text-muted-foreground">
            <summary className="cursor-pointer select-none text-[11px]">Details</summary>
            <div className="mt-1.5 space-y-2 text-[11.5px] leading-relaxed">
              {manualCommand && (
                <div>
                  <p className="font-medium text-foreground">Two ways to sign in</p>
                  <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
                    <li>
                      Click <span className="font-medium text-foreground">Sign in</span> above. The login runs on {where} and
                      you finish it right here in this card.
                    </li>
                    <li>
                      Or open a terminal on {where} as the user running the worker and run{" "}
                      <code className="rounded bg-muted px-1 font-mono text-[11px] text-foreground">{manualCommand}</code>.
                    </li>
                  </ul>
                  <p className="mt-0.5">
                    Either way, click <span className="font-medium text-foreground">Resend</span> afterwards to send your
                    message again.
                  </p>
                </div>
              )}
              {detail && (
                <div>
                  <p className="font-medium text-foreground">Original error</p>
                  <pre className="mt-0.5 whitespace-pre-wrap break-words font-mono text-[11px]">{detail}</pre>
                </div>
              )}
            </div>
          </details>
        )}
      </div>
    </div>
  );
}
