/**
 * Worker side of auto-upgrade (.dev/worker-auto-upgrade-design.md §2, §3.4,
 * §5): turn the hub's `upgrade_policy` into stage → wait for idle → drain →
 * activate → controlled restart, reporting each step through
 * WorkerUpgradeState.
 *
 * Driven only by policies, activity changes and its own timers — never by the
 * health check path (worker-supervision-design §3.6).
 *
 *   policy ──► staging ──► staged ──► (busy) waiting-idle ─┐
 *                 │  ▲                   ▲                  │ activity change / 60s
 *         failure ▼  │ backoff           └──────────────────┘
 *               failed                   idle (or Restart now)
 *                                          │
 *                                        drain ─► still idle? ─no─► waiting-idle
 *                                          │yes
 *                                        activating ─► activateRuntime ─► exit(75)
 */
import path from "node:path";
import { clearBadVersion, readBadVersions } from "./connect-rollback.js";
import {
  activateRuntime,
  discardStagedRuntime,
  readStagedVersion,
  runtimeRoot,
  verifyRuntimeVersion,
} from "./connect-runtime.js";
import { platformPackageName, resolveRelease, stageRelease } from "./connect-upgrade.js";
import type { UpgradePolicyFrame, WorkerUpgradeReport } from "./reverse-connect-types.js";
import { compareVersionStrings } from "./update-check.js";
import type { WorkerDrainGate } from "./worker-drain.js";
import type { WorkerUpgradeState } from "./worker-upgrade-state.js";

export const NO_SELF_UPGRADE_ENV = "VIBEDECKX_NO_SELF_UPGRADE";

const IDLE_CHECK_INTERVAL_MS = 60_000;
/** Debounce of activity events: a turn ending fires several in a row. */
const ACTIVITY_DEBOUNCE_MS = 1_000;
/** With the gate closed, how long requests already in flight get to show up as work. */
const DRAIN_SETTLE_MS = 2_000;
/** Lets the `activating` report reach the hub before the tunnel drops. */
const RESTART_DELAY_MS = 1_000;
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 60 * 60_000;

/** A staging failure retrying cannot fix: only a new policy or a click tries again. */
export class PermanentStageError extends Error {}

type Phase = "staging" | "staged" | "activating" | "failed";

interface Attempt {
  target: string;
  /** Bumped when the attempt is abandoned, so late async results are dropped. */
  generation: number;
  phase: Phase;
  buildId?: string;
  failures: number;
  retryTimer?: ReturnType<typeof setTimeout>;
}

export interface UpgradeReconcilerOptions {
  dataDir: string;
  runningVersion: string;
  state: WorkerUpgradeState;
  drain: WorkerDrainGate;
  /** Why restarting now would interrupt work, or null when the worker is idle. */
  busyReason: () => string | null;
  /** Subscribe to changes that may make the worker idle; returns the unsubscribe. */
  onActivityChange?: (listener: () => void) => () => void;
  /** Exit so the service manager starts the activated build. */
  restart: () => void;
  /**
   * Whether a supervisor restarts this process when it exits. Without one, an
   * upgrade exit would leave the machine offline, so nothing is attempted.
   */
  supervised: boolean;
  env?: NodeJS.ProcessEnv;
  /** Download and stage `version`; resolves with the staged build id. */
  stage?: (version: string) => Promise<string>;
  activate?: (buildId: string) => void;
  discard?: (buildId: string) => void;
  log?: (line: string) => void;
  idleCheckIntervalMs?: number;
  activityDebounceMs?: number;
  drainSettleMs?: number;
  restartDelayMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
}

