import type { EventBus } from "../event-bus.js";
import type { ReverseConnectManager } from "../reverse-connect-manager.js";
import type { RemoteExecutorInfo } from "../server-types.js";
import type { Storage } from "../storage/types.js";
import { proxyStatus, proxyToRemoteAuto } from "./remote-proxy.js";

export interface WorkspaceTerminalDeps {
  storage: Storage;
  remoteExecutorMap: Map<string, RemoteExecutorInfo>;
  reverseConnectManager: ReverseConnectManager | null | undefined;
  eventBus?: EventBus | null;
}

export interface OpenedTerminal {
  id: string;
  name: string;
  cwd: string;
  location: "remote";
  remoteServerId: string;
  machineName: string;
}

export type OpenTerminalResult =
  | { ok: true; terminal: OpenedTerminal }
  | { ok: false; status: number; error: string; data?: unknown };

/**
 * Open a shell for a workspace on one of its project's machines: the one
 * named, or the primary. The hub runs no shells itself; the terminal lives on
 * the worker and the hub keeps a `remote-terminal-<id>` handle to it.
 *
 * Shared by the Terminal tab's route and Main Chat's `openTerminal` tool, so a
 * shell the model opens is the same kind of terminal the user's + button
 * opens — listed, attachable and closable in the Terminal tab. `terminal:opened`
 * tells open Terminal tabs about it, since they only list on workspace change.
 */
export async function openWorkspaceTerminal(
  deps: WorkspaceTerminalDeps,
  opts: { projectId: string; branch: string | null | undefined; remoteServerId?: string },
): Promise<OpenTerminalResult> {
  const remotes = await deps.storage.projectRemotes.getByProject(opts.projectId);
  const target = opts.remoteServerId
    ? remotes.find((r) => r.remote_server_id === opts.remoteServerId)
    : remotes[0]; // sorted by sort_order: the primary first
  if (!target) {
    return opts.remoteServerId
      ? { ok: false, status: 400, error: `Machine ${opts.remoteServerId} is not linked to this project.` }
      : { ok: false, status: 400, error: "Project has no remote configuration" };
  }

  const result = await proxyToRemoteAuto(
    target.remote_server_id,
    "POST",
    "/api/path/terminals",
    { path: target.remote_path, branch: opts.branch ?? undefined },
    { reverseConnectManager: deps.reverseConnectManager ?? undefined },
  );
  if (!result.ok) {
    console.error(`[terminals] Remote terminal creation failed: status=${result.status}, error=${result.errorCode}, data=${JSON.stringify(result.data).slice(0, 300)}`);
    const message = (result.data as { error?: unknown } | undefined)?.error;
    return {
      ok: false,
      status: proxyStatus(result),
      error: typeof message === "string" ? message : `Could not open a terminal on ${target.server_name}`,
      data: result.data,
    };
  }

  const remoteData = result.data as { terminal?: { id?: string; name?: string; cwd?: string } } | undefined;
  const remoteId = remoteData?.terminal?.id;
  if (!remoteId) {
    console.error(`[terminals] Remote returned unexpected data:`, JSON.stringify(result.data).slice(0, 500));
    return { ok: false, status: 502, error: "Remote returned invalid terminal data" };
  }
  const id = `remote-terminal-${remoteId}`;
  const branch = opts.branch ?? null;
  const info: RemoteExecutorInfo = {
    remoteServerId: target.remote_server_id,
    remoteProcessId: remoteId,
    executorId: "",
    projectId: opts.projectId,
    branch,
  };
  deps.remoteExecutorMap.set(id, info);
  await deps.storage.remoteExecutorProcesses.insert(id, {
    ...info,
    machineId: deps.reverseConnectManager?.getMachineId(target.remote_server_id),
  });

  const terminal: OpenedTerminal = {
    id,
    name: remoteData?.terminal?.name ?? id,
    cwd: remoteData?.terminal?.cwd ?? "",
    location: "remote",
    remoteServerId: target.remote_server_id,
    machineName: target.server_name,
  };
  deps.eventBus?.emit({ type: "terminal:opened", projectId: opts.projectId, branch, terminal });
  return { ok: true, terminal };
}
