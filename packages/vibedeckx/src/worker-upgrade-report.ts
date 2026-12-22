/**
 * Validation of what a worker reports about its install mode and upgrade
 * progress (.dev/worker-auto-upgrade-design.md §3.2). The hub persists these
 * and shows them to the machine's owner, so everything is checked and
 * size-capped here instead of trusted: a worker is the user's own code, but a
 * buggy one must not be able to stuff a megabyte of error text into a row.
 */
import type {
  WorkerInstallMode,
  WorkerUpgradeReport,
  WorkerUpgradeStateName,
} from "./reverse-connect-types.js";

const INSTALL_MODES: readonly WorkerInstallMode[] = ["native-service", "docker", "manual"];

const UPGRADE_STATES: readonly WorkerUpgradeStateName[] = [
  "idle",
  "staging",
  "staged",
  "waiting-idle",
  "activating",
  "failed",
  "rolled-back",
];

const MAX_VERSION_LENGTH = 64;
const MAX_ERROR_LENGTH = 500;
const MAX_BAD_VERSIONS = 20;

export function parseInstallMode(raw: unknown): WorkerInstallMode | undefined {
  return typeof raw === "string" && (INSTALL_MODES as readonly string[]).includes(raw)
    ? (raw as WorkerInstallMode)
    : undefined;
}

function versionString(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.length > 0 && raw.length <= MAX_VERSION_LENGTH ? raw : undefined;
}

/** A well-formed copy of a reported upgrade state, or undefined when it is not one. */
const MAX_LOG_PATH_LENGTH = 1024;

export function sanitizeWorkerUpgradeReport(raw: unknown): WorkerUpgradeReport | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.state !== "string" || !(UPGRADE_STATES as readonly string[]).includes(value.state)) {
    return undefined;
  }
  const report: WorkerUpgradeReport = { state: value.state as WorkerUpgradeStateName };
  const targetVersion = versionString(value.targetVersion);
  if (targetVersion) report.targetVersion = targetVersion;
  if (typeof value.rolledBackAt === "number" && Number.isSafeInteger(value.rolledBackAt) && value.rolledBackAt > 0) {
    report.rolledBackAt = value.rolledBackAt;
  }
  if (typeof value.error === "string" && value.error.length > 0) {
    report.error = value.error.length > MAX_ERROR_LENGTH ? `${value.error.slice(0, MAX_ERROR_LENGTH - 1)}…` : value.error;
  }
  if (Array.isArray(value.badVersions)) {
    const bad = [...new Set(value.badVersions.map(versionString).filter((v): v is string => v !== undefined))];
    if (bad.length > 0) report.badVersions = bad.slice(-MAX_BAD_VERSIONS);
  }
  if (typeof value.logPath === "string" && value.logPath.length > 0 && value.logPath.length <= MAX_LOG_PATH_LENGTH) {
    report.logPath = value.logPath;
  }
  return report;
}

/** Install mode and upgrade report carried on a `status` / `machine_auth` frame. */
export function extractUpgradeReport(frame: { installMode?: unknown; upgrade?: unknown }): {
  installMode?: WorkerInstallMode;
  upgrade?: WorkerUpgradeReport;
} {
  return {
    installMode: parseInstallMode(frame.installMode),
    upgrade: sanitizeWorkerUpgradeReport(frame.upgrade),
  };
}
