"use client";

import { useEffect, useSyncExternalStore } from "react";
import {
  getAgentDefaults,
  recordLastUsedAgent,
  updateAgentDefaults,
  type AgentDefaultsSettings,
  type AgentType,
} from "@/lib/api";
import { DEFAULT_AGENT_TYPE } from "@/lib/agent-metadata";

/**
 * The user's "which agent does a new conversation start with" setting, shared
 * by the Settings page and the Agent window through one external store — the
 * workspace view stays mounted behind Settings, so a change there has to reach
 * it without a remount.
 *
 * Loaded once per page (and per signed-in user), revalidated when the user
 * opens a new conversation (so a pick made in another tab or on another
 * machine shows up there), and updated in place by this tab's own writes.
 */
export type AgentDefaultsStatus = "loading" | "ready" | "error";

interface State {
  settings: AgentDefaultsSettings | null;
  status: AgentDefaultsStatus;
  /** A load or revalidation is out; the value may be about to change. */
  refreshing: boolean;
}

let state: State = { settings: null, status: "loading", refreshing: false };
/** Signed-in user the state belongs to; "solo" when auth is off. */
let scopeKey = "solo";
/**
 * Every request takes a ticket when it is issued; a response is applied only
 * if no later-issued request has applied first. So a GET that left before a
 * save can never land after it and put the old value back, and a response
 * from before an account switch (which skips the counter ahead) is dropped.
 */
let issued = 0;
let applied = 0;
let inFlight: Promise<void> | null = null;
/**
 * Writes the server has not answered yet. A read waits for them before it is
 * issued: one sent alongside could see the value from before the write, and
 * being issued later it would then win.
 */
const pendingWrites = new Set<Promise<unknown>>();
/** Bumped on every account switch; see `agentDefaultsScope`. */
let scopeGeneration = 0;
const listeners = new Set<() => void>();

function trackWrite<T>(write: Promise<T>): Promise<T> {
  pendingWrites.add(write);
  const done = () => { pendingWrites.delete(write); };
  write.then(done, done);
  return write;
}

function emit(next: State): void {
  state = next;
  for (const listener of listeners) listener();
}

function applyIfLatest(ticket: number, settings: AgentDefaultsSettings): void {
  if (ticket <= applied) return;
  applied = ticket;
  emit({ ...state, settings, status: "ready" });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Scope the store to the signed-in user: on sign-out or account switch the
 * previous user's default must never seed a new conversation.
 */
export function setAgentDefaultsUser(userId: string | null): void {
  const next = userId ?? "solo";
  if (next === scopeKey) return;
  scopeKey = next;
  scopeGeneration += 1;
  issued += 1;
  applied = issued;
  inFlight = null;
  emit({ settings: null, status: "loading", refreshing: false });
  if (listeners.size > 0) void refreshAgentDefaults();
}

/** Fetch (or re-fetch) from the server. A failure keeps a loaded value. */
export function refreshAgentDefaults(): Promise<void> {
  if (inFlight) return inFlight;
  const generation = scopeGeneration;
  const read = async (): Promise<void> => {
    // Issued synchronously when nothing is being written, so its ticket is
    // ordered against writes started right after it.
    while (pendingWrites.size > 0) await Promise.allSettled([...pendingWrites]);
    if (generation !== scopeGeneration) return;
    const ticket = ++issued;
    try {
      applyIfLatest(ticket, await getAgentDefaults());
    } catch {
      if (ticket > applied && !state.settings) emit({ ...state, settings: null, status: "error" });
    }
  };
  const request: Promise<void> = read()
    .finally(() => {
      if (inFlight !== request) return;
      inFlight = null;
      emit({ ...state, refreshing: false });
    });
  inFlight = request;
  emit({ ...state, refreshing: true });
  return request;
}

export async function saveAgentDefaults(
  patch: Partial<Pick<AgentDefaultsSettings, "mode" | "fixedAgentType">>,
): Promise<AgentDefaultsSettings> {
  const ticket = ++issued;
  const saved = await trackWrite(updateAgentDefaults(patch));
  applyIfLatest(ticket, saved);
  return saved;
}

/**
 * The signed-in account, as an opaque token. Capture it when a hand action
 * starts and pass it to `noteAgentManuallyUsed` when it completes, so a start
 * that finishes after an account switch is not recorded for the new account.
 */
export function agentDefaultsScope(): number {
  return scopeGeneration;
}

/**
 * Remember the agent of a conversation the user started or switched by hand.
 * Only the Agent window's own send/switch paths call this; reviewers, loops
 * and Main Chat spawns never do, so they never become "last used".
 */
export function noteAgentManuallyUsed(agentType: AgentType, scope: number): void {
  if (scope !== scopeGeneration) return;
  const ticket = ++issued;
  if (state.settings) {
    applied = ticket;
    emit({ ...state, settings: { ...state.settings, lastUsedAgentType: agentType }, status: "ready" });
  }
  trackWrite(recordLastUsedAgent(agentType))
    .then((saved) => {
      // Our own optimistic value took this ticket already; a later request
      // has not, so the server's echo may still replace it.
      if (ticket === applied) emit({ ...state, settings: saved, status: "ready" });
      else applyIfLatest(ticket, saved);
    })
    .catch(() => {});
}

export function resolveDefaultAgentType(settings: AgentDefaultsSettings | null): AgentType {
  if (!settings) return DEFAULT_AGENT_TYPE;
  if (settings.mode === "fixed") return settings.fixedAgentType;
  return settings.lastUsedAgentType ?? DEFAULT_AGENT_TYPE;
}

/**
 * The agent a new conversation starts with, waiting for a load or revalidation
 * that is still out (New Conversation refreshes, so a change made elsewhere
 * applies to the very next send). A failed load falls back to Claude Code.
 */
export async function settleDefaultAgentType(): Promise<AgentType> {
  if (inFlight) await inFlight;
  else if (state.status === "loading") await refreshAgentDefaults();
  return resolveDefaultAgentType(state.settings);
}

/**
 * `settings` is null while loading, or when the load failed. `pending` is
 * true until the first load settles and while a revalidation is out — a new
 * conversation should not start until it clears.
 */
export function useAgentDefaults(): State & { pending: boolean } {
  const current = useSyncExternalStore(subscribe, () => state, () => state);
  useEffect(() => {
    if (state.status !== "ready") void refreshAgentDefaults();
  }, []);
  return { ...current, pending: current.status === "loading" || current.refreshing };
}

/** Test-only: forget the module state between cases. */
export function __resetAgentDefaultsForTests(): void {
  state = { settings: null, status: "loading", refreshing: false };
  scopeKey = "solo";
  issued = 0;
  applied = 0;
  inFlight = null;
  pendingWrites.clear();
  scopeGeneration = 0;
  listeners.clear();
}
