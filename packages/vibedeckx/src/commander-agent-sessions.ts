import type { ReverseConnectManager } from "./reverse-connect-manager.js";
import type { AgentSessionActivity, Storage } from "./storage/types.js";
import { proxyToRemoteAuto } from "./utils/remote-proxy.js";

/**
 * The Commander's view of a project's coding-agent sessions: which exist,
 * which are running or merely alive, and which one a loosely worded title
 * refers to. Titles, branches and recency come from the hub's session
 * catalog; whether a process is alive right now is asked of the machines.
 */

export type CommanderSessionState = "running" | "alive" | "all";
export type CommanderSessionScope = "workspace" | "project";

export interface CommanderSessionRow {
  sessionId: string;
  title: string | null;
  /** null is the main workspace. */
  branch: string | null;
  inThisWorkspace: boolean;
  status: string;
  /** null when the session's machine could not be asked. */
  processAlive: boolean | null;
  lastActiveAt: string | null;
  agentType: string | null;
}

export interface CommanderSessionList {
  sessions: CommanderSessionRow[];
  truncated: boolean;
  /**
   * `live`: every machine answered. `partial`: some did not, so those rows'
   * processAlive is null and their status is the last one the hub saw.
   * `cached`: none did.
   */
  liveness: "live" | "partial" | "cached";
  /**
   * Live sessions left out because the hub could not map them: they exist,
   * but cannot be read or messaged from here for now.
   */
  unlinked?: number;
  /** Present with a title query: whether any title resembled it. */
  titleMatch?: "matched" | "none";
  note?: string;
}

/** A live session a worker reported, as the hub would map it. */
export interface LiveSessionIdentity {
  localSessionId: string;
  projectId: string;
  remoteServerId: string;
  remoteSessionId: string;
  branch: string | null;
  remotePath: string;
  reportedWorktreePath: string | null;
}

export interface CommanderSessionDeps {
  storage: Pick<Storage, "searchCache" | "projectRemotes">;
  reverseConnectManager: ReverseConnectManager | null;
  /**
   * Map a live session the hub's catalog does not hold yet, so its id can be
   * read and messaged. Throws when it cannot be mapped.
   */
  bindLiveSession: (live: LiveSessionIdentity) => Promise<void>;
}

/** How far back the catalog is read for a list or a loose title match. */
const RECENT_WINDOW = 200;
const DEFAULT_LIMIT = 20;
/** Below this a title is not considered to resemble the query. */
const TITLE_MATCH_THRESHOLD = 0.4;
const ALIVE_TIMEOUT_MS = 5_000;

const normalize = (text: string): string =>
  text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

const bigrams = (text: string): string[] => {
  const grams: string[] = [];
  for (let i = 0; i < text.length - 1; i++) grams.push(text.slice(i, i + 2));
  return grams;
};

/**
 * How well a session title answers a loosely worded reference to it, 0..1.
 * Users name a session from memory: a fragment, reordered words, a typo. So
 * beyond an exact or substring hit, score the share of the query's words and
 * of its character pairs found in the title (pairs also cover languages
 * written without spaces).
 */
export function titleMatchScore(title: string | null, query: string): number {
  if (!title) return 0;
  const wanted = normalize(query);
  const have = normalize(title);
  if (!wanted || !have) return 0;
  if (have === wanted) return 1;
  if (have.includes(wanted)) return 0.9;
  if (have.length >= 2 && wanted.includes(have)) return 0.7;

  const words = query.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length >= 2);
  const wordShare = words.length > 1 ? words.filter((word) => have.includes(word)).length / words.length : 0;
  const pairs = bigrams(wanted);
  const titlePairs = new Set(bigrams(have));
  const pairShare = pairs.length > 0 ? pairs.filter((pair) => titlePairs.has(pair)).length / pairs.length : 0;
  return 0.8 * Math.max(wordShare, pairShare);
}

interface AliveAnswer {
  /** Hub session id → the status its worker reports. */
  alive: Map<string, { status: string; branch: string | null; title: string | null; identity: LiveSessionIdentity }>;
  /** Machines that answered; a session elsewhere has unknown liveness. */
  answered: Set<string>;
  machines: number;
}

async function readAlive(deps: CommanderSessionDeps, projectId: string): Promise<AliveAnswer> {
  const remotes = await deps.storage.projectRemotes.getByProject(projectId);
  const alive: AliveAnswer["alive"] = new Map();
  const answered = new Set<string>();
  await Promise.all(remotes.map(async (remote) => {
    try {
      const result = await proxyToRemoteAuto(
        remote.remote_server_id,
        "GET",
        `/api/path/agent-sessions/alive?path=${encodeURIComponent(remote.remote_path)}`,
        undefined,
        { reverseConnectManager: deps.reverseConnectManager ?? undefined, timeoutMs: ALIVE_TIMEOUT_MS },
      );
      // A worker too old for the route (404), offline, or failing: unknown.
      if (!result.ok) return;
      const rows = (result.data as { sessions?: unknown } | null)?.sessions;
      if (!Array.isArray(rows)) return;
      answered.add(remote.remote_server_id);
      for (const row of rows as Array<{ id?: unknown; status?: unknown; branch?: unknown; title?: unknown; worktreePath?: unknown }>) {
        if (typeof row.id !== "string") continue;
        const localSessionId = `remote-${remote.remote_server_id}-${projectId}-${row.id}`;
        const branch = typeof row.branch === "string" && row.branch !== "" ? row.branch : null;
        alive.set(localSessionId, {
          status: typeof row.status === "string" ? row.status : "stopped",
          branch,
          title: typeof row.title === "string" ? row.title : null,
          identity: {
            localSessionId, projectId, remoteServerId: remote.remote_server_id, remoteSessionId: row.id, branch,
            remotePath: remote.remote_path,
            reportedWorktreePath: typeof row.worktreePath === "string" ? row.worktreePath : null,
          },
        });
      }
    } catch {
      // Unknown liveness for this machine.
    }
  }));
  return { alive, answered, machines: remotes.length };
}