export class WorkerUpgradeReconciler {
  private attempt: Attempt | undefined;
  private generation = 0;
  private policy: UpgradePolicyFrame | undefined;
  private lastRequestedAt: number | undefined;
  /** Stagings run one at a time: two would fight over runtime/staged. */
  private stagingChain: Promise<void> = Promise.resolve();
  private activating = false;
  private idleTimer: ReturnType<typeof setInterval> | undefined;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private unsubscribeActivity: (() => void) | undefined;
  private unsubscribePolicy: (() => void) | undefined;
  private stopped = false;
  private readonly log: (line: string) => void;
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly options: UpgradeReconcilerOptions) {
    this.log = options.log ?? ((line) => console.log(`[WorkerUpgrade] ${line}`));
    this.env = options.env ?? process.env;
  }

  start(): void {
    this.unsubscribePolicy = this.options.state.onPolicy((policy) => this.handlePolicy(policy));
    const last = this.options.state.lastPolicy();
    if (last) this.handlePolicy(last);
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribePolicy?.();
    this.stopIdleWatch();
    if (this.attempt?.retryTimer) clearTimeout(this.attempt.retryTimer);
  }

  /** For tests and logs. */
  phase(): Phase | undefined {
    return this.attempt?.phase;
  }

  handlePolicy(policy: UpgradePolicyFrame): void {
    if (this.stopped) return;
    this.policy = policy;
    const clicked = policy.requestedAt !== undefined && policy.requestedAt !== this.lastRequestedAt;
    this.lastRequestedAt = policy.requestedAt;
    const target = this.desiredTarget(policy);
    if (!target) {
      this.abandon("the hub no longer asks for it");
      return;
    }
    const attempt = this.attempt;
    if (attempt && attempt.target === target) {
      if (attempt.phase === "failed" && clicked) {
        // Update / Retry clicked again: try now instead of waiting out the backoff.
        if (attempt.retryTimer) clearTimeout(attempt.retryTimer);
        attempt.failures = 0;
        this.runStaging(attempt);
      } else if (attempt.phase === "staged") {
        // Restart now may have arrived.
        void this.tryActivate();
      }
      return;
    }
    if (attempt) this.abandon(`the target is now ${target}`);
    if (this.activating) return;
    const next: Attempt = { target, generation: ++this.generation, phase: "staging", failures: 0 };
    this.attempt = next;
    this.runStaging(next);
  }

  /** The version to upgrade to under `policy`, or undefined for "none". */
  private desiredTarget(policy: UpgradePolicyFrame): string | undefined {
    const target = policy.targetVersion;
    if (!target || !policy.allowed) return undefined;
    if (this.options.state.installMode !== "native-service" || !this.options.supervised) return undefined;
    // Only up, never down (§3.4).
    if ((compareVersionStrings(target, this.options.runningVersion) ?? 0) <= 0) return undefined;
    if (this.env[NO_SELF_UPGRADE_ENV] === "1") {
      this.abandon("self-upgrade is disabled on this machine");
      this.report({ state: "failed", targetVersion: target, error: `Disabled locally (${NO_SELF_UPGRADE_ENV}=1)` });
      return undefined;
    }
    if (readBadVersions(this.options.dataDir).includes(target)) {
      if (!policy.retry) return undefined;
      if (clearBadVersion(this.options.dataDir, target)) this.log(`${target} rolled back here before; retrying it as asked`);
    }
    return target;
  }

  private runStaging(attempt: Attempt): void {
    attempt.phase = "staging";
    attempt.retryTimer = undefined;
    this.report({ state: "staging", targetVersion: attempt.target });
    this.stagingChain = this.stagingChain.then(async () => {
      if (!this.isCurrent(attempt)) return;
      let buildId: string;
      try {
        buildId = await (this.options.stage ?? ((version) => this.defaultStage(version)))(attempt.target);
      } catch (error) {
        if (!this.isCurrent(attempt)) return;
        this.fail(attempt, error, !(error instanceof PermanentStageError));
        return;
      }
      if (!this.isCurrent(attempt)) {
        this.discard(buildId);
        return;
      }
      attempt.phase = "staged";
      attempt.buildId = buildId;
      attempt.failures = 0;
      this.log(`staged ${buildId}`);
      this.report({ state: "staged", targetVersion: attempt.target });
      this.startIdleWatch();
      await this.tryActivate();
    });
  }

  private fail(attempt: Attempt, error: unknown, retry: boolean): void {
    const message = error instanceof Error ? error.message : String(error);
    attempt.phase = "failed";
    attempt.failures += 1;
    this.stopIdleWatch();
    this.report({ state: "failed", targetVersion: attempt.target, error: message });
    if (!retry || this.stopped) {
      this.log(`upgrade to ${attempt.target} failed: ${message}`);
      return;
    }
    const base = this.options.retryBaseMs ?? RETRY_BASE_MS;
    const delay = Math.min(base * 2 ** (attempt.failures - 1), this.options.retryMaxMs ?? RETRY_MAX_MS);
    this.log(`upgrade to ${attempt.target} failed: ${message}; retrying in ${Math.round(delay / 1000)}s`);
    attempt.retryTimer = setTimeout(() => {
      if (this.isCurrent(attempt) && attempt.phase === "failed") this.runStaging(attempt);
    }, delay);
    attempt.retryTimer.unref?.();
  }

  private isCurrent(attempt: Attempt): boolean {
    return !this.stopped && this.attempt === attempt && attempt.generation === this.generation;
  }

  /** Restart now: activate a staged build of the target without waiting for idle. */
  private forced(attempt: Attempt): boolean {
    return this.policy?.activateRequestedAt !== undefined && this.policy.targetVersion === attempt.target;
  }

  /** Activate the staged build if the worker is idle (or the user forced it). */
  async tryActivate(): Promise<void> {
    const attempt = this.attempt;
    if (!attempt || attempt.phase !== "staged" || !attempt.buildId || this.activating || this.stopped) return;
    const forced = this.forced(attempt);
    const busy = forced ? null : this.options.busyReason();
    if (busy) {
      this.waitForIdle(attempt, busy);
      return;
    }
    // Drain (§5.3): close the gate, give requests already in flight time to
    // register as work, then look again.
    this.activating = true;
    this.options.drain.begin();
    await new Promise((resolve) => setTimeout(resolve, this.options.drainSettleMs ?? DRAIN_SETTLE_MS));
    const stillBusy = this.forced(attempt) ? null : this.options.busyReason();
    if (!this.isCurrent(attempt) || attempt.phase !== "staged" || stillBusy) {
      this.options.drain.end();
      this.activating = false;
      if (stillBusy && this.isCurrent(attempt)) this.waitForIdle(attempt, stillBusy);
      // A policy that arrived during the drain abandoned this attempt but
      // could not start its own while the gate was held: act on it now (the
      // hub does not re-send an unchanged policy).
      else if (!this.attempt && this.policy && !this.stopped) this.handlePolicy(this.policy);
      return;
    }
    attempt.phase = "activating";
    this.stopIdleWatch();
    this.report({ state: "activating", targetVersion: attempt.target });
    try {
      (this.options.activate ?? ((buildId) => activateRuntime(this.options.dataDir, buildId, this.env, { keepPreviousWhenUnknown: true })))(
        attempt.buildId,
      );
    } catch (error) {
      this.options.drain.end();
      this.activating = false;
      this.fail(attempt, new Error(`Could not switch to the new build: ${error instanceof Error ? error.message : error}`), true);
      return;
    }
    this.log(`activated ${attempt.buildId}${forced ? " (Restart now)" : ""}; restarting`);
    // The gate stays closed: this process is going away.
    const timer = setTimeout(() => this.options.restart(), this.options.restartDelayMs ?? RESTART_DELAY_MS);
    timer.unref?.();
  }

  private waitForIdle(attempt: Attempt, reason: string): void {
    if (this.options.state.current().state !== "waiting-idle") this.log(`update to ${attempt.target} is ready; waiting: ${reason}`);
    this.report({ state: "waiting-idle", targetVersion: attempt.target });
    this.startIdleWatch();
  }

  private startIdleWatch(): void {
    if (!this.idleTimer) {
      this.idleTimer = setInterval(() => void this.tryActivate(), this.options.idleCheckIntervalMs ?? IDLE_CHECK_INTERVAL_MS);
      this.idleTimer.unref?.();
    }
    if (!this.unsubscribeActivity && this.options.onActivityChange) {
      this.unsubscribeActivity = this.options.onActivityChange(() => {
        if (this.debounceTimer) clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => {
          this.debounceTimer = undefined;
          void this.tryActivate();
        }, this.options.activityDebounceMs ?? ACTIVITY_DEBOUNCE_MS);
        this.debounceTimer.unref?.();
      });
    }
  }

  private stopIdleWatch(): void {
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = undefined;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = undefined;
    this.unsubscribeActivity?.();
    this.unsubscribeActivity = undefined;
  }

  /** Drop the current attempt (target withdrawn or replaced) and its staged build. */
  private abandon(why: string): void {
    const attempt = this.attempt;
    if (!attempt || attempt.phase === "activating") return;
    this.log(`abandoning the upgrade to ${attempt.target}: ${why}`);
    this.generation += 1;
    this.attempt = undefined;
    if (attempt.retryTimer) clearTimeout(attempt.retryTimer);
    this.stopIdleWatch();
    if (attempt.buildId) this.discard(attempt.buildId);
    this.report({ state: "idle" });
  }

  private discard(buildId: string): void {
    try {
      (this.options.discard ?? ((id) => discardStagedRuntime(this.options.dataDir, id, this.env)))(buildId);
    } catch (error) {
      this.log(`could not remove staged build ${buildId}: ${error instanceof Error ? error.message : error}`);
    }
  }

  /** Report with the machine's bad versions always attached (§3.2). */
  private report(report: WorkerUpgradeReport): void {
    const badVersions = readBadVersions(this.options.dataDir);
    this.options.state.set(badVersions.length > 0 ? { ...report, badVersions } : report);
  }

  /** npm: the platform package's `version`, reusing an intact staged copy from before a restart. */
  private async defaultStage(version: string): Promise<string> {
    const { dataDir } = this.options;
    const staged = readStagedVersion(dataDir);
    if (staged && staged.split("+")[0] === version && verifyRuntimeVersion(path.join(runtimeRoot(dataDir), staged))) {
      return staged;
    }
    const packageName = platformPackageName();
    const release = await resolveRelease(packageName, version);
    try {
      const result = await stageRelease({ dataDir, release, env: this.env, log: this.log });
      return result.buildId;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Retrying cannot change the installed Node.
      if (/ needs Node /.test(message)) throw new PermanentStageError(message);
      throw error;
    }
  }
}

