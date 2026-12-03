// `?session=` URL aliases.
//
// A remote session's id is `remote-{serverId}-{projectId}-{bareId}` — three
// UUIDs. The URL carries an 8-char lowercase alias instead: a pure function of the id,
// so it is derived here without asking the server. Going back (alias → id)
// needs a lookup; translations this browser has produced are cached in
// localStorage, and anything else is resolved through
// `GET /api/projects/:projectId/agent-sessions/by-url-alias/:alias`.
//
// The backend computes the same function in
// packages/vibedeckx/src/remote-ids.ts — the shared test vectors in both test
// files pin the two together.

const ALIAS_LENGTH = 8;
const ALIAS_RE = /^[0-9a-z]{8}$/;
const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";
const ALIAS_SPACE = 36 ** ALIAS_LENGTH; // 2.82e12 < 2^53

/** cyrb53: a fast, well-mixed 53-bit string hash (not cryptographic — it needn't be). */
function hash53(input: string): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** The URL alias of a session id. */
export function sessionUrlAlias(sessionId: string): string {
  let n = hash53(sessionId) % ALIAS_SPACE;
  let out = "";
  for (let i = 0; i < ALIAS_LENGTH; i++) {
    out = BASE36[n % 36] + out;
    n = Math.floor(n / 36);
  }
  return out;
}

/** Whether a `?session=` value is an alias (as opposed to a full session id). */
export function isSessionUrlAlias(value: string): boolean {
  return ALIAS_RE.test(value);
}

/**
 * The `?session=` value for a session id. Only remote ids are aliased — they
 * are the only ones the server can resolve back; anything else (there should
 * be nothing else on a hub) is written as-is, as before.
 */
export function sessionUrlParam(sessionId: string): string {
  return sessionId.startsWith("remote-") ? sessionUrlAlias(sessionId) : sessionId;
}

// --- alias → id cache -------------------------------------------------------
// localStorage, so a bookmark or restored tab resolves without a request. A
// cached entry is only a hint: the session itself is still loaded through the
// normal authorized routes, so a stale or foreign entry just fails to load.

const CACHE_KEY = "vibedeckx.sessionUrlAliases";
const CACHE_LIMIT = 500;

type AliasCache = Record<string, string>; // `${projectId}:${alias}` → session id

function readCache(): AliasCache {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(CACHE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as AliasCache) : {};
  } catch {
    return {};
  }
}

function cacheKey(projectId: string, alias: string): string {
  return `${projectId}:${alias}`;
}

export function rememberSessionUrlAlias(projectId: string, sessionId: string): void {
  if (typeof window === "undefined" || !sessionId.startsWith("remote-")) return;
  const cache = readCache();
  const key = cacheKey(projectId, sessionUrlAlias(sessionId));
  if (cache[key] === sessionId) return;
  // Re-insert at the end so insertion order tracks recency, then trim the oldest.
  delete cache[key];
  cache[key] = sessionId;
  const keys = Object.keys(cache);
  for (const stale of keys.slice(0, Math.max(0, keys.length - CACHE_LIMIT))) delete cache[stale];
  try {
    window.localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  } catch {
    // A full or disabled store just means the next load asks the server.
  }
}

export function cachedSessionForUrlAlias(projectId: string, alias: string): string | null {
  const id = readCache()[cacheKey(projectId, alias)];
  // Guard against a corrupted entry: it must still hash back to the alias.
  return typeof id === "string" && sessionUrlAlias(id) === alias ? id : null;
}

/**
 * Read a `?session=` value: a full id passes through; an alias becomes the id
 * when this browser has seen it, else `{ pendingAlias }` for the caller to
 * resolve through the server.
 */
export function readSessionUrlParam(
  projectId: string | null,
  value: string | null,
): { sessionId: string | null; pendingAlias: string | null } {
  if (!value) return { sessionId: null, pendingAlias: null };
  if (!isSessionUrlAlias(value)) return { sessionId: value, pendingAlias: null };
  if (!projectId) return { sessionId: null, pendingAlias: null };
  const cached = cachedSessionForUrlAlias(projectId, value);
  return cached ? { sessionId: cached, pendingAlias: null } : { sessionId: null, pendingAlias: value };
}
