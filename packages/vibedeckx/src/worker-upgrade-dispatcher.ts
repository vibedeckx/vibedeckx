/**
 * Hub side of the upgrade protocol (.dev/worker-auto-upgrade-design.md §3):
 * computes each machine's `upgrade_policy` and sends it to the workers it
 * concerns. Desired state, not commands — a worker that misses one gets the
 * current policy at its next handshake.
 *
 * Sent once after every handshake, and again when an input changes:
 *  - npm latest moves                      → canary ring (poller / page refresh)
 *  - stableVersion or haltedVersions move  → `recomputeAndDispatch()` (admin, or an auto-halt)
 *  - a machine changes ring                → `sendPolicy(id)` (admin)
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
  isVersion,
  readWorkerRollout,
  readWorkerUpgradeEnv,
  resolveUpgradeTarget,
  updateWorkerRollout,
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

/** The versions a report says the machine rolled back from. */
export function rolledBackVersions(report: WorkerUpgradeReport | undefined): string[] {
  const versions = new Set(report?.badVersions);
  if (report?.state === "rolled-back" && report.targetVersion) versions.add(report.targetVersion);
  return [...versions].filter(isVersion);
}

export type SendPolicyResult = "sent" | "unchanged" | "ineligible" | "offline" | "missing";

export interface WorkerUpgradeDispatcherDeps {
  storage: Pick<Storage, "remoteServers" | "settings" | "workerRollout">;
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
   * cleared), halt any version it newly rolled back from, and end the user's
   * request when the report shows its attempt rolled back. `before` is the row
   * as it was before this report.
   */
  async recordReport(
    serverId: string,
    before: Pick<RemoteServer, "name" | "worker_upgrade_state" | "upgrade_request"> | undefined,
    report: { installMode?: WorkerInstallMode; upgrade?: WorkerUpgradeReport },
  ): Promise<void> {
    // Before the report is stored: were it stored first and the halt then
    // failed, the next report would no longer look like a new rollback.
    await this.haltRolledBack(serverId, before, report.upgrade);
    await this.deps.storage.remoteServers.updateWorkerUpgradeReport(serverId, report);
    if (!before?.upgrade_request) return;
    // Read again: a halt may have voided it, and it must not be written back.
    const request = (await this.deps.storage.remoteServers.getById(serverId))?.upgrade_request;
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
   * Auto-halt (.dev/worker-auto-upgrade-design.md §3.6): one machine rolling
   * back from a version stops it everywhere. Only a rollback not seen before
   * counts — a worker keeps reporting its bad versions, and that must not
   * undo an admin's unhalt.
   */
  private async haltRolledBack(
    serverId: string,
    before: Pick<RemoteServer, "name" | "worker_upgrade_state"> | undefined,
    report: WorkerUpgradeReport | undefined,
  ): Promise<void> {
    const reported = rolledBackVersions(report);
    if (reported.length === 0) return;
    const history = await this.deps.storage.workerRollout.rollbacksOf(serverId);
    // The rollback the worker is reporting, when it says which one it is. The
    // version alone can't tell: a retry started on the machine (`connect
    // upgrade`) can fail again without any report in between.
    const dated = report?.state === "rolled-back" && report.rolledBackAt !== undefined ? report : undefined;
    // Versions without a date (other bad versions, builds predating the date):
    // new when the previous report lacks them. Without a previous report (an
    // older build connected in between and cleared it) the history decides.
    const known = before?.worker_upgrade_state
      ? rolledBackVersions(before.worker_upgrade_state)
      : history.map((rollback) => rollback.version);
    const fresh = reported.filter((version) =>
      version === dated?.targetVersion
        ? !history.some((r) => r.version === version && r.rolledBackAt === dated.rolledBackAt)
        : !known.includes(version));
    if (fresh.length === 0) return;

    const machine = { serverId, serverName: before?.name };
    const newlyHalted: string[] = [];
    await updateWorkerRollout(this.deps.storage, (current, emit) => {
      for (const version of fresh) {
        const about = report?.targetVersion === version ? report : undefined;
        emit({ kind: "rollback", version, ...machine, rolledBackAt: about?.rolledBackAt, detail: about?.error });
        if (current.haltedVersions.includes(version)) continue;
        newlyHalted.push(version);
        emit({ kind: "auto-halt", version, ...machine });
      }
      return { ...current, haltedVersions: [...current.haltedVersions, ...newlyHalted] };
    });
    for (const version of fresh) {
      console.warn(
        `[WorkerUpgrade] ${serverId} rolled back from ${version}: ` +
          (newlyHalted.includes(version) ? "halted it for every machine" : "already halted"),
      );
    }
    // As soon as the halt is stored, whatever happens to this machine's own
    // report next: the version counts as halted from here on, so no later
    // report would send this again. Not awaited, to not hold up this machine.
    if (newlyHalted.length > 0) void this.recomputeAndDispatch();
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
