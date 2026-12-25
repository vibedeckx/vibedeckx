/**
 * In-memory cache for remote agent session WebSocket messages.
 *
 * Stores the raw serialized WS messages that flow through the proxy so that
 * returning to a previously-visited remote workspace can replay history from
 * local memory instead of re-fetching everything from the remote server.
 *
 * Also manages persistent remote WebSocket connections and frontend subscriber
 * tracking so that remote output is always cached even when no frontend is
 * connected.
 *
 * The transcripts are bounded: past a total size, those nobody is looking at are
 * evicted, least recently viewed first. Eviction drops ONLY the transcript. The
 * worker connection stays, because it is also how the hub hears about status
 * changes and finished turns. See `CacheEntry.history` for the way back.
 */

import type WebSocket from "ws";
import { ConversationPatch } from "./conversation-patch.js";

function patchEntryMetadata(raw: string): { latest: number | null; lastTurnEnd: number | null } {
  let latest: number | null = null;
  let lastTurnEnd: number | null = null;
  try {
    const parsed = JSON.parse(raw) as {
      JsonPatch?: Array<{ path?: string; value?: { type?: string; content?: { type?: string } } }>;
    };
    for (const op of parsed.JsonPatch ?? []) {
      const match = op.path?.match(/^\/entries\/(\d+)$/);
      if (!match) continue;
      const index = Number(match[1]);
      latest = Math.max(latest ?? -1, index);
      if (op.value?.type === "ENTRY" && op.value.content?.type === "turn_end") {
        lastTurnEnd = Math.max(lastTurnEnd ?? -1, index);
      }
    }
  } catch { /* raw frames are best-effort cache metadata */ }
  return { latest, lastTurnEnd };
}

