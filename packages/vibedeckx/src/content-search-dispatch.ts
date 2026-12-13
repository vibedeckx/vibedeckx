/**
 * Hub-side fan-out of session content search to workers.
 *
 * Each (project, linked machine) pair is one call to the worker's
 * single-project route `POST /api/path/session-content-search`. Calls to the
 * same machine run one after another — the worker scans synchronously
 * (better-sqlite3), so stacking scans only blocks its main thread, and a
 * serial queue lets an exhausted budget skip what was never sent. Different
 * machines run in parallel. The whole fan-out shares one time budget: when it
 * runs out the hub returns what it has; in-flight scans finish on the worker
 * and are discarded.
 *
 * Shared by the content-search dialog (`POST /api/search/content`) and
 * Project Chat's `search_agent_sessions_content`.
 */
import type { Storage } from "./storage/types.js";
import type { RemoteSessionInfo } from "./server-types.js";
import { bindRemoteSessionMapping } from "./remote-agent-sessions.js";
import {
  CONTENT_SEARCH_DEFAULT_EXCERPTS,
  findQuery,
  type ContentSearchExcerpt,
  type ContentSearchSessionHit,
} from "./session-content-search.js";

export interface ContentSearchProxyResult {
  ok: boolean;
  status: number;
  data: unknown;
  errorCode?: string;
}

export type ContentSearchProxy = (
  remoteServerId: string,
  method: string,
  path: string,
  body?: unknown,
  opts?: { timeoutMs?: number },
) => Promise<ContentSearchProxyResult>;

/** What the hub must record so a content-search hit is openable like a listed one. */
export interface DiscoveredRemoteSession {
  localSessionId: string;
  projectId: string;
  remoteServerId: string;
  remoteSessionId: string;
  branch: string | null;
  remotePath: string;
}

export interface ContentSearchTarget {
  projectId: string;
  projectName: string;
  remoteServerId: string;
  machineName: string;
  remotePath: string;
}

/** One remote hit, wrapped to its hub (remote-prefixed) id. */
export interface DispatchedContentHit extends ContentSearchSessionHit {
  projectId: string;
  /** The machine (remote server id) the session lives on. */
  target: string;
}

export type ContentSearchIncompleteReason = "offline" | "worker too old" | "timed out" | "not searched" | "error";

export interface ContentSearchIncomplete {
  projectId: string;
  projectName: string;
  target: string;
  machineName: string;
  reason: ContentSearchIncompleteReason;
  /** Transport detail for `error`. */
  detail?: string;
}

export interface ContentSearchDispatchResult {
  sessions: DispatchedContentHit[];
  incomplete: ContentSearchIncomplete[];
}

const EXCERPT_LIMIT = 5;
const EXCERPT_CHAR_LIMIT = 1_000;
const KIND_CHAR_LIMIT = 48;

function bounded(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}

/** Bounded excerpts from a worker reply (untrusted shape). */
export function boundedContentExcerpts(value: unknown): ContentSearchExcerpt[] {
  if (!Array.isArray(value)) return [];
  const result: ContentSearchExcerpt[] = [];
  for (const raw of value.slice(0, EXCERPT_LIMIT)) {
    if (typeof raw !== "object" || raw === null) continue;
    const record = raw as Record<string, unknown>;
    const entryIndex = record.entryIndex;
    result.push({
      entryIndex: typeof entryIndex === "number" && Number.isSafeInteger(entryIndex) ? entryIndex : -1,
      // `type` is what a 0.3.64 pre-release worker sent before `kind`.
      kind: bounded(record.kind ?? record.type, KIND_CHAR_LIMIT) || "message",
      excerpt: bounded(record.excerpt, EXCERPT_CHAR_LIMIT),
    });
  }
  return result;
}

/** Hub id of a remote session — same scheme as the catalog sync and session-list proxy. */
export function remoteContentSessionId(remoteServerId: string, projectId: string, remoteSessionId: string): string {
  return `remote-${remoteServerId}-${projectId}-${remoteSessionId}`;
}

function failureReason(result: ContentSearchProxyResult | undefined): { reason: ContentSearchIncompleteReason; detail?: string } {
  if (!result) return { reason: "error", detail: "request failed" };
  if (result.status === 404) return { reason: "worker too old" };
  if (result.errorCode === "timeout") return { reason: "timed out" };
  if (result.errorCode === "network_error") return { reason: "offline" };
  return { reason: "error", detail: result.errorCode ?? `status ${result.status}` };
}

