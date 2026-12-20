import { buildUrl } from "./url-state";

/**
 * "Take me to that machine's row" — from places where an outdated worker
 * blocks something (session retention, an executor start that can't retry).
 * The Remote Servers page reads the pending id when it mounts or, if it is
 * already mounted, from the event. Not a URL parameter: the page rewrites the
 * address bar from its own state and would drop it.
 */
const FOCUS_EVENT = "vibedeckx:focus-remote-server";
let pending: string | null = null;

export function openRemoteServerRow(serverId: string): void {
  pending = serverId;
  window.history.pushState(null, "", buildUrl({ tab: "remote-servers" }));
  window.dispatchEvent(new PopStateEvent("popstate"));
  window.dispatchEvent(new CustomEvent(FOCUS_EVENT));
}

/** The requested row, once: the next call returns null. */
export function takePendingRemoteServerFocus(): string | null {
  const id = pending;
  pending = null;
  return id;
}

export function onRemoteServerFocusRequest(listener: () => void): () => void {
  window.addEventListener(FOCUS_EVENT, listener);
  return () => window.removeEventListener(FOCUS_EVENT, listener);
}
