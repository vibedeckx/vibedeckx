import fs from "node:fs";
import path from "node:path";
import {
  ATTEMPTS_NAME,
  BAD_VERSIONS_NAME,
  MAX_UNVERIFIED_STARTS,
  PRE_UPGRADE_BACKUP_BUILD_FILE as BACKUP_BUILD_FILE,
  ROLLBACK_RECORD_NAME,
  ROLLBACK_RESTORED_NAME,
  VERIFIED_MARKER,
  readCurrentVersion,
  readPreviousVersion,
  runtimeRoot,
  writeVerifiedMarker,
} from "./connect-runtime.js";
import { fsyncDirectory, writeFileAtomic } from "./utils/atomic-file.js";

/**
 * Automatic rollback of a runtime build that cannot start
 * (worker-auto-upgrade-design §6). Every remotely triggerable upgrade relies
 * on it: a worker whose new build does not come up must find its way back to
 * the old one without anyone at the machine.
 *
 *   <data-dir>/runtime/<build>/.verified   the build initialised once (§6.1)
 *   <data-dir>/runtime/attempts            "<build> <n>": starts of an unverified current
 *   <data-dir>/runtime/bad-versions        builds rolled back from, one per line
 *   <data-dir>/runtime/rollback            "<bad build> <restored build> <unix seconds> <db restored 1|0>"
 *   <data-dir>/backups/pre-upgrade/        database + connect/ as they were before
 *     ├── build                            the build this backup was taken for
 *     ├── data.sqlite[-wal]
 *     └── connect/
 *
 * Two implementations of the start guard, kept in lockstep: the POSIX
 * launcher (sh, renderLauncher in connect-runtime.ts) and guardRuntimeStart
 * below, which `connect supervise` runs on Windows before every worker start
 * (launcher.cmd would be unbearable). connect-rollback.test.ts runs the same
 * scenarios against both.
 */

export const PRE_UPGRADE_BACKUP_DIR = "pre-upgrade";
const DATABASE_NAME = "data.sqlite";
/** Small state that a new build may rewrite and the old one must get back. */
const STATE_DIRS = ["connect"] as const;
const BUILD_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+-]*$/;

export function preUpgradeBackupPath(dataDir: string): string {
  return path.join(dataDir, "backups", PRE_UPGRADE_BACKUP_DIR);
}

function readLine(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8").split("\n")[0]!.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The build this process runs from, when it was started through this data
 * dir's launcher (its VIBEDECKX_RUNTIME_DIR is runtime/<build>/). Undefined
 * for a development run, npx, or another data dir's runtime.
 */
export function runningRuntimeBuild(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const runtimeDir = env.VIBEDECKX_RUNTIME_DIR;
  if (!runtimeDir) return undefined;
  const root = realpathOrSelf(runtimeRoot(dataDir));
  const resolved = realpathOrSelf(path.resolve(runtimeDir));
  if (realpathOrSelf(path.dirname(resolved)) !== root) return undefined;
  const name = path.basename(resolved);
  return BUILD_PATTERN.test(name) ? name : undefined;
}

function realpathOrSelf(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return target;
  }
}

export function isRuntimeVerified(dataDir: string, build: string): boolean {
  return fs.existsSync(path.join(runtimeRoot(dataDir), build, VERIFIED_MARKER));
}

// ---------------------------------------------------------------------------
// Worker side: backup before the database opens, verified once initialised
// ---------------------------------------------------------------------------

export type PreUpgradeBackupResult =
  | { kind: "created"; dir: string; build: string }
  | { kind: "skipped"; reason: string };

/**
 * Snapshot the database and small state files before an unverified build
 * opens (and migrates) them (§6.4). The previous process has exited and this
 * one holds the instance lock, so nothing has the database open: copying
 * data.sqlite together with its -wal is a consistent snapshot without asking
 * SQLite. One backup only, for the build that is trying to start; a retry of
 * the same build keeps it — the database may be half-migrated by then.
 *
 * Throws on I/O failure, and the caller must then not open the database:
 * the start fails before any migration, and after enough failed starts the
 * guard rolls back to the old build with the database untouched.
 */
