/**
 * Hub side of the upgrade protocol (.dev/worker-auto-upgrade-design.md §3):
 * computes each machine's `upgrade_policy` and sends it to the workers it
 * concerns. Desired state, not commands — a worker that misses one gets the
 * current policy at its next handshake.
 *
 * Sent once after every handshake, and again when an input changes:
 *  - npm latest moves                      → canary ring (poller / page refresh)
 *  - stableVersion or haltedVersions move  → `recomputeAndDispatch()` (admin, task 8)
 *  - a machine changes ring                → `sendPolicy(id)` (admin, task 8)
 *  - the user flips auto-update or clicks Update / Retry / Restart now → `sendPolicy(id)`
 *  - the worker reports a different install mode → `sendPolicy(id)`
 *
 * Only to workers that report SELF_UPGRADE_CAPABILITY and run as a native
 * service; nobody else gets the frame at all.
 */
import type { RemoteServer, Storage, UpgradeChannel, WorkerUpgradeRequest } from "./storage/types.js";
import type { StatusFrame, UpgradePolicyFrame, WorkerInstallMode, WorkerUpgradeReport } from "./reverse-connect-types.js";
import type { ReverseConnectManager } from "./reverse-connect-manager.js";
import { SELF_UPGRADE_CAPABILITY } from "./reverse-connect-capabilities.js";
import { extractUpgradeReport } from "./worker-upgrade-report.js";
import {
  readWorkerRollout,
  readWorkerUpgradeEnv,
  resolveUpgradeTarget,
  WORKER_TARGET_VERSION_ENV,
  type UpgradeTarget,
} from "./worker-upgrade-target.js";
import {
  getLatestWorkerVersion,
  onLatestWorkerVersionChange,
  startLatestWorkerVersionPoller,
} from "./worker-latest-version.js";

/** Whether this machine acts on upgrade policies at all. */
export function isSelfUpgradeEligible(
  server: Pick<RemoteServer, "worker_capabilities" | "worker_install_mode">,
): boolean {
  return (
    server.worker_install_mode === "native-service" &&
    server.worker_capabilities?.includes(SELF_UPGRADE_CAPABILITY) === true
  );
}

/**
 * The frame for one machine, given its resolved target. Pure.
 *
 * A user request counts only while it is for the current target: when the
 * target moves on, an old click neither allows the new version nor survives
 * to force-activate some later build.
 */
export function buildUpgradePolicy(
  server: Pick<RemoteServer, "auto_upgrade" | "upgrade_request" | "worker_upgrade_state">,
  target: UpgradeTarget,
): UpgradePolicyFrame {
  if (target.kind !== "push") return { type: "upgrade_policy", allowed: false };
  const request = server.upgrade_request?.targetVersion === target.version ? server.upgrade_request : undefined;
  const frame: UpgradePolicyFrame = {
    type: "upgrade_policy",
    targetVersion: target.version,
    allowed: server.auto_upgrade || request?.requestedAt !== undefined,
  };
  if (request?.requestedAt !== undefined) frame.requestedAt = request.requestedAt;
  if (request?.retry) frame.retry = true;
  // Restart now only means something for a build of this target that is ready
  // to activate; once that attempt ends (activated, rolled back, abandoned) the
  // click must not force-activate whatever is staged next.
  if (request?.activateRequestedAt !== undefined && isStagedFor(server.worker_upgrade_state, target.version)) {
    frame.activateRequestedAt = request.activateRequestedAt;
  }
  return frame;
}

function isStagedFor(state: RemoteServer["worker_upgrade_state"], version: string): boolean {
  return (state?.state === "staged" || state?.state === "waiting-idle") && state.targetVersion === version;
}

/**
 * Whether a stored user request is over because its target was withdrawn:
 * reached, halted, unconfirmed, switched off, or replaced by another version.
 * Transient unknowns (npm latest not fetched yet, an unreadable worker
 * version) keep it — they say nothing about the request.
 */
export function requestWithdrawn(request: WorkerUpgradeRequest, target: UpgradeTarget): boolean {
  if (target.kind === "push") return target.version !== request.targetVersion;
  return target.reason !== "latest-unknown" && target.reason !== "worker-version-unknown";
}

