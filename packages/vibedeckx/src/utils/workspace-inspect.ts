import type { Storage } from "../storage/types.js";
import type { ReverseConnectManager } from "../reverse-connect-manager.js";
import { proxyToRemoteAuto, type ProxyResult } from "./remote-proxy.js";

/**
 * Read-only look at a workspace's checkout for Commander: list a directory,
 * read a text file. It exists so an executor Commander proposes is the
 * project's real command (its package.json scripts, its Makefile targets)
 * rather than a guess.
 *
 * The worker's read routes honour absolute paths (the conversation links
 * artifacts under /tmp); this does not. Commander reads untrusted text, so
 * what it can look at stays inside the checkout: the path is checked here,
 * before anything is sent.
 */
export interface WorkspaceInspectDeps {
  storage: Storage;
  reverseConnectManager?: ReverseConnectManager | null;
}

export interface WorkspaceInspectTarget {
  projectId: string;
  branch: string | null;
  /** Machine name or id; omitted = the project's primary machine. */
  remote?: string;
}

/** Most of a file the model is shown; the rest is cut with a note. */
export const MAX_FILE_CHARS = 6_000;
/** Most entries of one directory listed. */
export const MAX_DIR_ENTRIES = 200;

type Failure = { success: false; message: string };

/** A path inside the checkout, POSIX-style; "" is the root. */
export function workspaceRelativePath(input: string | undefined): { ok: true; path: string } | { ok: false; message: string } {
  // Checked on the path as it will be sent: dropping "." segments first, so
  // "./~/x" or "./C:/x" cannot turn into a path the worker reads verbatim.
  const parts = (input ?? "").trim().replace(/\\/g, "/").split("/").filter((part) => part !== "" && part !== ".");
  const path = parts.join("/");
  const rooted = (input ?? "").trim().replace(/\\/g, "/").startsWith("/");
  if (rooted || parts[0]?.startsWith("~") || /^[a-zA-Z]:/.test(path)) {
    return { ok: false, message: "Only paths relative to the workspace root can be read (no absolute or ~ paths)." };
  }
  if (parts.includes("..")) {
    return { ok: false, message: "The path must stay inside the workspace (no \"..\")." };
  }
  return { ok: true, path };
}

async function resolveMachine(deps: WorkspaceInspectDeps, target: WorkspaceInspectTarget) {
  const machines = await deps.storage.projectRemotes.getByProject(target.projectId);
  if (machines.length === 0) return { ok: false as const, message: "This project has no machine to read files from." };
  let machine = machines[0];
  if (target.remote) {
    const wanted = target.remote.toLowerCase();
    const match = machines.find((m) => m.remote_server_id === target.remote || m.server_name?.toLowerCase() === wanted);
    if (!match) {
      const linked = machines.map((m) => m.server_name || m.remote_server_id).join(", ");
      return { ok: false as const, message: `Machine "${target.remote}" is not linked to this project. Linked machines: ${linked}.` };
    }
    machine = match;
  }
  return { ok: true as const, machine, name: machine.server_name || machine.remote_server_id };
}

function query(remotePath: string, branch: string | null, extra: Record<string, string>): string {
  const params = new URLSearchParams({ path: remotePath, ...extra });
  if (branch) params.set("branch", branch);
  return params.toString();
}

function failure(result: ProxyResult, what: string, machine: string): Failure {
  // status 0: the request never got an answer from the worker.
  if (result.status === 0) {
    return { success: false, message: `${machine} is offline or not answering, so ${what} could not be read.` };
  }
  const error = result.data && typeof result.data === "object" ? (result.data as { error?: unknown }).error : undefined;
  return { success: false, message: typeof error === "string" ? `${error} (${what} on ${machine})` : `Could not read ${what} on ${machine}.` };
}

export async function listWorkspaceDir(
  deps: WorkspaceInspectDeps,
  target: WorkspaceInspectTarget & { dir?: string },
) {
  const relative = workspaceRelativePath(target.dir);
  if (!relative.ok) return { success: false as const, message: relative.message };
  const resolved = await resolveMachine(deps, target);
  if (!resolved.ok) return { success: false as const, message: resolved.message };

  const result = await proxyToRemoteAuto(
    resolved.machine.remote_server_id,
    "GET",
    `/api/path/browse?${query(resolved.machine.remote_path, target.branch, { relativePath: relative.path, hidden: "1" })}`,
    undefined,
    { reverseConnectManager: deps.reverseConnectManager ?? undefined },
  );
  const where = relative.path || "the workspace root";
  if (!result.ok) return failure(result, where, resolved.name);

  const items = (result.data as { items?: Array<{ name: string; type: "file" | "directory"; size?: number }> }).items ?? [];
  // .git is the repository's own bookkeeping, never a place a command lives.
  const entries = items
    .filter((item) => item.name !== ".git")
    .map((item) => (item.type === "directory" ? { name: `${item.name}/` } : { name: item.name, size: item.size }));
  return {
    success: true as const,
    dir: relative.path || ".",
    machine: resolved.name,
    entries: entries.slice(0, MAX_DIR_ENTRIES),
    ...(entries.length > MAX_DIR_ENTRIES ? { truncated: true, total: entries.length } : {}),
  };
}

export async function readWorkspaceFile(
  deps: WorkspaceInspectDeps,
  target: WorkspaceInspectTarget & { path: string },
) {
  const relative = workspaceRelativePath(target.path);
  if (!relative.ok) return { success: false as const, message: relative.message };
  if (!relative.path) return { success: false as const, message: "Give the path of a file. Use listProjectFiles to see what is there." };
  const resolved = await resolveMachine(deps, target);
  if (!resolved.ok) return { success: false as const, message: resolved.message };

  const result = await proxyToRemoteAuto(
    resolved.machine.remote_server_id,
    "GET",
    `/api/path/file-content?${query(resolved.machine.remote_path, target.branch, { filePath: relative.path })}`,
    undefined,
    { reverseConnectManager: deps.reverseConnectManager ?? undefined },
  );
  if (!result.ok) return failure(result, relative.path, resolved.name);

  const data = result.data as { binary?: boolean; tooLarge?: boolean; content?: string | null; size?: number };
  if (data.binary) return { success: false as const, message: `${relative.path} is a binary file.` };
  if (data.tooLarge || typeof data.content !== "string") {
    return { success: false as const, message: `${relative.path} is too large to read (${data.size ?? "?"} bytes).` };
  }
  const truncated = data.content.length > MAX_FILE_CHARS;
  return {
    success: true as const,
    path: relative.path,
    machine: resolved.name,
    content: truncated ? data.content.slice(0, MAX_FILE_CHARS) : data.content,
    ...(truncated ? { truncated: true, note: `Showing the first ${MAX_FILE_CHARS} of ${data.content.length} characters.` } : {}),
  };
}