export function takePreUpgradeBackup(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): PreUpgradeBackupResult {
  const build = runningRuntimeBuild(dataDir, env);
  if (!build) return { kind: "skipped", reason: "not started from an installed runtime" };
  if (isRuntimeVerified(dataDir, build)) return { kind: "skipped", reason: "build already verified" };
  const previous = readPreviousVersion(dataDir);
  if (!previous || previous === build) return { kind: "skipped", reason: "no previous build to roll back to" };

  const dir = preUpgradeBackupPath(dataDir);
  if (readLine(path.join(dir, BACKUP_BUILD_FILE)) === build) {
    return { kind: "skipped", reason: "backup for this build already exists" };
  }

  // A backup then always holds the database, so a restore always means one.
  if (!fs.existsSync(path.join(dataDir, DATABASE_NAME))) return { kind: "skipped", reason: "no database yet" };

  const backups = path.dirname(dir);
  fs.mkdirSync(backups, { recursive: true });
  const staging = path.join(backups, `.${PRE_UPGRADE_BACKUP_DIR}-${process.pid}-${Date.now()}`);
  try {
    fs.mkdirSync(staging, { mode: 0o700 });
    for (const suffix of ["", "-wal"]) {
      const source = path.join(dataDir, `${DATABASE_NAME}${suffix}`);
      if (fs.existsSync(source)) copyDurably(source, path.join(staging, `${DATABASE_NAME}${suffix}`));
    }
    for (const name of STATE_DIRS) {
      const source = path.join(dataDir, name);
      if (fs.existsSync(source)) fs.cpSync(source, path.join(staging, name), { recursive: true });
    }
    // Last: a staging dir without it is not a backup.
    fs.writeFileSync(path.join(staging, BACKUP_BUILD_FILE), `${build}\n`);
    fsyncDirectory(staging);
    // A backup for another build is left from an upgrade that never got as
    // far as verifying or rolling back; this one supersedes it.
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(staging, dir);
    fsyncDirectory(backups);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return { kind: "created", dir, build };
}

function copyDurably(source: string, target: string): void {
  fs.copyFileSync(source, target);
  const fd = fs.openSync(target, "r+");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The build is up: storage opened, migrations done, HTTP listening (§6.1).
 * Reaching the hub is deliberately not required — a network outage must not
 * read as a broken build. Clears the start counter and drops the backup.
 */
export function markRuntimeVerified(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): { build: string; cleanupError?: string } | undefined {
  const build = runningRuntimeBuild(dataDir, env);
  if (!build) return undefined;
  // Throws: the caller must not serve without the marker.
  writeVerifiedMarker(dataDir, build);
  // From here on the build counts as verified; leftovers only cost disk.
  try {
    const attempts = path.join(runtimeRoot(dataDir), ATTEMPTS_NAME);
    if (readAttempts(dataDir)?.build === build) fs.rmSync(attempts, { force: true });
    fs.rmSync(preUpgradeBackupPath(dataDir), { recursive: true, force: true });
  } catch (error) {
    return { build, cleanupError: error instanceof Error ? error.message : String(error) };
  }
  return { build };
}

/**
 * Mark `build` verified on another process's behalf, once its start was seen
 * to get past initialisation (a release that predates the marker). Such a
 * release never drops a pre-upgrade backup either, so that goes here too.
 */
export function adoptVerifiedStart(dataDir: string, build: string): void {
  writeVerifiedMarker(dataDir, build);
  if (readAttempts(dataDir)?.build === build) fs.rmSync(path.join(runtimeRoot(dataDir), ATTEMPTS_NAME), { force: true });
  fs.rmSync(preUpgradeBackupPath(dataDir), { recursive: true, force: true });
}

function readAttempts(dataDir: string): { build: string; count: number } | undefined {
  const line = readLine(path.join(runtimeRoot(dataDir), ATTEMPTS_NAME));
  if (!line) return undefined;
  const [build, count] = line.split(/\s+/);
  if (!build || !BUILD_PATTERN.test(build)) return undefined;
  return { build, count: /^\d+$/.test(count ?? "") ? Number(count) : 0 };
}

// ---------------------------------------------------------------------------
// Bad builds and the rollback record (local state until the hub protocol
// carries them: auto-upgrade task 4)
// ---------------------------------------------------------------------------

export interface RollbackRecord {
  from: string;
  to: string;
  at: Date;
  /** Whether the pre-upgrade backup was put back (false: none for that build). */
  restoredDatabase: boolean;
}

export function readRollbackRecord(dataDir: string): RollbackRecord | undefined {
  const line = readLine(path.join(runtimeRoot(dataDir), ROLLBACK_RECORD_NAME));
  const [from, to, at, restored] = line?.split(/\s+/) ?? [];
  if (!from || !to || !BUILD_PATTERN.test(from) || !BUILD_PATTERN.test(to)) return undefined;
  return { from, to, at: new Date(Number(at) * 1000), restoredDatabase: restored === "1" };
}

/** Builds rolled back from, oldest first, without duplicates. */
export function readBadBuilds(dataDir: string): string[] {
  let contents: string;
  try {
    contents = fs.readFileSync(path.join(runtimeRoot(dataDir), BAD_VERSIONS_NAME), "utf8");
  } catch {
    return [];
  }
  const builds = contents.split("\n").map((line) => line.trim()).filter((line) => BUILD_PATTERN.test(line));
  return [...new Set(builds)];
}

export const buildVersion = (build: string): string => build.split("+")[0]!;

/** Release versions a worker must not upgrade to automatically again (§6.5). */
export function readBadVersions(dataDir: string): string[] {
  return [...new Set(readBadBuilds(dataDir).map(buildVersion))];
}

/** A manual upgrade to `version` is a deliberate retry: forget it was bad. */
export function clearBadVersion(dataDir: string, version: string): boolean {
  const builds = readBadBuilds(dataDir);
  const kept = builds.filter((build) => buildVersion(build) !== version);
  if (kept.length === builds.length) return false;
  const file = path.join(runtimeRoot(dataDir), BAD_VERSIONS_NAME);
  if (kept.length === 0) fs.rmSync(file, { force: true });
  else writeFileAtomic(file, `${kept.join("\n")}\n`);
  const record = readRollbackRecord(dataDir);
  if (record && buildVersion(record.from) === version) {
    fs.rmSync(path.join(runtimeRoot(dataDir), ROLLBACK_RECORD_NAME), { force: true });
  }
  return true;
}

// ---------------------------------------------------------------------------
// Start guard (Windows: `connect supervise`; POSIX: the launcher's sh twin)
// ---------------------------------------------------------------------------

export type RuntimeStartGuard =
  | { action: "none" }
  | { action: "verified"; build: string }
  | { action: "counted"; build: string; attempt: number }
  | { action: "rolled-back"; from: string; to: string; restoredDatabase: boolean };

/**
 * Run before every service start of the worker (§6.2). The current build
 * has a .verified marker: clear the counter. Otherwise count this start; a
 * build that already used MAX_UNVERIFIED_STARTS starts without verifying is
 * rolled back to `previous` (if there is one that is complete): restore the
 * pre-upgrade backup taken for it, record it as bad, switch `current`.
 *
 * Every step is idempotent, so a crash in the middle redoes the rest at the
 * next start (the counter is reset last).
 */
export function guardRuntimeStart(dataDir: string): RuntimeStartGuard {
  const root = runtimeRoot(dataDir);
  const current = readCurrentVersion(dataDir);
  if (!current || !isCompleteBuild(path.join(root, current))) return { action: "none" };
  if (isRuntimeVerified(dataDir, current)) {
    fs.rmSync(path.join(root, ATTEMPTS_NAME), { force: true });
    return { action: "verified", build: current };
  }
  const attempts = readAttempts(dataDir);
  const count = attempts?.build === current ? attempts.count : 0;
  const previous = readPreviousVersion(dataDir);
  if (
    count >= MAX_UNVERIFIED_STARTS &&
    previous &&
    previous !== current &&
    isCompleteBuild(path.join(root, previous))
  ) {
    const restoredDatabase = restorePreUpgradeBackup(dataDir, current);
    fs.appendFileSync(path.join(root, BAD_VERSIONS_NAME), `${current}\n`);
    writeFileAtomic(
      path.join(root, ROLLBACK_RECORD_NAME),
      `${current} ${previous} ${Math.floor(Date.now() / 1000)} ${restoredDatabase ? 1 : 0}\n`,
    );
    writeFileAtomic(path.join(root, "current"), `${previous}\n`);
    // `previous` is not swapped in the other direction: the bad build must
    // never become a rollback target.
    fs.rmSync(path.join(root, "previous"), { force: true });
    fs.rmSync(path.join(root, ATTEMPTS_NAME), { force: true });
    fs.rmSync(path.join(root, ROLLBACK_RESTORED_NAME), { force: true });
    return { action: "rolled-back", from: current, to: previous, restoredDatabase };
  }
  writeFileAtomic(path.join(root, ATTEMPTS_NAME), `${current} ${count + 1}\n`);
  return { action: "counted", build: current, attempt: count + 1 };
}

function isCompleteBuild(versionDir: string): boolean {
  const node = path.join(versionDir, process.platform === "win32" ? "node.exe" : "node");
  return fs.existsSync(node) && fs.existsSync(path.join(versionDir, "package", "dist", "bin.js"));
}

/**
 * Put the backup taken for `badBuild` back in place by rename (§6.4). The
 * dead build's -wal/-shm go first — a stale WAL replayed against the restored
 * file would corrupt it — and only while the main file is still to be moved,
 * so a redo after a crash never deletes the restored WAL. Returns whether a
 * database was restored.
 */
export function restorePreUpgradeBackup(dataDir: string, badBuild: string): boolean {
  const restoredMarker = path.join(runtimeRoot(dataDir), ROLLBACK_RESTORED_NAME);
  // A redo after an interrupted rollback: the backup is already back in place.
  const restoredBefore = readLine(restoredMarker) === badBuild;
  const dir = preUpgradeBackupPath(dataDir);
  if (readLine(path.join(dir, BACKUP_BUILD_FILE)) !== badBuild) return restoredBefore;
  // Recorded before the first move, so a redo knows even once the backup is
  // gone; the guard removes it when the rollback is complete.
  writeFileAtomic(restoredMarker, `${badBuild}\n`);
  const live = (name: string): string => path.join(dataDir, name);
  const saved = (name: string): string => path.join(dir, name);
  if (fs.existsSync(saved(DATABASE_NAME))) {
    fs.rmSync(live(`${DATABASE_NAME}-shm`), { force: true });
    fs.rmSync(live(`${DATABASE_NAME}-wal`), { force: true });
    fs.renameSync(saved(DATABASE_NAME), live(DATABASE_NAME));
  }
  if (fs.existsSync(saved(`${DATABASE_NAME}-wal`))) {
    fs.renameSync(saved(`${DATABASE_NAME}-wal`), live(`${DATABASE_NAME}-wal`));
  }
  for (const name of STATE_DIRS) {
    if (!fs.existsSync(saved(name))) continue;
    const aside = live(`${name}.rollback`);
    fs.rmSync(aside, { recursive: true, force: true });
    if (fs.existsSync(live(name))) fs.renameSync(live(name), aside);
    fs.renameSync(saved(name), live(name));
    fs.rmSync(aside, { recursive: true, force: true });
  }
  fs.rmSync(dir, { recursive: true, force: true });
  fsyncDirectory(dataDir);
  return true;
}
