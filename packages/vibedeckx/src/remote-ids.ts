import type { RemoteSessionInfo } from "./server-types.js";

/**
 * Parsing of the hub's composite remote ids — the one place that knows what
 * the segments of an id look like.
 *
 * Remote sessions and remote workflow runs are addressed on the hub as
 * `remote-{serverId}-{projectId}-{bareId}`: `serverId` is a `remote_servers`
 * id, `projectId` the hub's project id, `bareId` the worker's own id. The id is
 * dash-joined and dashes are legal inside each segment, so reading a segment
 * back out depends on knowing each segment's shape. Anything that reads a
 * segment out of such an id goes through here; building the id (prefixing a
 * known server/project onto a bare id) does not depend on segment shape and
 * stays at the call sites.
 *
 * The frontend has its own copy of the session-id parse in
 * `apps/vibedeckx-ui/lib/remote-session-id.ts` — keep the two in step.
 */

/** Every hub-minted project / remote_server id, and worker-minted run ids, is a UUID. */
const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";

/** `remote-{serverId}-{projectId}-…` — the session tail is left unanchored, see below. */
const REMOTE_SESSION_PROJECT_RE = new RegExp(`^remote-${UUID}-(${UUID})-`);

const REMOTE_RUN_ID_RE = new RegExp(`^remote-(${UUID})-(${UUID})-(${UUID})$`);

/**
 * The project id embedded in a remote session id, read from the id's shape
 * alone, or null when the id is not of that shape.
 *
 * Only the server and project segments are anchored: the tail is the worker's
 * session id and is not guaranteed to be a UUID.
 */
export function embeddedProjectIdOfRemoteSession(sessionId: string): string | null {
  return REMOTE_SESSION_PROJECT_RE.exec(sessionId)?.[1] ?? null;
}

/**
 * Extract the projectId from a remote session id whose server and worker
 * session are already known (from `remoteSessionMap`).
 *
 * Strips the known prefix/suffix — exact for any segment shape. Falls back to
 * the shape-based parse, then to a heuristic split, for ids that don't match
 * `remoteInfo`.
 */
export function projectIdFromRemoteSessionId(
  sessionId: string,
  remoteInfo: RemoteSessionInfo,
): string {
  const prefix = `remote-${remoteInfo.remoteServerId}-`;
  const suffix = `-${remoteInfo.remoteSessionId}`;
  if (sessionId.startsWith(prefix) && sessionId.endsWith(suffix)) {
    return sessionId.slice(prefix.length, sessionId.length - suffix.length);
  }
  return embeddedProjectIdOfRemoteSession(sessionId)
    ?? sessionId.split("-").slice(2, -1).join("-");
}

/**
 * Inverse of mapRemoteRun's id scheme — recover `{serverId, projectId, runId}`
 * from a prefixed run id so a front can address a remote run it has no
 * in-memory handle for (evicted after the run went terminal, or lost across a
 * restart).
 *
 * All three segments are anchored to the UUID shape, for two reasons:
 *
 * 1. It is the only unambiguous split — the id is dash-joined and dashes are
 *    legal inside each part.
 * 2. `bareRunId` is interpolated straight into a worker URL by the proxy call
 *    sites, and this id arrives as a route parameter, which Fastify decodes:
 *    a tail of `…-x%2F..%2Fpath%2Ffile-content%3Fpath=%2Fetc` would decode to
 *    `x/../path/file-content?path=/etc`, and the worker's `inject()` collapses
 *    the dot segments — turning read-a-run into an arbitrary authenticated GET
 *    against the worker's `/api/path/*` surface. A shape check here is what
 *    keeps that string from being a URL. Any future id shape accepted here must
 *    stay just as closed (no `/`, `.`, `%`, `?`).
 *
 * Anything else returns null and the caller keeps its old behavior (the
 * in-memory handle, else 404). The parse carries no authority on its own — the
 * caller must still check that the user owns the project and that the project
 * is bound to that worker.
 */
export function parseRemoteRunId(
  runId: string,
): { remoteServerId: string; projectId: string; bareRunId: string } | null {
  const match = REMOTE_RUN_ID_RE.exec(runId);
  if (!match) return null;
  return { remoteServerId: match[1]!, projectId: match[2]!, bareRunId: match[3]! };
}

/**
 * Session URL aliases.
 *
 * The browser URL carries `?session=<alias>` instead of the full
 * `remote-{serverId}-{projectId}-{bareId}` id. The alias is a pure function of
 * the full id, so whoever holds the id (the frontend, any route) derives the
 * alias without asking anyone; only alias → id needs a lookup, served from the
 * `url_alias` column of `remote_session_mappings`.
 *
 * 8 lowercase base36 chars (matching the lowercase-hex look of the project
 * UUID beside it) of a 53-bit hash, ~41.4 bits. Lookups are scoped to the
 * project in the URL path, so a collision only matters inside one project —
 * about 1 in 56 000 for a project with 10 000 sessions — and is reported as
 * ambiguous rather than guessed. (8 hex chars would be ~1% at that size.)
 *
 * The frontend computes the same function in
 * `apps/vibedeckx-ui/lib/session-url-alias.ts`; the shared test vectors in both
 * test files pin the two together.
 */
export const SESSION_URL_ALIAS_LENGTH = 8;
const SESSION_URL_ALIAS_RE = /^[0-9a-z]{8}$/;
const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";
const ALIAS_SPACE = 36 ** SESSION_URL_ALIAS_LENGTH; // 2.82e12 < 2^53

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
  for (let i = 0; i < SESSION_URL_ALIAS_LENGTH; i++) {
    out = BASE36[n % 36] + out;
    n = Math.floor(n / 36);
  }
  return out;
}

/** Whether a `?session=` value is an alias (as opposed to a full session id). */
export function isSessionUrlAlias(value: string): boolean {
  return SESSION_URL_ALIAS_RE.test(value);
}
