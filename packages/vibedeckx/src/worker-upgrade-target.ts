/**
 * Which version a worker should run, per rollout ring
 * (.dev/worker-auto-upgrade-design.md §3.4, §3.6). npm publishing a version
 * does not push it to anyone:
 *
 *   canary ring (admin-flagged machines) → npm `vibedeckx` `latest` dist-tag
 *   stable ring (everyone else)          → the admin-confirmed `stableVersion`
 *
 * The hub's own version is deliberately not an input: production and staging
 * hubs are `pack.sh` builds of main whose package.json says 0.1.0.
 *
 * Everything here is pure; the dispatcher (worker-upgrade-dispatcher.ts) feeds
 * it the environment, the stored rollout settings and the cached npm latest.
 */
import type { NewWorkerRolloutEvent, Storage, UpgradeChannel } from "./storage/types.js";
import { compareVersionStrings } from "./update-check.js";

// ---------------------------------------------------------------------------
// Hub-wide rollout settings (global `settings` row, JSON)
// ---------------------------------------------------------------------------

export const WORKER_ROLLOUT_SETTING_KEY = "worker_rollout";

export interface WorkerRollout {
  /** The version admin confirmed for the stable ring. Unset = the stable ring gets nothing. */
  stableVersion?: string;
  /** Versions no machine is pushed to, whichever ring (an admin halt, or the auto-halt on rollback). */
  haltedVersions: string[];
  /** Reserved for staged rollout within the stable ring (`hash(serverId) % 100 < rolloutPercent`); not acted on in v1. */
  rolloutPercent?: number;
}

export const EMPTY_WORKER_ROLLOUT: WorkerRollout = { haltedVersions: [] };

export const isVersion = (v: unknown): v is string => typeof v === "string" && compareVersionStrings(v, v) === 0;

/** Tolerant parse of the stored blob: a malformed value is treated as "nothing confirmed, nothing halted". */
export function parseWorkerRollout(raw: string | undefined): WorkerRollout {
  if (!raw) return { ...EMPTY_WORKER_ROLLOUT, haltedVersions: [] };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ...EMPTY_WORKER_ROLLOUT, haltedVersions: [] };
  }
  if (typeof value !== "object" || value === null) return { ...EMPTY_WORKER_ROLLOUT, haltedVersions: [] };
  const record = value as Record<string, unknown>;
  const rollout: WorkerRollout = {
    haltedVersions: Array.isArray(record.haltedVersions) ? [...new Set(record.haltedVersions.filter(isVersion))] : [],
  };
  if (isVersion(record.stableVersion)) rollout.stableVersion = record.stableVersion;
  if (
    typeof record.rolloutPercent === "number" &&
    Number.isFinite(record.rolloutPercent) &&
    record.rolloutPercent >= 0 &&
    record.rolloutPercent <= 100
  ) {
    rollout.rolloutPercent = record.rolloutPercent;
  }
  return rollout;
}

export async function readWorkerRollout(storage: Pick<Storage, "settings">): Promise<WorkerRollout> {
  return parseWorkerRollout(await storage.settings.get(WORKER_ROLLOUT_SETTING_KEY));
}

/**
 * Atomic read-modify-write of the rollout settings, together with the events
 * `change` emits. `change` may throw to abort without writing either. Halting
 * a version also voids every user request for it, offline machines included:
 * unhalting must not bring an old click back. Callers
 * must re-dispatch policies afterwards (`WorkerUpgradeDispatcher.recomputeAndDispatch`).
 */
export async function updateWorkerRollout(
  storage: Pick<Storage, "workerRollout">,
  change: (current: WorkerRollout, emit: (event: NewWorkerRolloutEvent) => void) => WorkerRollout,
): Promise<WorkerRollout> {
  const raw = await storage.workerRollout.commit(WORKER_ROLLOUT_SETTING_KEY, (current) => {
    const events: NewWorkerRolloutEvent[] = [];
    const before = parseWorkerRollout(current);
    const next = parseWorkerRollout(JSON.stringify(change(before, (event) => events.push(event))));
    const dropRequestsFor = next.haltedVersions.filter((version) => !before.haltedVersions.includes(version));
    return { value: JSON.stringify(next), events, dropRequestsFor };
  });
  return parseWorkerRollout(raw);
}

