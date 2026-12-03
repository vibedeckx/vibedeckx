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