export async function listCommanderSessions(
  deps: CommanderSessionDeps,
  params: {
    projectId: string;
    /** The Commander's own workspace. */
    branch: string | null;
    scope?: CommanderSessionScope;
    state?: CommanderSessionState;
    /** A loosely worded title. */
    query?: string;
    limit?: number;
  },
): Promise<CommanderSessionList> {
  const { projectId, scope = "workspace", state = "all", limit = DEFAULT_LIMIT } = params;
  const branch = params.branch ?? null;
  const query = params.query?.trim() || undefined;
  const filter = scope === "workspace" ? { branch } : {};

  const [recent, bySubstring, liveness] = await Promise.all([
    deps.storage.searchCache.listRemoteSessionActivityByProject(projectId, RECENT_WINDOW, "session-list", filter),
    // An exact fragment finds a session however old it is; the recent window
    // is what the loose match below can see.
    query
      ? deps.storage.searchCache.listRemoteSessionActivityByProject(projectId, RECENT_WINDOW, "session-list", { ...filter, titleQuery: query })
      : Promise.resolve<AgentSessionActivity[]>([]),
    readAlive(deps, projectId),
  ]);

  const rows = new Map<string, CommanderSessionRow & { machineAnswered: boolean; activeAt: number }>();
  for (const row of [...recent, ...bySubstring]) {
    if (row.projectId !== projectId || rows.has(row.id)) continue;
    const machineAnswered = liveness.answered.has(row.target);
    const live = liveness.alive.get(row.id);
    rows.set(row.id, {
      sessionId: row.id,
      title: row.title ?? live?.title ?? null,
      branch: row.branch ?? null,
      inThisWorkspace: (row.branch ?? null) === branch,
      // The worker's status is the fresh one; the catalog's can lag a turn.
      status: live?.status ?? (machineAnswered && row.status === "running" ? "stopped" : row.status),
      processAlive: machineAnswered ? live !== undefined : null,
      lastActiveAt: row.lastActiveAt ? new Date(row.lastActiveAt).toISOString() : null,
      agentType: row.agentType,
      machineAnswered,
      activeAt: row.lastActiveAt ?? 0,
    });
  }
  // A live session the catalog has not caught up with yet. It is listed only
  // once mapped: an id the other tools could not resolve is no use to offer.
  let unlinked = 0;
  for (const [id, live] of liveness.alive) {
    if (rows.has(id) || (scope === "workspace" && live.branch !== branch)) continue;
    try {
      await deps.bindLiveSession(live.identity);
    } catch {
      unlinked++;
      continue;
    }
    rows.set(id, {
      sessionId: id, title: live.title, branch: live.branch, inThisWorkspace: live.branch === branch,
      status: live.status, processAlive: true,
      lastActiveAt: null, agentType: null, machineAnswered: true, activeAt: Number.MAX_SAFE_INTEGER,
    });
  }

  let selected = [...rows.values()].filter((row) => {
    if (state === "all") return true;
    if (state === "running") return row.status === "running";
    // Unknown liveness: a session mid-turn certainly has a process.
    return row.processAlive ?? row.status === "running";
  });
  selected.sort((left, right) => right.activeAt - left.activeAt);

  let titleMatch: CommanderSessionList["titleMatch"];
  let note: string | undefined;
  if (query) {
    const scored = selected
      .map((row) => ({ row, score: titleMatchScore(row.title, query) }))
      .filter(({ score }) => score >= TITLE_MATCH_THRESHOLD)
      .sort((left, right) => right.score - left.score || right.row.activeAt - left.row.activeAt);
    if (scored.length > 0) {
      titleMatch = "matched";
      selected = scored.map(({ row }) => row);
      if (scored.length > 1) {
        note = "Best title matches first. If more than one could be the session the user means, ask which before acting on it.";
      }
    } else {
      titleMatch = "none";
      note = "No session title resembles the query; these are the most recent sessions instead. "
        + "Pick one only if its title clearly means the same thing"
        + (scope === "workspace" ? "; otherwise retry with scope \"project\" or ask the user." : "; otherwise ask the user.");
    }
  }

  if (unlinked > 0) {
    const missing = `${unlinked} live session${unlinked > 1 ? "s are" : " is"} not listed: `
      + "the hub could not link it yet, so it cannot be read or messaged from here for now.";
    note = note ? `${note} ${missing}` : missing;
  }

  const answered = liveness.answered.size;
  const sessions = selected.slice(0, limit).map(({ machineAnswered: _answered, activeAt: _activeAt, ...row }) => row);
  return {
    sessions,
    truncated: selected.length > limit,
    liveness: liveness.machines > 0 && answered === liveness.machines ? "live" : answered > 0 ? "partial" : "cached",
    ...(unlinked > 0 ? { unlinked } : {}),
    ...(titleMatch ? { titleMatch } : {}),
    ...(note ? { note } : {}),
  };
}
