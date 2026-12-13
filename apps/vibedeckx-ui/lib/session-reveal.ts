/**
 * "Open this session at this message" requests, from the content-search
 * dialog to the conversation view.
 *
 * Keyed by session id rather than threaded through navigation state: the
 * request must survive a cross-project jump (project switch → worktree load →
 * session open), and two readers need it — `useAgentSession`'s initial load,
 * which fetches history from the target's turn in the same single request
 * instead of the latest five turns, and the conversation view, which runs the
 * overlay, the scroll and the highlight. At most one request is live.
 */
import { useSyncExternalStore } from "react";

export interface RevealRequest {
  /** Distinguishes two requests for the same message. */
  id: number;
  sessionId: string;
  entryIndex: number;
  query: string;
  /** performance.now() when requested; navigation that never lands expires. */
  requestedAt: number;
}

let current: RevealRequest | null = null;
let nextId = 1;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function requestReveal(target: { sessionId: string; entryIndex: number; query: string }): RevealRequest {
  current = { ...target, id: nextId++, requestedAt: typeof performance !== "undefined" ? performance.now() : Date.now() };
  emit();
  return current;
}

/** The live request for `sessionId`, if any. */
export function peekReveal(sessionId: string | null | undefined): RevealRequest | null {
  return sessionId && current?.sessionId === sessionId ? current : null;
}

export function getRevealRequest(): RevealRequest | null {
  return current;
}

/** Clears the request if it is still `id` (a newer request is left alone). */
export function clearReveal(id: number): void {
  if (current?.id !== id) return;
  current = null;
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useRevealRequest(): RevealRequest | null {
  return useSyncExternalStore(subscribe, getRevealRequest, () => null);
}

/** Test helper. */
export function resetRevealStore(): void {
  current = null;
  emit();
}
