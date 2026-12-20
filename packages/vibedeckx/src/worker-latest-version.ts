/**
 * The hub's view of npm `latest` for `vibedeckx` — the canary ring's target
 * and the Remote Servers page's "update available" reference.
 *
 * One process-wide cache with two ways in: the page reads it without waiting
 * (stale-while-revalidate), and a background poller refreshes it hourly
 * (five minutes after a failure). Either refresh that sees a new value tells
 * the listeners, which re-dispatch upgrade policies to the canary ring
 * (.dev/worker-auto-upgrade-design.md §3.4).
 */
import { fetchLatestPublishedVersion } from "./update-check.js";

export const LATEST_REFRESH_INTERVAL_MS = 60 * 60 * 1000;
export const LATEST_RETRY_INTERVAL_MS = 5 * 60 * 1000;

interface LatestCache {
  /** Last value successfully fetched; kept through later failures. */
  value: string | undefined;
  fetchedAt: number;
  /** Whether the most recent attempt succeeded (decides the retry interval). */
  ok: boolean;
}

let cache: LatestCache | undefined;
let inFlight: Promise<string | undefined> | undefined;
let fetcher: () => Promise<string | undefined> = () => fetchLatestPublishedVersion();
const listeners = new Set<(latest: string) => void>();

function isFresh(now: number): boolean {
  if (!cache) return false;
  const ttl = cache.ok ? LATEST_REFRESH_INTERVAL_MS : LATEST_RETRY_INTERVAL_MS;
  return now - cache.fetchedAt < ttl;
}

/**
 * Fetch npm latest now (sharing an in-flight fetch). Resolves to the cached
 * value afterwards — the previous one when this fetch failed. Never rejects.
 */
export function refreshLatestWorkerVersion(): Promise<string | undefined> {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    let fetched: string | undefined;
    try {
      fetched = await fetcher();
    } catch {
      fetched = undefined;
    }
    const previous = cache?.value;
    cache = { value: fetched ?? previous, fetchedAt: Date.now(), ok: fetched !== undefined };
    if (fetched !== undefined && fetched !== previous) {
      for (const listener of [...listeners]) {
        try {
          listener(fetched);
        } catch (err) {
          console.warn("[WorkerUpgrade] latest-version listener failed:", err);
        }
      }
    }
    return cache.value;
  })().finally(() => {
    inFlight = undefined;
  });
  return inFlight;
}

/**
 * Non-blocking read: a response must never wait on the npm registry. A stale
 * or absent cache serves what it has and kicks off a background refresh.
 */
export function getLatestWorkerVersion(): string | undefined {
  if (!isFresh(Date.now())) void refreshLatestWorkerVersion();
  return cache?.value;
}

/** Called with each newly seen npm latest. Returns the unsubscribe function. */
export function onLatestWorkerVersionChange(listener: (latest: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Refresh now and then on schedule: hourly after a success, five minutes after
 * a failure. Returns the stop function. The timer never holds the process open.
 */
export function startLatestWorkerVersionPoller(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const tick = async (): Promise<void> => {
    if (!isFresh(Date.now())) await refreshLatestWorkerVersion();
    if (stopped) return;
    const delay = cache?.ok ? LATEST_REFRESH_INTERVAL_MS : LATEST_RETRY_INTERVAL_MS;
    timer = setTimeout(() => void tick(), delay);
    timer.unref?.();
  };
  void tick();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

/** Test seam: preseed the cache so tests stay offline. */
export function primeNpmLatestCacheForTests(value: string | undefined): void {
  cache = { value, fetchedAt: Date.now(), ok: true };
}

/** Test seam: replace the registry fetch (pass undefined to restore) and drop the cache. */
export function setLatestVersionFetcherForTests(fn: (() => Promise<string | undefined>) | undefined): void {
  fetcher = fn ?? (() => fetchLatestPublishedVersion());
  cache = undefined;
  inFlight = undefined;
}
