import fs from "node:fs";
import path from "node:path";
import { createSqliteStorage, DatabaseTooNewError } from "./storage/sqlite.js";
import { markRuntimeVerified, takePreUpgradeBackup } from "./connect-rollback.js";
import { applyTestFailStart, readTestFailStart } from "./connect-test-fail-start.js";
import { createServer } from "./server.js";
import { ReverseConnectClient } from "./reverse-connect-client.js";
import { setupLogging, shutdownLogging } from "./logger.js";
import {
  claimDaemonState,
  daemonStatePath,
  inspectDaemonState,
  notifyDaemonParentError,
  notifyDaemonParentReady,
  removeDaemonStateIfOwned,
  type ConnectDaemonState,
} from "./connect-daemon.js";
import { preflightIdentityCheck } from "./connect-preflight.js";
import {
  clearRepinRequest,
  connectConfigDir,
  isRepinRequested,
  NOT_CONFIGURED_HINT,
  readToken,
  resolveConnectTo,
  resolveInstallMode,
  resolveSupervisor,
  resolveTokenSource,
  savedTokenPath,
  type TokenSource,
} from "./connect-config.js";
import { acquireInstanceLock, type InstanceLock } from "./connect-instance-lock.js";
import { HeartbeatWriter } from "./connect-heartbeat.js";
import { ConnectionSupervisor } from "./connect-supervisor.js";
import { processIdentitySupported } from "./process-identity.js";
import { SUPERVISOR_NAME as WINDOWS_SUPERVISOR } from "./connect-windows-supervise.js";
import { BUILTIN_WORKER_SUPERVISOR } from "./builtin-worker.js";
import { resetSystemdRestartBackoff, SYSTEMD_SUPERVISOR } from "./connect-service.js";
import { readPackageVersion } from "./utils/package-version.js";
import { redactErrorSecret } from "./secret-redaction.js";
import { initialUpgradeReport, WorkerUpgradeState } from "./worker-upgrade-state.js";
import { isActivityEvent, workerBusyReason, WorkerUpgradeReconciler } from "./worker-upgrade-reconciler.js";
import { EXIT_UPGRADE_RESTART } from "./connect-runtime.js";