/**
 * Whether a new report ends the request's attempt: the worker just rolled
 * back from the requested version. Only the transition counts — a worker
 * keeps reporting "rolled-back" afterwards, and a Retry clicked in that state
 * must survive it.
 */
export function requestEndedByReport(
  request: WorkerUpgradeRequest,
  before: WorkerUpgradeReport | undefined,
  after: WorkerUpgradeReport | undefined,
): boolean {
  const rolledBackFrom = (r: WorkerUpgradeReport | undefined) =>
    r?.state === "rolled-back" && r.targetVersion === request.targetVersion;
  return rolledBackFrom(after) && !rolledBackFrom(before);
}

export type SendPolicyResult = "sent" | "unchanged" | "ineligible" | "offline" | "missing";

export interface WorkerUpgradeDispatcherDeps {
  storage: Pick<Storage, "remoteServers" | "settings">;
  manager: Pick<ReverseConnectManager, "sendControlFrame" | "connectedServerIds" | "isConnected">;
  env?: NodeJS.ProcessEnv;
  /** npm latest, non-blocking (defaults to the shared SWR cache). */
  getLatest?: () => string | undefined;
}

export class WorkerUpgradeDispatcher {
  /** Last frame sent per connection, so a recompute that changes nothing stays quiet. */
  private lastSent = new Map<string, string>();
  /** Per-server send chain: a policy computed earlier must never overtake a later one on the wire. */
  private chains = new Map<string, Promise<unknown>>();
  private warnedInvalidOverride = false;

  constructor(private readonly deps: WorkerUpgradeDispatcherDeps) {}

  private env() {
    const env = readWorkerUpgradeEnv(this.deps.env ?? process.env);
    if (env.invalidOverride !== undefined && !this.warnedInvalidOverride) {
      this.warnedInvalidOverride = true;
      console.warn(`[WorkerUpgrade] Ignoring ${WORKER_TARGET_VERSION_ENV}=${env.invalidOverride}: not a version`);
    }
    return env;
  }

  /** The version this machine's ring wants for it right now, with the reason when none. */
  async targetFor(server: Pick<RemoteServer, "upgrade_channel" | "worker_version">): Promise<UpgradeTarget> {
    return resolveUpgradeTarget({
      env: this.env(),
      channel: server.upgrade_channel,
      npmLatest: (this.deps.getLatest ?? getLatestWorkerVersion)(),
      rollout: await readWorkerRollout(this.deps.storage),
      workerVersion: server.worker_version,
    });
  }

  /**
   * Recompute and send one machine's policy. `force` sends even when it equals
   * the last frame (the handshake: a fresh connection has seen nothing yet).
   */
  sendPolicy(serverId: string, opts: { force?: boolean } = {}): Promise<SendPolicyResult> {
    const previous = this.chains.get(serverId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.sendPolicyNow(serverId, opts));
    const tracked = next.finally(() => {
      if (this.chains.get(serverId) === tracked) this.chains.delete(serverId);
    });
    this.chains.set(serverId, tracked);
    // The caller gets the stored promise itself: returning `next` instead would
    // leave `tracked` rejecting unobserved, and an unhandled rejection exits the hub.
    return tracked;
  }

  private async sendPolicyNow(serverId: string, opts: { force?: boolean }): Promise<SendPolicyResult> {
    if (!this.deps.manager.isConnected(serverId)) return "offline";
    const server = await this.deps.storage.remoteServers.getById(serverId);
    if (!server) return "missing";
    if (!isSelfUpgradeEligible(server)) return "ineligible";
    const target = await this.targetFor(server);
    if (server.upgrade_request && requestWithdrawn(server.upgrade_request, target)) {
      // Consumed, not just ignored: if the same version comes back (unhalted,
      // re-confirmed), the old click must not authorize it again.
      await this.deps.storage.remoteServers.setUpgradeRequest(serverId, null);
      server.upgrade_request = undefined;
    }
    const frame = buildUpgradePolicy(server, target);
    const serialized = JSON.stringify(frame);
    if (!opts.force && this.lastSent.get(serverId) === serialized) return "unchanged";
    if (!this.deps.manager.sendControlFrame(serverId, frame)) return "offline";
    this.lastSent.set(serverId, serialized);
    return "sent";
  }