// ---------------------------------------------------------------------------
// Hub environment
// ---------------------------------------------------------------------------

/** `off` switches every push off (staging hubs: their workers run `-staging` builds npm must not override). */
export const WORKER_UPGRADES_ENV = "VIBEDECKX_WORKER_UPGRADES";
/** Force one version on every ring (emergency use). */
export const WORKER_TARGET_VERSION_ENV = "VIBEDECKX_WORKER_TARGET_VERSION";

export interface WorkerUpgradeEnv {
  upgradesOff: boolean;
  overrideVersion?: string;
  /** Set when the override is present but not a version: it is ignored, loudly. */
  invalidOverride?: string;
}

export function readWorkerUpgradeEnv(env: NodeJS.ProcessEnv = process.env): WorkerUpgradeEnv {
  const upgradesOff = env[WORKER_UPGRADES_ENV]?.trim().toLowerCase() === "off";
  const override = env[WORKER_TARGET_VERSION_ENV]?.trim();
  if (!override) return { upgradesOff };
  const normalized = override.replace(/^v/, "");
  return isVersion(normalized) ? { upgradesOff, overrideVersion: normalized } : { upgradesOff, invalidOverride: override };
}

// ---------------------------------------------------------------------------
// Target resolution
// ---------------------------------------------------------------------------

export interface UpgradeTargetInput {
  env: WorkerUpgradeEnv;
  channel: UpgradeChannel;
  /** npm `latest` of `vibedeckx`, undefined while unknown. `next` is never an input. */
  npmLatest: string | undefined;
  rollout: WorkerRollout;
  /** The version the worker reported; undefined when it never did. */
  workerVersion: string | undefined;
}

export type UpgradeTargetSource = "override" | "canary" | "stable";

export type NoUpgradeReason =
  /** VIBEDECKX_WORKER_UPGRADES=off. */
  | "disabled"
  /** Stable ring with no confirmed stableVersion: nothing is pushed until admin confirms one. */
  | "no-stable-version"
  /** Canary ring while npm latest is unknown (first fetch pending or failing). */
  | "latest-unknown"
  /** The ring's version is halted. */
  | "halted"
  /** The worker already runs the target or something newer: never downgrade. */
  | "up-to-date"
  /** The worker's version is missing or not comparable, so "newer" cannot be judged. */
  | "worker-version-unknown";

export type UpgradeTarget =
  | { kind: "push"; version: string; source: UpgradeTargetSource }
  | { kind: "none"; reason: NoUpgradeReason; version?: string; source?: UpgradeTargetSource };

/** The version the ring wants, before per-worker checks; undefined + reason when it wants none. */
export function resolveRingVersion(
  input: Pick<UpgradeTargetInput, "env" | "channel" | "npmLatest" | "rollout">,
): { version: string; source: UpgradeTargetSource } | { reason: NoUpgradeReason } {
  if (input.env.upgradesOff) return { reason: "disabled" };
  if (input.env.overrideVersion) return { version: input.env.overrideVersion, source: "override" };
  if (input.channel === "canary") {
    return input.npmLatest && isVersion(input.npmLatest)
      ? { version: input.npmLatest, source: "canary" }
      : { reason: "latest-unknown" };
  }
  return input.rollout.stableVersion
    ? { version: input.rollout.stableVersion, source: "stable" }
    : { reason: "no-stable-version" };
}

export function resolveUpgradeTarget(input: UpgradeTargetInput): UpgradeTarget {
  const ring = resolveRingVersion(input);
  if ("reason" in ring) return { kind: "none", reason: ring.reason };
  const { version, source } = ring;
  // A halt beats everything, the override included: forcing a version that is
  // known bad is never what an operator means, and unhalting is one call.
  if (input.rollout.haltedVersions.includes(version)) return { kind: "none", reason: "halted", version, source };
  if (!input.workerVersion) return { kind: "none", reason: "worker-version-unknown", version, source };
  const cmp = compareVersionStrings(version, input.workerVersion);
  if (cmp === undefined) return { kind: "none", reason: "worker-version-unknown", version, source };
  if (cmp <= 0) return { kind: "none", reason: "up-to-date", version, source };
  return { kind: "push", version, source };
}
