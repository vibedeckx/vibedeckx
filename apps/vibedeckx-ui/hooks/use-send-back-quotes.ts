import { useCallback, useState } from "react";
import type { SendBackQuote } from "@/lib/send-back-quote";

/**
 * Branch send-back quote chips, persisted per workspace next to the composer
 * draft (use-workspace-draft.ts) — so a refresh never keeps a comment like
 * "check the second paragraph of the quote" while dropping the quote itself.
 *
 * Chips are stored per workspace but shown per session (`targetSessionId`).
 * A chip whose session is gone, or never revisited, would sit in storage
 * forever, so reads drop chips older than QUOTE_TTL_MS and writes keep the
 * slot under MAX_STORED_CHARS by dropping the oldest first.
 */
const KEY_PREFIX = "vibedeckx:agent-send-back-quotes:";
export const QUOTE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_STORED_CHARS = 1_000_000;

export function sendBackQuotesStorageKey(projectId: string | null, branch: string | null): string | null {
  if (!projectId) return null;
  return `${KEY_PREFIX}${projectId}:${branch ?? ""}`;
}

function isQuote(v: unknown): v is SendBackQuote {
  const q = v as Partial<SendBackQuote> | null;
  return !!q && typeof q.key === "string" && typeof q.targetSessionId === "string"
    && typeof q.agentName === "string" && typeof q.original === "string"
    && typeof q.text === "string" && typeof q.createdAt === "number";
}

export function readStoredQuotes(key: string | null, now = Date.now()): SendBackQuote[] {
  if (!key || typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isQuote).filter((q) => now - q.createdAt < QUOTE_TTL_MS);
  } catch {
    return [];
  }
}

/** Oldest chips go first until the serialized list fits. */
export function capQuotes(quotes: SendBackQuote[], maxChars = MAX_STORED_CHARS): SendBackQuote[] {
  let kept = quotes;
  while (kept.length > 0 && JSON.stringify(kept).length > maxChars) {
    const oldest = kept.reduce((a, b) => (b.createdAt < a.createdAt ? b : a));
    kept = kept.filter((q) => q !== oldest);
  }
  return kept;
}

export function writeStoredQuotes(key: string | null, quotes: SendBackQuote[]): SendBackQuote[] {
  const kept = capQuotes(quotes);
  if (!key || typeof window === "undefined") return kept;
  try {
    if (kept.length > 0) window.localStorage.setItem(key, JSON.stringify(kept));
    else window.localStorage.removeItem(key);
  } catch {
    // ignore quota / privacy-mode errors — the chips still live in memory
  }
  return kept;
}

type Updater = (prev: SendBackQuote[]) => SendBackQuote[];

export interface SendBackQuotesStore {
  quotes: SendBackQuote[];
  /** The slot the current workspace reads and writes. */
  storageKey: string | null;
  /**
   * Apply `fn` to a workspace's chips. Defaults to the current one; pass the
   * key captured when a send started so a late failure restores its chips to
   * the workspace they came from, even if another is now on screen.
   */
  update: (fn: Updater, storageKey?: string | null) => void;
}

export function useSendBackQuotes(projectId: string | null, branch: string | null): SendBackQuotesStore {
  const currentKey = sendBackQuotesStorageKey(projectId, branch);
  const [state, setState] = useState(() => ({ key: currentKey, quotes: readStoredQuotes(currentKey) }));
  let current = state;
  // Same render-phase swap as useWorkspaceDraft: no frame shows the previous
  // workspace's chips.
  if (state.key !== currentKey) {
    current = { key: currentKey, quotes: readStoredQuotes(currentKey) };
    setState(current);
  }
  const update = useCallback((fn: Updater, storageKey?: string | null) => {
    const target = storageKey === undefined ? currentKey : storageKey;
    if (target !== currentKey) {
      writeStoredQuotes(target, fn(readStoredQuotes(target)));
      return;
    }
    setState((prev) => {
      if (prev.key !== target) return prev;
      // Pure: re-running it (StrictMode) writes the same list again.
      const quotes = writeStoredQuotes(target, fn(prev.quotes));
      return { key: target, quotes };
    });
  }, [currentKey]);

  return { quotes: current.quotes, storageKey: currentKey, update };
}