  /**
   * Recompute every connected worker's policy and send the ones that changed —
   * the entry point after a rollout change (stableVersion, halts). `channel`
   * limits it to one ring. Resolves to the number of frames sent.
   */
  async recomputeAndDispatch(filter: { channel?: UpgradeChannel } = {}): Promise<number> {
    const results = await Promise.all(
      this.deps.manager.connectedServerIds().map(async (serverId) => {
        try {
          if (filter.channel !== undefined) {
            const server = await this.deps.storage.remoteServers.getById(serverId);
            if (!server || server.upgrade_channel !== filter.channel) return false;
          }
          return (await this.sendPolicy(serverId)) === "sent";
        } catch (err) {
          console.warn(`[WorkerUpgrade] Policy dispatch to ${serverId} failed:`, err);
          return false;
        }
      }),
    );
    return results.filter(Boolean).length;
  }

  /** A connection came or went: whatever was sent on the old one no longer counts. */
  forgetConnection(serverId: string): void {
    this.lastSent.delete(serverId);
  }

  /**
   * Store a worker's install mode and upgrade report (replacing both; absent =
   * cleared), and end the user's request when the report shows its attempt
   * rolled back. `before` is the row as it was before this report.
   */
  async recordReport(
    serverId: string,
    before: Pick<RemoteServer, "worker_upgrade_state" | "upgrade_request"> | undefined,
    report: { installMode?: WorkerInstallMode; upgrade?: WorkerUpgradeReport },
  ): Promise<void> {
    await this.deps.storage.remoteServers.updateWorkerUpgradeReport(serverId, report);
    const request = before?.upgrade_request;
    if (!request) return;
    if (requestEndedByReport(request, before?.worker_upgrade_state, report.upgrade)) {
      await this.deps.storage.remoteServers.setUpgradeRequest(serverId, null);
      return;
    }
    // Restart now confirmed one staged attempt. Once the worker is no longer
    // holding a staged build of the target (activating, restarted idle,
    // re-staging, failed), that attempt is over: drop the confirmation so a
    // later attempt at the same version waits for idle again. The Update /
    // Retry part of the request stays valid. A reconnect that still reports
    // the staged build keeps it.
    if (request.activateRequestedAt !== undefined && !isStagedFor(report.upgrade, request.targetVersion)) {
      const { activateRequestedAt: _consumed, ...rest } = request;
      await this.deps.storage.remoteServers.setUpgradeRequest(
        serverId,
        rest.requestedAt !== undefined ? rest : null,
      );
    }
  }

  /**
   * A post-handshake `status` frame: persist the install mode and upgrade
   * report it carries, then re-send the policy if that changed it. A frame
   * without either (a worker that predates them) is left alone rather than
   * clearing what the handshake recorded.
   */
  async handleStatusFrame(serverId: string, frame: StatusFrame): Promise<void> {
    if (frame.installMode === undefined && frame.upgrade === undefined) return;
    const before = await this.deps.storage.remoteServers.getById(serverId);
    if (!before) return;
    await this.recordReport(serverId, before, extractUpgradeReport(frame));
    // Auto-halt on a reported rollback belongs here (auto-upgrade task 8).
    // Unchanged policies are not re-sent, so this is quiet for most reports.
    await this.sendPolicy(serverId);
  }

  /**
   * Background duties of a hub: refresh npm latest hourly and re-dispatch the
   * canary ring whenever it moves (also when a page load's refresh sees it
   * first). Returns the stop function.
   */
  start(opts: { poll?: boolean } = {}): () => void {
    const unsubscribe = onLatestWorkerVersionChange((latest) => {
      void this.recomputeAndDispatch({ channel: "canary" }).then((sent) => {
        if (sent > 0) console.log(`[WorkerUpgrade] npm latest is ${latest}: sent ${sent} canary polic${sent === 1 ? "y" : "ies"}`);
      });
    });
    const stopPoller = opts.poll === false ? () => {} : startLatestWorkerVersionPoller();
    return () => {
      unsubscribe();
      stopPoller();
    };
  }
}
