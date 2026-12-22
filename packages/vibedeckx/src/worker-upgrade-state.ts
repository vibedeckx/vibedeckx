/**
 * Worker side of the upgrade protocol (.dev/worker-auto-upgrade-design.md
 * §3.2): what the worker reports to the hub about its install mode and
 * upgrade, and the last `upgrade_policy` the hub sent.
 *
 * It outlives any single tunnel connection (the connection supervisor
 * replaces clients), so the report survives reconnects and the current
 * client re-sends it whenever it changes. WorkerUpgradeReconciler acts on
 * the policies.
 */
import type {
  UpgradePolicyFrame,
  WorkerInstallMode,
  WorkerUpgradeReport,
} from "./reverse-connect-types.js";
import { buildVersion, readBadVersions, readRollbackRecord } from "./connect-rollback.js";

export class WorkerUpgradeState {
  private report: WorkerUpgradeReport;
  private policy: UpgradePolicyFrame | undefined;
  private reportListeners = new Set<() => void>();
  private policyListeners = new Set<(policy: UpgradePolicyFrame) => void>();

  constructor(
    readonly installMode: WorkerInstallMode,
    initial: WorkerUpgradeReport = { state: "idle" },
    /** Sent with every report so the hub's UI can say where to look after a failure. */
    private readonly logPath?: string,
  ) {
    this.report = initial;
  }

  current(): WorkerUpgradeReport {
    return this.logPath ? { ...this.report, logPath: this.logPath } : this.report;
  }

  /** Replace the report; the live tunnel re-sends it (as a `status` frame) when it changed. */
  set(report: WorkerUpgradeReport): void {
    if (JSON.stringify(report) === JSON.stringify(this.report)) return;
    this.report = report;
    for (const listener of [...this.reportListeners]) listener();
  }

  onReportChange(listener: () => void): () => void {
    this.reportListeners.add(listener);
    return () => this.reportListeners.delete(listener);
  }

  lastPolicy(): UpgradePolicyFrame | undefined {
    return this.policy;
  }

  receivePolicy(policy: UpgradePolicyFrame): void {
    this.policy = policy;
    for (const listener of [...this.policyListeners]) listener(policy);
  }

  onPolicy(listener: (policy: UpgradePolicyFrame) => void): () => void {
    this.policyListeners.add(listener);
    return () => this.policyListeners.delete(listener);
  }
}

/**
 * The report a worker starts with: "rolled-back" when the launcher rolled
 * back to the build now running (it reports the version that failed), "idle"
 * otherwise; with every version it rolled back from either way.
 */
export function initialUpgradeReport(dataDir: string, runningVersion: string): WorkerUpgradeReport {
  const badVersions = readBadVersions(dataDir);
  const record = readRollbackRecord(dataDir);
  const report: WorkerUpgradeReport =
    record && buildVersion(record.to) === runningVersion
      ? { state: "rolled-back", targetVersion: buildVersion(record.from) }
      : { state: "idle" };
  const at = record ? record.at.getTime() / 1000 : NaN;
  if (report.state === "rolled-back" && Number.isSafeInteger(at) && at > 0) report.rolledBackAt = at;
  if (badVersions.length > 0) report.badVersions = badVersions;
  return report;
}
