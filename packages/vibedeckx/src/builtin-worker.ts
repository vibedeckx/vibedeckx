/**
 * Built-in worker: a solo hub runs its own projects through a regular
 * reverse-connect worker on the same machine instead of executing them
 * in-process. The hub never runs agents, executors or git for a project
 * itself — every project lives on a machine, and "This machine" is just the
 * one the hub starts for you.
 *
 * The worker is the stock `vibedeckx connect` command in a child process with
 * its own data dir (`<hub data dir>/builtin-worker`), so it gets the same
 * instance lock, identity pin, heartbeat and reconnect logic as any worker the
 * user installs by hand. The hub keeps the child's stdin open; the worker
 * treats stdin closing as a graceful-stop request, so a hub that dies without
 * cleaning up still takes the worker (and its agent processes) with it.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Storage } from "./storage/types.js";
import {
  CONNECT_TO_ENV,
  CONNECT_TOKEN_ENV,
  CONNECT_TOKEN_FILE_ENV,
  DATA_DIR_ENV,
  INSTALL_MODE_ENV,
  SUPERVISOR_ENV,
} from "./connect-config.js";
import { CONNECT_DAEMON_CHILD_ENV, CONNECT_DAEMON_TOKEN_ENV } from "./connect-daemon.js";

/** Hub `settings` key holding the built-in machine's `remote_servers.id`. */
export const BUILTIN_WORKER_SETTING = "builtin_worker_server_id";
/** `VIBEDECKX_SUPERVISOR` value the hub gives its built-in worker. */
export const BUILTIN_WORKER_SUPERVISOR = "vibedeckx-hub";
export const BUILTIN_WORKER_NAME = "This machine";

export function builtinWorkerDataDir(hubDataDir: string): string {
  return path.join(hubDataDir, "builtin-worker");
}

/** The built-in machine's remote server id, if this hub has one. */
export async function getBuiltinRemoteServerId(storage: Storage): Promise<string | undefined> {
  return storage.settings.get(BUILTIN_WORKER_SETTING);
}

/**
 * Make sure the solo tenant has a "This machine" remote server and return its
 * id. Recreated when the row is gone (a DB restored without it), so the setting
 * never points at nothing.
 */
export async function ensureBuiltinRemoteServer(storage: Storage): Promise<string> {
  const existingId = await storage.settings.get(BUILTIN_WORKER_SETTING);
  if (existingId && (await storage.remoteServers.getById(existingId))) return existingId;
  const created = await storage.remoteServers.create({ name: BUILTIN_WORKER_NAME });
  await storage.settings.set(BUILTIN_WORKER_SETTING, created.id);
  return created.id;
}

/**
 * Re-home projects created back when the hub executed projects itself
 * (`projects.path`): each becomes a project on the built-in machine at the same
 * directory. Idempotent — a project without `path` is left alone.
 */
export async function migrateLocalProjectsToBuiltin(storage: Storage, serverId: string): Promise<number> {
  let moved = 0;
  for (const project of await storage.projects.getAll()) {
    if (!project.path) continue;
    const linked = await storage.projectRemotes.getByProjectAndServer(project.id, serverId);
    // First in order: the directory used to be where the project ran, so the
    // built-in machine becomes its primary.
    if (!linked) {
      await storage.projectRemotes.add({
        project_id: project.id,
        remote_server_id: serverId,
        remote_path: project.path,
        sort_order: 0,
      });
    }
    await storage.projects.detachLocalPath(project.id, serverId);
    moved++;
  }
  return moved;
}

/** Environment for the worker child: the hub's own, minus anything that would point it elsewhere. */
export function builtinWorkerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...env };
  for (const key of [
    CONNECT_TO_ENV,
    CONNECT_TOKEN_ENV,
    CONNECT_TOKEN_FILE_ENV,
    DATA_DIR_ENV,
    INSTALL_MODE_ENV,
    CONNECT_DAEMON_CHILD_ENV,
    CONNECT_DAEMON_TOKEN_ENV,
  ]) {
    delete childEnv[key];
  }
  childEnv[SUPERVISOR_ENV] = BUILTIN_WORKER_SUPERVISOR;
  return childEnv;
}

export interface PreparedBuiltinWorker {
  serverId: string;
  dataDir: string;
  tokenFile: string;
}

/**
 * Everything that touches the hub's database, run before the hub builds its
 * server: startup services (workspace-binding heal, scheduler) and the first
 * requests must already see projects on the built-in machine, never the
 * half-migrated local ones.
 */
export async function prepareBuiltinWorker(
  storage: Storage,
  hubDataDir: string,
  log: (message: string) => void = defaultLog,
): Promise<PreparedBuiltinWorker> {
  const serverId = await ensureBuiltinRemoteServer(storage);
  const moved = await migrateLocalProjectsToBuiltin(storage, serverId);
  if (moved > 0) log(`moved ${moved} local project(s) onto ${BUILTIN_WORKER_NAME}`);

  const token = await storage.remoteServers.generateToken(serverId);
  if (!token) throw new Error("could not mint a connect token for the built-in worker");

  const dataDir = builtinWorkerDataDir(hubDataDir);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const tokenFile = path.join(dataDir, "hub-token");
  fs.writeFileSync(tokenFile, token, { mode: 0o600 });
  return { serverId, dataDir, tokenFile };
}