export async function dispatchContentSearch(options: {
  storage: Storage;
  proxy: ContentSearchProxy;
  /** Registers a hit the hub has never seen (mapping row + routing map). */
  registerSession?(session: DiscoveredRemoteSession): Promise<void>;
  targets: ContentSearchTarget[];
  query: string;
  /** Per target; callers ask one more than they show to detect truncation. */
  maxSessions: number;
  excerptsPerSession?: number;
  budgetMs: number;
  now?: () => number;
}): Promise<ContentSearchDispatchResult> {
  const now = options.now ?? Date.now;
  const deadline = now() + options.budgetMs;
  const sessions: DispatchedContentHit[] = [];
  const settled = new Set<ContentSearchTarget>();
  const inFlight = new Set<ContentSearchTarget>();
  const incomplete: ContentSearchIncomplete[] = [];
  const markIncomplete = (target: ContentSearchTarget, reason: ContentSearchIncompleteReason, detail?: string) => {
    settled.add(target);
    incomplete.push({
      projectId: target.projectId,
      projectName: target.projectName,
      target: target.remoteServerId,
      machineName: target.machineName,
      reason,
      ...(detail ? { detail } : {}),
    });
  };
  let expired = false;

  const searchOne = async (target: ContentSearchTarget) => {
    const remaining = deadline - now();
    if (remaining <= 0) return;
    inFlight.add(target);
    try {
      await searchTarget(target, remaining);
    } catch (error) {
      // One target's failure must not sink the other machines' results.
      if (!expired && !settled.has(target)) markIncomplete(target, "error", String(error));
    } finally {
      inFlight.delete(target);
    }
  };

  const searchTarget = async (target: ContentSearchTarget, remaining: number) => {
    const result = await options.proxy(
      target.remoteServerId,
      "POST",
      "/api/path/session-content-search",
      {
        path: target.remotePath,
        query: options.query,
        maxSessions: options.maxSessions,
        excerptsPerSession: options.excerptsPerSession ?? CONTENT_SEARCH_DEFAULT_EXCERPTS,
      },
      { timeoutMs: remaining },
    ).catch(() => undefined);
    // The budget already answered for this target; drop the late reply.
    if (expired) return;
    const data = result?.ok && typeof result.data === "object" && result.data !== null
      ? (result.data as Record<string, unknown>).sessions
      : undefined;
    if (!result?.ok || !Array.isArray(data)) {
      const { reason, detail } = failureReason(result?.ok ? { ...result, status: 502, errorCode: "bad reply" } : result);
      markIncomplete(target, reason, detail);
      return;
    }
    const hits: DispatchedContentHit[] = [];
    // Hits the hub could not make openable: the rest still count, but the
    // target is reported incomplete instead of silently looking empty.
    let unregistered = 0;
    for (const raw of data.slice(0, options.maxSessions)) {
      if (typeof raw !== "object" || raw === null) continue;
      const record = raw as Record<string, unknown>;
      const remoteSessionId = record.id;
      if (typeof remoteSessionId !== "string" || !remoteSessionId) continue;
      const branch = typeof record.branch === "string" && record.branch ? record.branch : null;
      const localSessionId = remoteContentSessionId(target.remoteServerId, target.projectId, remoteSessionId);
      const known = await options.storage.remoteSessionMappings.getByLocal(localSessionId).catch(() => null);
      if (!known) {
        if (!options.registerSession) {
          unregistered++;
          continue;
        }
        try {
          await options.registerSession({
            localSessionId,
            projectId: target.projectId,
            remoteServerId: target.remoteServerId,
            remoteSessionId,
            branch,
            remotePath: target.remotePath,
          });
        } catch {
          unregistered++;
          continue;
        }
      }
      hits.push({
        id: localSessionId,
        projectId: target.projectId,
        branch,
        title: typeof record.title === "string" ? record.title : null,
        status: typeof record.status === "string" ? record.status : "unknown",
        agentType: typeof record.agentType === "string" ? record.agentType : null,
        lastActiveAt: typeof record.lastActiveAt === "number" ? record.lastActiveAt : null,
        hitCount: typeof record.hitCount === "number" ? record.hitCount : 0,
        matches: boundedContentExcerpts(record.matches),
        target: target.remoteServerId,
      });
    }
    if (expired) return;
    sessions.push(...hits);
    settled.add(target);
    if (unregistered > 0) {
      markIncomplete(target, "error", `${unregistered} ${unregistered === 1 ? "session" : "sessions"} could not be registered`);
    }
  };

  const byMachine = new Map<string, ContentSearchTarget[]>();
  for (const target of options.targets) {
    const queue = byMachine.get(target.remoteServerId) ?? [];
    queue.push(target);
    byMachine.set(target.remoteServerId, queue);
  }
  const machines = [...byMachine.values()].map(async (queue) => {
    for (const target of queue) {
      if (expired || deadline - now() <= 0) return;
      await searchOne(target);
    }
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, deadline - now()));
  });
  try {
    await Promise.race([Promise.all(machines), budget]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  expired = true;

  for (const target of options.targets) {
    if (settled.has(target)) continue;
    markIncomplete(target, inFlight.has(target) ? "timed out" : "not searched");
  }
  return { sessions, incomplete };
}

/** Every machine linked to `projectId`, as dispatch targets. */
export async function projectContentSearchTargets(
  storage: Storage,
  project: { id: string; name: string },
): Promise<ContentSearchTarget[]> {
  const remotes = await storage.projectRemotes.getByProject(project.id);
  return remotes.map((remote) => ({
    projectId: project.id,
    projectName: project.name,
    remoteServerId: remote.remote_server_id,
    machineName: remote.server_name,
    remotePath: remote.remote_path,
  }));
}

/**
 * Register a hit the hub has not seen yet, the way the catalog sync does
 * (routes/search-routes.ts), so the returned id opens. `from_now`: a
 * discovered session must not replay its milestone history as notifications.
 */
export function createDiscoveredSessionRegistrar(
  storage: Storage,
  remoteSessionMap: Map<string, RemoteSessionInfo>,
): (session: DiscoveredRemoteSession) => Promise<void> {
  return async (session) => {
    const branch = session.branch ?? "";
    if (!remoteSessionMap.has(session.localSessionId)) {
      remoteSessionMap.set(session.localSessionId, {
        remoteServerId: session.remoteServerId,
        remoteSessionId: session.remoteSessionId,
        branch,
      });
    }
    await bindRemoteSessionMapping(storage, {
      localSessionId: session.localSessionId,
      projectId: session.projectId,
      remoteServerId: session.remoteServerId,
      remoteSessionId: session.remoteSessionId,
      branch,
      remotePath: session.remotePath,
      notificationSyncStart: "from_now",
    });
  };
}

/** One session in the dialog's reply. */
export interface ContentSearchResultSession {
  id: string;
  projectId: string;
  projectName: string;
  /** Machine (remote server id) the session lives on; drives the jump. */
  targetId: string;
  branch: string | null;
  title: string | null;
  status: string;
  agentType: string | null;
  lastActiveAt: number | null;
  hitCount: number;
  matches: ContentSearchExcerpt[];
}

export interface ContentSearchResponse {
  sessions: ContentSearchResultSession[];
  truncated: boolean;
  incomplete: Array<{ projectId: string; projectName: string; machineName: string; reason: ContentSearchIncompleteReason }>;
}

/** Title hit first, then hit count, then recency — Project Chat's order. */
export function rankContentSearch(
  result: ContentSearchDispatchResult,
  projects: Array<{ id: string; name: string }>,
  query: string,
  maxSessions: number,
): ContentSearchResponse {
  const names = new Map(projects.map((project) => [project.id, project.name]));
  const titleHit = (hit: DispatchedContentHit) => (hit.title !== null && findQuery(hit.title, query) >= 0 ? 1 : 0);
  const ranked = [...result.sessions].sort((left, right) => titleHit(right) - titleHit(left)
    || right.hitCount - left.hitCount
    || (right.lastActiveAt ?? 0) - (left.lastActiveAt ?? 0));
  return {
    sessions: ranked.slice(0, maxSessions).map((hit) => ({
      id: hit.id,
      projectId: hit.projectId,
      projectName: names.get(hit.projectId) ?? "",
      targetId: hit.target,
      branch: hit.branch,
      title: hit.title,
      status: hit.status,
      agentType: hit.agentType,
      lastActiveAt: hit.lastActiveAt,
      hitCount: hit.hitCount,
      matches: hit.matches.slice(0, CONTENT_SEARCH_DEFAULT_EXCERPTS),
    })),
    truncated: ranked.length > maxSessions,
    incomplete: result.incomplete.map((entry) => ({
      projectId: entry.projectId,
      projectName: entry.projectName,
      machineName: entry.machineName,
      reason: entry.reason,
    })),
  };
}