export interface RunConnectWorkerOptions {
  dataDir: string;
  connectToFlag?: string;
  tokenFlag?: string;
  tokenFileFlag?: string;
  daemonChild: { isDaemonChild: boolean; token: string | undefined };
  force: boolean;
  port?: number;
  logLevel?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Run a reverse-connect worker in the foreground until SIGTERM/SIGINT.
 *
 * Ordering is the single-instance guarantee (worker-supervision-design §3.5):
 * the data-dir lock is taken before anything shared is touched — run state,
 * the database, the identity pin, the hub. A loser exits without side effects.
 */
export async function runConnectWorker(options: RunConnectWorkerOptions): Promise<void> {
  const env = options.env ?? process.env;
  const { dataDir } = options;
  const supervisor = resolveSupervisor(env);
  const installMode = resolveInstallMode(env);
  // Under a supervisor, stay alive through config/auth problems; when run by
  // hand, fail the first attempt loudly instead (nobody restarts us anyway).
  const failFast = supervisor === undefined;

  // Configuration errors surface before anything is touched. A missing hub URL
  // is fatal even under a supervisor: a restart loop on it never contacts the
  // hub, and the error says exactly what to do. A missing token is not — the
  // worker waits for the token file like it does after a rejected token.
  let tokenSource = resolveTokenSource({
    dataDir,
    flagToken: options.tokenFlag,
    flagTokenFile: options.tokenFileFlag,
    daemonChildToken: options.daemonChild.isDaemonChild ? options.daemonChild.token : undefined,
    env,
  });
  const connectTo = resolveConnectTo({ dataDir, flag: options.connectToFlag, env });
  if (!connectTo) throw new Error(`No hub URL configured. ${NOT_CONFIGURED_HINT}`);
  if (failFast && !tokenSource) {
    throw new Error(`No connect token configured. ${NOT_CONFIGURED_HINT}`);
  }
  const hubUrl = connectTo;

  // Token text to scrub from any error we print ("" = nothing to scrub).
  const secret = (): string => {
    if (tokenSource?.kind === "literal") return tokenSource.value;
    try {
      return tokenSource ? readToken(tokenSource) : "";
    } catch {
      return "";
    }
  };

  let lock: InstanceLock | undefined;
  let ownedState: ConnectDaemonState | undefined;
  let heartbeat: HeartbeatWriter | undefined;
  let storage: Awaited<ReturnType<typeof createSqliteStorage>> | undefined;
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  let connection: ConnectionSupervisor | undefined;
  let reconciler: WorkerUpgradeReconciler | undefined;
  let stopping = false;

  const closeResources = async (): Promise<unknown[]> => {
    const errors: unknown[] = [];
    const attempt = async (fn: () => unknown): Promise<void> => {
      try {
        await fn();
      } catch (error) {
        errors.push(error);
      }
    };
    await attempt(() => reconciler?.stop());
    await attempt(() => connection?.stop());
    await attempt(() => server?.close());
    await attempt(() => storage?.close());
    await attempt(() => heartbeat?.stop());
    await attempt(() => {
      if (ownedState) removeDaemonStateIfOwned(dataDir, ownedState);
      ownedState = undefined;
    });
    // Last: once released, another worker may take the data-dir.
    await attempt(() => lock?.release());
    await attempt(() => shutdownLogging());
    return errors;
  };

  // `exitCode` set: a controlled restart into an activated upgrade — exit
  // with it whatever happens, so the supervisor starts the new build.
  const cleanup = async (exitCode?: number): Promise<void> => {
    if (stopping) {
      if (exitCode !== undefined) return;
      console.log("\nForce exiting...");
      process.exit(1);
    }
    stopping = true;
    console.log(exitCode === undefined ? "\nShutting down..." : "\nRestarting into the new build...");
    if (exitCode !== undefined && supervisor === SYSTEMD_SUPERVISOR) resetSystemdRestartBackoff(dataDir);
    const forceExit = setTimeout(() => {
      console.log("Shutdown timed out, force exiting...");
      process.exit(exitCode ?? 1);
    }, 5000);
    forceExit.unref();
    const cleanupErrors = await closeResources();
    for (const error of cleanupErrors) {
      process.stderr.write(`Error during shutdown: ${redactErrorSecret(error, secret())}\n`);
    }
    process.exit(exitCode ?? (cleanupErrors.length === 0 ? 0 : 1));
  };
  // Registered before startup so a stop during a long wait (e.g. for config)
  // still releases the lock and run state cleanly.
  process.on("SIGINT", () => void cleanup());
  process.on("SIGTERM", () => void cleanup());
  // Windows has no SIGTERM: `connect supervise` asks for a graceful stop by
  // closing our stdin. A hub's built-in worker does the same on every
  // platform, which also covers the hub dying without a chance to signal us.
  if (supervisor === WINDOWS_SUPERVISOR || supervisor === BUILTIN_WORKER_SUPERVISOR) {
    // The pipe closing is a stop *request*, not a second Ctrl+C: when a stop
    // is already under way (e.g. the terminal's SIGINT reached this process
    // group before the parent closed the pipe), let that cleanup finish.
    const stopFromPipe = (): void => {
      if (!stopping) void cleanup();
    };
    process.stdin.on("end", stopFromPipe);
    process.stdin.on("error", stopFromPipe);
    process.stdin.resume();
  }

  try {
    lock = acquireInstanceLock(dataDir);
    ownedState = claimRunState(dataDir, hubUrl);

    setupLogging({
      dataDir,
      level: options.logLevel,
      requireFileLogging: options.daemonChild.isDaemonChild || supervisor !== undefined,
    });
    console.log(
      `Starting vibedeckx in reverse-connect mode${supervisor ? ` (supervised by ${supervisor})` : ""}...`,
    );

    heartbeat = new HeartbeatWriter({
      dataDir,
      version: readPackageVersion(),
      connectTo: hubUrl,
      supervisor,
      installMode,
    });
    heartbeat.start();

    if (!tokenSource) {
      // Supervised with no token anywhere: wait for the saved token file.
      fs.mkdirSync(connectConfigDir(dataDir), { recursive: true, mode: 0o700 });
      tokenSource = { kind: "file", path: savedTokenPath(dataDir), origin: "saved config" };
    }
    if (tokenSource.origin === "--token") {
      console.warn(
        "Warning: --token puts the token on the command line, visible in `ps`. " +
          "Prefer `vibedeckx connect setup` or --token-file.",
      );
    }

    // An unverified build (the first start after an upgrade) snapshots the
    // database before its migrations run, so a rollback can put it back
    // (worker-auto-upgrade-design §6.4). When a backup is needed and fails,
    // do not migrate: this start fails, the launcher counts it, and after
    // enough of them rolls back to the old build with the database untouched.
    const backup = takePreUpgradeBackup(dataDir, env);
    if (backup.kind === "created") console.log(`Backed up the database before first start of ${backup.build} to ${backup.dir}`);
    storage = await createSqliteStorage(path.join(dataDir, "data.sqlite"));
    const failStart = readTestFailStart(dataDir, readPackageVersion());
    if (failStart) applyTestFailStart(failStart, path.join(dataDir, "data.sqlite"));
    // Reverse-connect mode is inherently a remote-provider role: the inbound
    // server proxies requests through the tunnel into this instance, so the
    // path-based endpoints must be exposed. The UI is served by the upstream
    // server, never through the tunnel — run API-only so the lean npm install
    // (no dist/ui) works without downloading anything.
    server = await createServer({ storage, acceptRemote: true, uiRoot: null });
    // Localhost only; port 0 lets the OS pick.
    const { instance, port: localPort } = await server.startLocal(options.port ?? 0);
    console.log(`Local server running on 127.0.0.1:${localPort}`);
    // Storage open, migrations done, HTTP listening: this build works (§6.1).
    // Reaching the hub is not part of it — an outage must not roll back. The
    // marker must be on disk before the tunnel opens: a build that serves
    // users without it would later be "rolled back" over their new data.
    const verified = markRuntimeVerified(dataDir, env);
    if (verified?.cleanupError) {
      console.warn(`Could not remove the pre-upgrade backup: ${verified.cleanupError}`);
    }
    // The upstream server generates session titles and PATCHes them back;
    // generating here too would waste tokens and duplicate traces.
    instance.agentSessionManager.suppressTitleGeneration = true;

    const settings = storage.settings;
    const beat = heartbeat;
    // Reported to the hub on every handshake; outlives tunnel reconnects.
    const upgrade = new WorkerUpgradeState(
      installMode,
      initialUpgradeReport(dataDir, readPackageVersion()),
      path.join(dataDir, "logs", "vibedeckx.log"),
    );
    connection = new ConnectionSupervisor({
      tokenSource: tokenSource as TokenSource,
      readToken,
      preflight: (token, force) =>
        preflightIdentityCheck({ connectTo: hubUrl, token, settings, force }),
      createClient: (token, callbacks) =>
        new ReverseConnectClient(instance, hubUrl, token, localPort, callbacks, upgrade),
      onState: (state, detail, fix) => beat.setState(state, detail, fix),
      repinRequested: () => isRepinRequested(dataDir),
      clearRepinRequest: () => clearRepinRequest(dataDir),
      forceRepin: options.force,
      failFast,
    });
    // Acts on the hub's upgrade_policy (worker-auto-upgrade-design §5). Only
    // a supervised service install upgrades itself: the restart is an exit
    // that the service manager answers by starting the activated build.
    const drain = instance.workerDrain;
    if (drain) {
      const eventBus = instance.eventBus;
      reconciler = new WorkerUpgradeReconciler({
        dataDir,
        runningVersion: readPackageVersion(),
        state: upgrade,
        drain,
        env,
        supervised: supervisor !== undefined && supervisor !== BUILTIN_WORKER_SUPERVISOR,
        busyReason: () => workerBusyReason(instance),
        onActivityChange: (listener) => {
          const offEvents = eventBus.subscribe((event) => {
            if (isActivityEvent(event.type)) listener();
          });
          const offProcesses = instance.processManager.onProcessFinished(() => listener());
          return () => {
            offEvents();
            offProcesses();
          };
        },
        restart: () => void cleanup(EXIT_UPGRADE_RESTART),
      });
      reconciler.start();
    }
    await connection.start();
    if (options.daemonChild.isDaemonChild) notifyDaemonParentReady();
    console.log(`Connecting to ${hubUrl}...`);
  } catch (error) {
    const safeMessage = redactErrorSecret(error, secret());
    console.error(`Error starting vibedeckx connect: ${safeMessage}`);
    const cleanupErrors = await closeResources();
    if (options.daemonChild.isDaemonChild) notifyDaemonParentError(error);
    const cleanupMessages = cleanupErrors.map(
      (cleanupError) => `cleanup failed: ${redactErrorSecret(cleanupError, secret())}`,
    );
    const failure = new Error([safeMessage, ...cleanupMessages].join("; "));
    // The caller exits with it, so a service manager's log tells a database
    // from a newer build apart from a crash.
    if (error instanceof DatabaseTooNewError) Object.assign(failure, { exitCode: error.exitCode });
    throw failure;
  }

}

/**
 * Exit code for a worker whose start failed: the one the error carries (a
 * database from a newer build, §6.3), 1 otherwise.
 */
export function workerFailureExitCode(error: unknown): number {
  const exitCode = (error as { exitCode?: unknown } | null)?.exitCode;
  return typeof exitCode === "number" && Number.isInteger(exitCode) && exitCode > 0 ? exitCode : 1;
}

/**
 * Record which process holds the data-dir (for status/stop). Called with the
 * instance lock held, so any existing record is necessarily dead — except one
 * left by a pre-lock worker version, which is refused.
 */
function claimRunState(dataDir: string, connectTo: string): ConnectDaemonState | undefined {
  if (!processIdentitySupported()) return undefined;
  const inspection = inspectDaemonState(dataDir);
  if (inspection.kind === "running" && inspection.state.pid !== process.pid) {
    throw new Error(
      `Data directory ${dataDir} is in use by an older vibedeckx connect worker (PID ${inspection.state.pid}). ` +
        "Stop it first with `vibedeckx connect stop`.",
    );
  }
  if (inspection.kind !== "missing") {
    fs.rmSync(daemonStatePath(dataDir), { force: true });
  }
  return claimDaemonState(dataDir, connectTo, readPackageVersion());
}