/** What a worker's idleness is read from (§5.1); the Fastify instance in production. */
export interface WorkerActivitySources {
  agentSessionManager: { getRunningResidentProcesses(): unknown[] };
  processManager: { getRunningProcessIds(): string[] };
  agentCliFlows?: { anyLive(): boolean };
}

/**
 * Why restarting now would lose work, or null when idle (§5.1):
 *  - an agent session mid-turn (an idle resident process is fine to kill: it
 *    comes back dormant and wakes on the next message);
 *  - any executor process — dev server, PTY terminal, prompt executor,
 *    scheduled run — since none of them survive a restart;
 *  - an agent install or sign-in in progress.
 */
export function workerBusyReason(sources: WorkerActivitySources): string | null {
  const turns = sources.agentSessionManager.getRunningResidentProcesses().length;
  if (turns > 0) return `${turns} agent session${turns === 1 ? " is" : "s are"} mid-turn`;
  const processes = sources.processManager.getRunningProcessIds().length;
  if (processes > 0) return `${processes} executor or terminal process${processes === 1 ? " is" : "es are"} running`;
  if (sources.agentCliFlows?.anyLive()) return "an agent install or sign-in is in progress";
  return null;
}

/** Event types after which the worker may have become idle. */
export function isActivityEvent(type: string): boolean {
  return type.startsWith("session:") || type.startsWith("executor:") || type.startsWith("terminal:");
}