/** Nearest-rank percentile over an ascending array. 0 when empty. */
function percentile(sorted: number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil(fraction * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

/**
 * The interval this cache is authorized to be complete over.
 *
 * Deliberately derived from what was REQUESTED upstream, never inferred from
 * the lowest entry that happened to arrive: a bounded replay (`after=N`) that
 * returns zero entries still means "this cache knows nothing below N+1", and an
 * arrival-derived low-water mark has no data to say so. Caches in exactly that
 * state — a lone `/status` frame, zero entries — are common in production logs.
 *
 * The violation this guards (a subscriber whose cursor predates `start` being
 * told its history is complete) is reachable by construction but has NOT been
 * observed: replaying this rule over 9 days of hub logs found 0 violations in
 * 1075 cached replays. That measurement is why the gate ships observe-only
 * first — see the COVERAGE GAP warning in websocket-routes.
 */
export interface CacheCoverage {
  /** Entry-index namespace this statement belongs to; null when not yet known. */
  epoch: number | null;
  /** Lowest entry index the cache is authorized to be complete from. */
  start: number;
}

/**
 * Whether the cache may answer a subscriber's replay request by itself — i.e.
 * whether a `Ready` after that replay would be a provable claim rather than an
 * assumption. Pure so both the route and its tests can name the rule directly.
 */
export function coverageAdmitsReplay(
  coverage: CacheCoverage | null,
  clientEpoch: number | undefined,
  afterEntryIndex: number | undefined,
): boolean {
  // No statement at all — the cache cannot prove anything about its own head.
  if (!coverage) return false;
  // A cursor from a different namespace names unrelated entries.
  if (clientEpoch !== undefined && coverage.epoch !== null && clientEpoch !== coverage.epoch) return false;
  return (afterEntryIndex ?? -1) + 1 >= coverage.start;
}

/**
 * Default ceiling for all cached transcripts together, in the units of
 * `CacheEntry.approxBytes`. A string holding any non-Latin-1 character costs
 * two bytes per unit, so this is 50-100 MB of heap.
 */
export const DEFAULT_MAX_CACHED_CHARS = 50_000_000;

const EVICTION_SWEEP_MS = 10_000;

/** Whether the worker last reported any background task for this session. */
function hasBackgroundTasks(entry: CacheEntry): boolean {
  if (entry.backgroundTasks === null) return false;
  try {
    const parsed = JSON.parse(entry.backgroundTasks) as { backgroundTasks?: { tasks?: unknown[] } };
    return (parsed.backgroundTasks?.tasks?.length ?? 0) > 0;
  } catch {
    return false;
  }
}

function isEvictable(entry: CacheEntry): boolean {
  return entry.history === "present"
    && entry.messages.length > 0
    && entry.subscribers.size === 0
    && !entry.syncing
    && entry.sessionStatus !== "running"
    && !hasBackgroundTasks(entry);
}

/** Eviction policy: which transcripts may go, in the order they should go. */
function evictionOrder(entries: Iterable<CacheEntry>): CacheEntry[] {
  return [...entries].filter(isEvictable).sort((a, b) => a.lastViewedAt - b.lastViewedAt);
}

export interface RemotePatchCacheStats {
  sessions: number;
  messages: number;
  approx_bytes: number;
  /** Sessions still holding a persistent WS to their worker. */
  with_remote_ws: number;
  with_subscribers: number;
  subscribers: number;
  /** Sessions the worker reported finished — no further frames will arrive. */
  finished_sessions: number;
  finished_approx_bytes: number;
  /** Sessions with no browser attached right now. */
  unwatched_sessions: number;
  unwatched_approx_bytes: number;
  /** Ceiling `approx_bytes` is swept down to. */
  max_approx_bytes: number;
  /** Sessions whose transcript is evicted right now. */
  evicted_sessions: number;
  /** Evictions since start. */
  evictions: number;
  /** Reloads eviction caused. One that fails and starts over counts twice. */
  reopened_after_eviction: number;
  per_session_approx_bytes: { p50: number; p95: number; p99: number; max: number };
}

export interface CacheEntry {
  /** Raw serialized WS messages (JsonPatch, taskCompleted, error, etc.) */
  messages: string[];
  /**
   * Running size of `messages` in UTF-16 code units, kept O(1) to maintain
   * (unlike Buffer.byteLength on every frame). This is NOT a byte count:
   * conversation text is frequently non-ASCII (CJK costs 3 UTF-8 bytes per
   * unit) and it ignores V8's per-string and per-object overhead. Any budget
   * derived from it must be calibrated in this same unit rather than treated
   * as bytes or as heap footprint. Maintained here rather than summed on read
   * because the per-session budget this cache needs next has to consult it on
   * the append path.
   */
  approxBytes: number;
  /** Count of JsonPatch messages only */
  patchCount: number;
  /** Whether the remote sent { finished: true } */
  finished: boolean;
  /** Persistent WebSocket connection to the remote server (null if not connected) */
  remoteWs: WebSocket | null;
  /** Set of frontend WebSocket connections subscribed to this session */
  subscribers: Set<WebSocket>;
  /** Whether a reconnection attempt is in progress / scheduled */
  reconnecting: boolean;
  /** Timer handle for the next reconnection attempt (null if none scheduled) */
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  /** Current reconnection attempt count (reset on successful stable connection) */
  reconnectAttempt: number;
  /** Worker-reported entry-index namespace, when supported. */
  historyEpoch: number | null;
  latestEntryIndex: number | null;
  lastTurnEndEntryIndex: number | null;
  /** Authorized completeness interval; null means "unknown, prove nothing". */
  coverage: CacheCoverage | null;
  sessionStatus: "running" | "stopped" | "error" | null;
  /**
   * Latest raw `{ backgroundTasks }` frame, held as last-value rather than
   * appended to `messages`. The worker pushes a full snapshot on every change,
   * so replaying the whole series would grow the cache without bound and hand
   * a reloading client a burst of superseded frames to no effect. Only the
   * newest one carries information; it is replayed after `Ready` alongside the
   * status patch, mirroring what a local subscribe sends.
   */
  backgroundTasks: string | null;
  /**
   * What `messages` can be used for.
   *
   * - `present`: the transcript as far as this hub knows it (possibly empty,
   *   for a session just connected).
   * - `evicted`: dropped to save memory. Live entry frames still advance the
   *   entry indices but are not kept: a transcript with its head missing would
   *   be replayed as if it were whole.
   * - `refilling`: being read back from the worker for a viewer. Live frames
   *   wait in `refill.pending` until the replay they follow is in place.
   */
  history: "present" | "evicted" | "refilling";
  refill: HistoryRefill | null;
  /** A reconnect is comparing `messages` with the worker's replay. */
  syncing: boolean;
  /** When a browser last attached or detached; creation time before that. */
  lastViewedAt: number;
}

/**
 * How waiting for a transcript ended:
 * - `cached`: nothing was evicted; use the cache as it is.
 * - `refilled`: read back whole.
 * - `cold`: not available; the next connection streams the whole history.
 * - `deleted`: the session was deleted meanwhile.
 */
export type HistoryOutcome = "cached" | "refilled" | "cold" | "deleted";
export type HistoryWaiter = (outcome: HistoryOutcome) => void;

interface HistoryRefill {
  pending: Array<{ raw: string; isJsonPatch: boolean }>;
  waiters: HistoryWaiter[];
  /** Stop reading; the result is no longer wanted. */
  cancel: () => void;
}

export class RemotePatchCache {
  private cache = new Map<string, CacheEntry>();
  private evictions = 0;
  private reopenedAfterEviction = 0;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly maxChars: number = DEFAULT_MAX_CACHED_CHARS) {}

  // ---- Eviction ----

  /**
   * Sweep on a timer rather than on append: the check walks every session, and
   * when all of them are in use there is nothing to evict however often it runs.
   */
  startEvictionSweep(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => this.evictOverLimit(), EVICTION_SWEEP_MS);
    this.sweepTimer.unref?.();
  }

  /**
   * Drop transcripts until the total fits. A soft limit: sessions in use are
   * never evicted, so the total can stay above it.
   */
  evictOverLimit(): void {
    let total = 0;
    for (const entry of this.cache.values()) total += entry.approxBytes;
    if (total <= this.maxChars) return;

    const before = total;
    let evicted = 0;
    for (const entry of evictionOrder(this.cache.values())) {
      if (total <= this.maxChars) break;
      total -= entry.approxBytes;
      entry.messages = [];
      entry.approxBytes = 0;
      entry.patchCount = 0;
      entry.coverage = null;
      entry.history = "evicted";
      evicted++;
    }
    this.evictions += evicted;
    if (evicted > 0) {
      console.log(`[RemotePatchCache] evicted ${evicted} transcript(s): ${before} -> ${total} chars (limit ${this.maxChars})`);
    }
  }

  /** Start reading an evicted transcript back. `cancel` stops the read. */
  beginRefill(sessionId: string, cancel: () => void, waiter: HistoryWaiter): void {
    const entry = this.getOrCreate(sessionId);
    this.reopenedAfterEviction++;
    entry.history = "refilling";
    entry.refill = { pending: [], waiters: [waiter], cancel };
  }

  /**
   * Install the worker's replay, then the live frames that arrived meanwhile.
   * The two may overlap; frames carry whole entries at absolute indices, and
   * every live frame is applied in order, so the newest content wins.
   */
  completeRefill(sessionId: string, replay: string[], epoch: number | null): void {
    const entry = this.cache.get(sessionId);
    if (!entry?.refill) return;
    const { pending } = entry.refill;
    const { finished } = entry;
    this.replaceAll(sessionId, [], 0);
    entry.finished = finished;
    if (epoch !== null) entry.historyEpoch = epoch;
    entry.coverage = { epoch: entry.historyEpoch, start: 0 };
    const waiters = this.endRefill(entry);
    for (const raw of replay) this.appendMessage(sessionId, raw, true);
    // The replay holds entries only. Without this a viewer served from the
    // cache would never be told the session's status.
    if (entry.sessionStatus) {
      this.appendMessage(sessionId, JSON.stringify({ JsonPatch: ConversationPatch.updateStatus(entry.sessionStatus) }), true);
    }
    for (const frame of pending) this.appendMessage(sessionId, frame.raw, frame.isJsonPatch);
    for (const waiter of waiters) waiter("refilled");
  }

  /**
   * Give up on a refill. The transcript is evicted again rather than empty:
   * frames of the connection being retired may still be queued, and an evicted
   * transcript does not collect them. Returns the viewers to notify.
   */
  abandonRefill(sessionId: string): HistoryWaiter[] {
    const entry = this.cache.get(sessionId);
    if (!entry?.refill) return [];
    const waiters = this.endRefill(entry);
    entry.history = "evicted";
    return waiters;
  }

  /**
   * Let an evicted transcript collect frames again, from the start. Only for a
   * connection about to be opened that replays the whole history.
   */
  restartHistory(sessionId: string): void {
    const entry = this.cache.get(sessionId);
    if (entry?.history !== "evicted") return;
    this.reopenedAfterEviction++;
    entry.history = "present";
  }

  private endRefill(entry: CacheEntry): HistoryWaiter[] {
    const waiters = entry.refill?.waiters ?? [];
    entry.refill = null;
    entry.history = "present";
    return waiters;
  }

  getOrCreate(sessionId: string): CacheEntry {
    let entry = this.cache.get(sessionId);
    if (!entry) {
      entry = {
        messages: [],
        approxBytes: 0,
        patchCount: 0,
        finished: false,
        remoteWs: null,
        subscribers: new Set(),
        reconnecting: false,
        reconnectTimer: null,
        reconnectAttempt: 0,
        historyEpoch: null,
        latestEntryIndex: null,
        lastTurnEndEntryIndex: null,
        coverage: null,
        sessionStatus: null,
        backgroundTasks: null,
        history: "present",
        refill: null,
        syncing: false,
        lastViewedAt: Date.now(),
      };
      this.cache.set(sessionId, entry);
    }
    return entry;
  }

  get(sessionId: string): CacheEntry | undefined {
    return this.cache.get(sessionId);
  }

  hasData(sessionId: string): boolean {
    const entry = this.cache.get(sessionId);
    return !!entry && entry.messages.length > 0;
  }

  /**
   * Append a raw WS message to the cache.
   * @param raw - The serialized message string
   * @param isJsonPatch - Whether this message is a JsonPatch (increments patchCount)
   */
  appendMessage(sessionId: string, raw: string, isJsonPatch: boolean): void {
    const entry = this.getOrCreate(sessionId);
    if (entry.history === "present") {
      entry.messages.push(raw);
      entry.approxBytes += raw.length;
      if (isJsonPatch) entry.patchCount++;
    } else {
      entry.refill?.pending.push({ raw, isJsonPatch });
    }
    if (isJsonPatch) {
      const metadata = patchEntryMetadata(raw);
      if (metadata.latest !== null) entry.latestEntryIndex = Math.max(entry.latestEntryIndex ?? -1, metadata.latest);
      if (metadata.lastTurnEnd !== null) {
        entry.lastTurnEndEntryIndex = Math.max(entry.lastTurnEndEntryIndex ?? -1, metadata.lastTurnEnd);
      }
    }
  }

  /** Full cache replacement (used when cache is detected as stale). */
  replaceAll(sessionId: string, messages: string[], patchCount: number): void {
    const entry = this.getOrCreate(sessionId);
    let latestEntryIndex: number | null = null;
    let lastTurnEndEntryIndex: number | null = null;
    for (const raw of messages) {
      const metadata = patchEntryMetadata(raw);
      if (metadata.latest !== null) latestEntryIndex = Math.max(latestEntryIndex ?? -1, metadata.latest);
      if (metadata.lastTurnEnd !== null) lastTurnEndEntryIndex = Math.max(lastTurnEndEntryIndex ?? -1, metadata.lastTurnEnd);
    }
    // Everything not listed here survives the replacement: the connection,
    // subscribers and reconnect state, and also
    // - backgroundTasks / sessionStatus: the worker only re-sends them on
    //   change, so dropping them would blank the bar until the next task event,
    //   possibly never;
    // - coverage: carried, never recomputed from `messages`. `replaceEntryTail`
    //   funnels through here and only ever rewrites entries ABOVE a cursor, so
    //   recomputing would silently raise the low-water mark and hand back
    //   exactly the unprovable `Ready` this field exists to prevent.
    entry.messages = messages;
    entry.approxBytes = messages.reduce((sum, raw) => sum + raw.length, 0);
    entry.patchCount = patchCount;
    entry.finished = false;
    entry.latestEntryIndex = latestEntryIndex;
    entry.lastTurnEndEntryIndex = lastTurnEndEntryIndex;
  }

  /**
   * Replace only the unsealed entry tail. Completed entries at or before the
   * cursor and non-entry lifecycle frames stay cached; replayed tail frames
   * become the authoritative copy after a tunnel reconnect.
   */
  replaceEntryTail(sessionId: string, afterEntryIndex: number, tail: string[]): void {
    const entry = this.getOrCreate(sessionId);
    const kept = entry.messages.filter((raw) => {
      try {
        const parsed = JSON.parse(raw) as { JsonPatch?: Array<{ path?: string }> };
        if (!Array.isArray(parsed.JsonPatch)) return true;
        const indices = parsed.JsonPatch.flatMap((op) => {
          const match = op.path?.match(/^\/entries\/(\d+)$/);
          return match ? [Number(match[1])] : [];
        });
        return indices.length === 0 || indices.some((index) => index <= afterEntryIndex);
      } catch {
        return true;
      }
    });
    const messages = [...kept, ...tail];
    const patchCount = messages.reduce((count, raw) => {
      try {
        const parsed = JSON.parse(raw) as { JsonPatch?: unknown };
        return count + (Array.isArray(parsed.JsonPatch) ? 1 : 0);
      } catch {
        return count;
      }
    }, 0);
    this.replaceAll(sessionId, messages, patchCount);
  }

  setFinished(sessionId: string): void {
    const entry = this.cache.get(sessionId);
    if (entry) {
      entry.finished = true;
    }
  }

  setHistoryEpoch(sessionId: string, epoch: number): void {
    const entry = this.getOrCreate(sessionId);
    entry.historyEpoch = epoch;
    if (!entry.coverage) return;
    // A REST seed can be declared before any frame names the namespace. Adopting
    // the epoch we now learn is safe precisely because a namespace REPLACEMENT
    // arrives as `HistorySync{reset}` → `resetHistory`, which overwrites
    // coverage outright rather than coming through here.
    if (entry.coverage.epoch === null) entry.coverage.epoch = epoch;
    else if (entry.coverage.epoch !== epoch) entry.coverage = null;
  }

  /**
   * Record the interval this cache was authorized to fetch. Callers pass the
   * lower bound they REQUESTED upstream — 0 for an unbounded replay, N+1 for
   * `after=N`, the window's first index for a REST seed — not what came back.
   */
  declareCoverage(sessionId: string, coverage: CacheCoverage): void {
    this.getOrCreate(sessionId).coverage = { ...coverage };
  }

  /** Start a fresh entry-index namespace without dropping live connections. */
  resetHistory(sessionId: string, epoch: number): void {
    const entry = this.getOrCreate(sessionId);
    entry.messages = [];
    entry.approxBytes = 0;
    entry.patchCount = 0;
    entry.finished = false;
    entry.historyEpoch = epoch;
    entry.latestEntryIndex = null;
    entry.lastTurnEndEntryIndex = null;
    // Unlike replaceAll (same conversation, a still-running task must survive),
    // a fresh namespace is a different conversation whose worker-side ledger
    // was reset with it. Keeping the old snapshot would replay dead tasks to
    // anyone who reloads.
    entry.backgroundTasks = null;
    // A fresh namespace holds nothing, so it is complete from its own start —
    // there is no index below 0 that could be missing.
    entry.coverage = { epoch, start: 0 };
    // Which also makes a transcript that was evicted, or on its way back, whole
    // again: what a refill is reading belongs to the old namespace.
    const refill = entry.refill;
    const waiters = this.endRefill(entry);
    refill?.cancel();
    for (const waiter of waiters) waiter("refilled");
  }

  setLastTurnEndEntryIndex(sessionId: string, index: number): void {
    this.getOrCreate(sessionId).lastTurnEndEntryIndex = index;
  }

  setSessionStatus(sessionId: string, status: "running" | "stopped" | "error"): void {
    this.getOrCreate(sessionId).sessionStatus = status;
  }

  /** Last-value store for the live background-task snapshot (see CacheEntry). */
  setBackgroundTasks(sessionId: string, raw: string): void {
    this.getOrCreate(sessionId).backgroundTasks = raw;
  }

  /** Store a persistent remote WebSocket connection. */
  setRemoteWs(sessionId: string, ws: WebSocket): void {
    this.getOrCreate(sessionId).remoteWs = ws;
  }

  /**
   * Forget `ws` if it is still this session's connection. False when the
   * session was deleted or has moved on to another connection, in which case
   * the closing one has no claim to be re-established.
   */
  releaseRemoteWs(sessionId: string, ws: WebSocket): boolean {
    const entry = this.cache.get(sessionId);
    if (!entry || entry.remoteWs !== ws) return false;
    entry.remoteWs = null;
    return true;
  }

  /** Get the persistent remote WS if it exists and is open. */
  getRemoteWs(sessionId: string): WebSocket | null {
    const entry = this.cache.get(sessionId);
    if (!entry?.remoteWs) return null;
    // WebSocket.OPEN === 1
    if (entry.remoteWs.readyState !== 1) {
      entry.remoteWs = null;
      return null;
    }
    return entry.remoteWs;
  }

  /** Add a frontend WebSocket as a subscriber. */
  addSubscriber(sessionId: string, frontendWs: WebSocket): void {
    const entry = this.getOrCreate(sessionId);
    entry.subscribers.add(frontendWs);
    entry.lastViewedAt = Date.now();
  }

  /** Remove a frontend WebSocket subscriber. */
  removeSubscriber(sessionId: string, frontendWs: WebSocket): void {
    const entry = this.cache.get(sessionId);
    if (entry) {
      entry.subscribers.delete(frontendWs);
      entry.lastViewedAt = Date.now();
    }
  }

  setSyncing(sessionId: string, value: boolean): void {
    const entry = this.cache.get(sessionId);
    if (entry) entry.syncing = value;
  }

  // ---- Reconnection state management ----

  setReconnecting(sessionId: string, value: boolean): void {
    const entry = this.getOrCreate(sessionId);
    entry.reconnecting = value;
  }

  isReconnecting(sessionId: string): boolean {
    const entry = this.cache.get(sessionId);
    return !!entry?.reconnecting;
  }

  setReconnectTimer(sessionId: string, timer: ReturnType<typeof setTimeout>): void {
    const entry = this.getOrCreate(sessionId);
    // Clear any existing timer first
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
    }
    entry.reconnectTimer = timer;
  }

  clearReconnectTimer(sessionId: string): void {
    const entry = this.cache.get(sessionId);
    if (entry?.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
  }

  getReconnectAttempt(sessionId: string): number {
    return this.cache.get(sessionId)?.reconnectAttempt ?? 0;
  }

  incrementReconnectAttempt(sessionId: string): void {
    const entry = this.cache.get(sessionId);
    if (entry) entry.reconnectAttempt++;
  }

  resetReconnectAttempt(sessionId: string): void {
    const entry = this.cache.get(sessionId);
    if (entry) entry.reconnectAttempt = 0;
  }

  /**
   * Aggregate capacity snapshot for the operator memory endpoint.
   *
   * Deliberately aggregate-only — no session ids, no server names, no user ids
   * — because the surface that exposes it spans tenants (same constraint as
   * worker-version-stats).
   *
   * The two breakdowns are the ones that decide whether a cap is worth
   * building: `finished_*` is memory held for sessions that will never receive
   * another frame, and `unwatched_*` is memory held with no browser attached.
   * Both are pure retention cost — a large share in either is the signal that
   * per-session budgets and LRU eviction are needed rather than optional.
   */
  stats(): RemotePatchCacheStats {
    let approxBytes = 0;
    let messages = 0;
    let withRemoteWs = 0;
    let subscribers = 0;
    let withSubscribers = 0;
    let finishedSessions = 0;
    let finishedApproxBytes = 0;
    let unwatchedSessions = 0;
    let evictedSessions = 0;
    let unwatchedApproxBytes = 0;
    const sizes: number[] = [];

    for (const entry of this.cache.values()) {
      approxBytes += entry.approxBytes;
      messages += entry.messages.length;
      sizes.push(entry.approxBytes);
      if (entry.remoteWs) withRemoteWs++;
      if (entry.history !== "present") evictedSessions++;
      subscribers += entry.subscribers.size;
      if (entry.subscribers.size > 0) {
        withSubscribers++;
      } else {
        unwatchedSessions++;
        unwatchedApproxBytes += entry.approxBytes;
      }
      if (entry.finished) {
        finishedSessions++;
        finishedApproxBytes += entry.approxBytes;
      }
    }

    sizes.sort((a, b) => a - b);
    return {
      sessions: this.cache.size,
      messages,
      approx_bytes: approxBytes,
      with_remote_ws: withRemoteWs,
      with_subscribers: withSubscribers,
      subscribers,
      finished_sessions: finishedSessions,
      finished_approx_bytes: finishedApproxBytes,
      unwatched_sessions: unwatchedSessions,
      unwatched_approx_bytes: unwatchedApproxBytes,
      max_approx_bytes: this.maxChars,
      evicted_sessions: evictedSessions,
      evictions: this.evictions,
      reopened_after_eviction: this.reopenedAfterEviction,
      per_session_approx_bytes: {
        p50: percentile(sizes, 0.5),
        p95: percentile(sizes, 0.95),
        p99: percentile(sizes, 0.99),
        max: sizes.length > 0 ? sizes[sizes.length - 1] : 0,
      },
    };
  }

  /** Broadcast a raw message to all subscribers, auto-removing dead ones. */
  broadcast(sessionId: string, raw: string): void {
    const entry = this.cache.get(sessionId);
    if (!entry) return;
    for (const ws of entry.subscribers) {
      try {
        ws.send(raw);
      } catch {
        entry.subscribers.delete(ws);
      }
    }
  }

  /**
   * Close all remote WebSockets and clear all reconnect timers for graceful shutdown
   */
  shutdown(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    for (const id of [...this.cache.keys()]) this.delete(id);
  }

  delete(sessionId: string): void {
    const entry = this.cache.get(sessionId);
    if (!entry) return;
    // Forget the entry BEFORE closing its connection: a virtual channel emits
    // `close` synchronously, and a handler that still finds the entry schedules
    // a reconnect for the session being deleted.
    this.cache.delete(sessionId);
    if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
    entry.refill?.cancel();
    if (entry.remoteWs) {
      try { entry.remoteWs.close(); } catch { /* ignore */ }
    }
    for (const waiter of entry.refill?.waiters ?? []) waiter("deleted");
  }
}