/** URL the worker dials: the address the hub actually listens on. */
export function builtinWorkerHubUrl(bindHost: string, port: number): string {
  let host: string;
  if (bindHost === "0.0.0.0" || bindHost === "localhost") host = "127.0.0.1";
  else if (bindHost === "::") host = "[::1]";
  else if (bindHost.includes(":")) host = `[${bindHost}]`;
  else host = bindHost;
  return `http://${host}:${port}`;
}

export function builtinWorkerArgs(
  entry: string,
  prepared: PreparedBuiltinWorker,
  hubUrl: string,
  logLevel?: string,
): string[] {
  const args = [
    entry,
    "connect",
    "--connect-to", hubUrl,
    "--token-file", prepared.tokenFile,
    "--data-dir", prepared.dataDir,
    "--port", "0",
    // The hub minted this token for its own machine, so it is authoritative
    // over the worker's identity pin: a recreated "This machine" row (hub DB
    // reset or restored) gets a new id, which would otherwise wedge the
    // worker on a pin mismatch with nothing in the UI to clear it.
    "--force",
  ];
  if (logLevel) args.push("--log-level", logLevel);
  return args;
}

export interface BuiltinWorkerOptions {
  prepared: PreparedBuiltinWorker;
  /** URL of the hub, from builtinWorkerHubUrl. */
  hubUrl: string;
  logLevel?: string;
  /** Entry script to run (`dist/bin.js`); defaults to the current process's. */
  entry?: string;
  log?: (message: string) => void;
}

export interface BuiltinWorkerHandle {
  serverId: string;
  stop(): Promise<void>;
}

const RESTART_BASE_MS = 1_000;
const RESTART_MAX_MS = 30_000;
/** A child that stayed up this long is considered healthy; the backoff resets. */
const HEALTHY_UPTIME_MS = 60_000;
const STOP_GRACE_MS = 4_000;

function defaultLog(message: string): void {
  console.log(`[builtin-worker] ${message}`);
}

export function startBuiltinWorker(options: BuiltinWorkerOptions): BuiltinWorkerHandle {
  const log = options.log ?? defaultLog;
  const { prepared } = options;
  const args = builtinWorkerArgs(options.entry ?? process.argv[1], prepared, options.hubUrl, options.logLevel);

  let child: ChildProcess | undefined;
  let stopping = false;
  let restartTimer: NodeJS.Timeout | undefined;
  let attempt = 0;

  const scheduleRestart = (reason: string, startedAt: number): void => {
    if (stopping) return;
    attempt = Date.now() - startedAt >= HEALTHY_UPTIME_MS ? 0 : attempt + 1;
    const delay = Math.min(RESTART_BASE_MS * 2 ** Math.max(0, attempt - 1), RESTART_MAX_MS);
    log(`${reason}; restarting in ${Math.round(delay / 1000)}s`);
    restartTimer = setTimeout(launch, delay);
    restartTimer.unref();
  };

  function launch(): void {
    const startedAt = Date.now();
    const proc = spawn(process.execPath, args, {
      env: builtinWorkerEnv(process.env),
      // stdin stays open as the liveness pipe; the worker logs to its own
      // data dir, so only stderr is surfaced here.
      stdio: ["pipe", "ignore", "pipe"],
      windowsHide: true,
    });
    child = proc;
    proc.stderr?.setEncoding("utf8");
    proc.stderr?.on("data", (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) log(line);
      }
    });
    // The pipe closing under us (worker exited) must not crash the hub.
    proc.stdin?.on("error", () => {});
    // A failed spawn emits no "exit": drop the handle here so stop() doesn't
    // wait on a process that never existed.
    proc.on("error", (err) => {
      if (child !== proc) return;
      child = undefined;
      scheduleRestart(`failed to start: ${err.message}`, startedAt);
    });
    proc.on("exit", (code, signal) => {
      if (child !== proc) return;
      child = undefined;
      scheduleRestart(`exited (${signal ?? `code ${code}`})`, startedAt);
    });
  }

  launch();
  log(`started (data dir ${prepared.dataDir})`);

  return {
    serverId: prepared.serverId,
    stop: async () => {
      stopping = true;
      if (restartTimer) clearTimeout(restartTimer);
      const proc = child;
      if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          proc.kill("SIGKILL");
        }, STOP_GRACE_MS);
        killTimer.unref();
        proc.once("exit", () => {
          clearTimeout(killTimer);
          resolve();
        });
        // Closing stdin is the one graceful-stop request. A second signal on
        // top would hit the worker's double-stop path and force-exit it in
        // the middle of cleanup.
        proc.stdin?.end();
      });
    },
  };
}
