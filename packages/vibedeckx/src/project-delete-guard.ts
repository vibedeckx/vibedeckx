import type { RemoteExecutorInfo } from "./server-types.js";
import type { ProjectRemoteWithServer } from "./storage/types.js";

/**
 * What keeps a project from being deleted: work that is running right now.
 * Deleting only removes the hub's records, so anything still running would be
 * left behind with nothing on the hub pointing at it. The user stops it
 * first; there is deliberately no force flag.
 */
export interface ProjectBusyBody {
  errorCode: "project-busy";
  error: string;
  sessions: Array<{ machine: string; branch: string | null; title: string | null }>;
  executors: ExecutorBlocker[];
}

export interface ExecutorBlocker {
  machine: string;
  kind: "executor" | "schedule";
  /** Executor id, or schedule id for a scheduled run. */
  id: string;
  name: string | null;
  branch: string | null;
}

/** An executor-like run, before its name is looked up. */
export interface RawExecutorBlocker {
  remoteServerId: string;
  kind: "executor" | "schedule";
  id: string;
  branch: string | null;
}

export interface ExecutorBlockerSources {
  remoteExecutorMap: Map<string, RemoteExecutorInfo>;
  /** Whether the hub can reach that machine now. */
  isOnline: (remoteServerId: string) => boolean;
  /** Schedules of this project with a run in progress in the scheduler. */
  runningSchedules: Array<{ id: string; target: string }>;
}

const SCHEDULE_PREFIX = "schedule-";

function blockerOf(executorId: string, remoteServerId: string, branch: string | null): RawExecutorBlocker {
  return executorId.startsWith(SCHEDULE_PREFIX)
    ? { remoteServerId, kind: "schedule", id: executorId.slice(SCHEDULE_PREFIX.length), branch }
    : { remoteServerId, kind: "executor", id: executorId, branch };
}

/**
 * Executors and scheduled runs that block the delete. The route calls it after
 * the session probe, so a start registered while machines were asked is seen.
 *
 * Nothing on an offline machine blocks: the monitor and scheduler keep such
 * records until the machine returns or a timeout, and a machine that never
 * returns would make the project undeletable. Same rule as the session probe.
 * Terminals ride in the map with executorId "" and are open shells, not work.
 */
export function collectExecutorBlockers(
  projectId: string,
  sources: ExecutorBlockerSources,
): RawExecutorBlocker[] {
  const seen = new Set<string>();
  const out: RawExecutorBlocker[] = [];
  const push = (b: RawExecutorBlocker) => {
    const key = `${b.kind}:${b.id}:${b.remoteServerId}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(b);
  };
  for (const info of sources.remoteExecutorMap.values()) {
    if (info.projectId !== projectId || info.stoppedEmitted || !info.executorId) continue;
    if (!sources.isOnline(info.remoteServerId)) continue;
    push(blockerOf(info.executorId, info.remoteServerId, info.branch ?? null));
  }
  for (const schedule of sources.runningSchedules) {
    if (!sources.isOnline(schedule.target)) continue;
    push({ remoteServerId: schedule.target, kind: "schedule", id: schedule.id, branch: null });
  }
  return out;
}

type AliveProbe = (remote: ProjectRemoteWithServer) => Promise<
  Array<{ branch?: string | null; title?: string | null; status?: string }> | null
>;

/**
 * Sessions with a turn in progress (`status: "running"`) on the project's
 * machines. An idle resident process is just cached, and the worker
 * hibernates it on its own. A machine that is offline or too old to answer
 * counts as idle — what runs there is out of the hub's reach either way.
 */
export async function findRunningSessions(
  remotes: ProjectRemoteWithServer[],
  probeAlive: AliveProbe,
): Promise<ProjectBusyBody["sessions"]> {
  const answers = await Promise.all(remotes.map(async (remote) => {
    try {
      return { remote, sessions: await probeAlive(remote) };
    } catch {
      return { remote, sessions: null };
    }
  }));
  const sessions: ProjectBusyBody["sessions"] = [];
  for (const { remote, sessions: alive } of answers) {
    for (const s of alive ?? []) {
      if (s.status !== "running") continue;
      sessions.push({ machine: remote.server_name, branch: s.branch ?? null, title: s.title ?? null });
    }
  }
  return sessions;
}

export function projectBusyBody(
  sessions: ProjectBusyBody["sessions"],
  executors: ExecutorBlocker[],
): ProjectBusyBody {
  return {
    errorCode: "project-busy",
    error: "Project has running sessions or executors; stop them before deleting it",
    sessions,
    executors,
  };
}
