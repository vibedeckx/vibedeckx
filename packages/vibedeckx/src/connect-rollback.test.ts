import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearBadVersion,
  guardRuntimeStart,
  markRuntimeVerified,
  preUpgradeBackupPath,
  readBadBuilds,
  readBadVersions,
  readRollbackRecord,
  restorePreUpgradeBackup,
  runningRuntimeBuild,
  takePreUpgradeBackup,
} from "./connect-rollback.js";
import {
  activateRuntime,
  installRuntime,
  launcherPath,
  readCurrentVersion,
  readPreviousVersion,
  runtimeRoot,
  stageRuntime,
  validateRuntimeSource,
  type RuntimeSource,
} from "./connect-runtime.js";
import { HeartbeatWriter } from "./connect-heartbeat.js";

let workDir: string;
let dataDir: string;

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vdx-rollback-"));
  dataDir = path.join(workDir, "data");
});

afterEach(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

function fakeRelease(version: string): RuntimeSource {
  const root = path.join(workDir, `pkg-${version}`);
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@vibedeckx/test", version }));
  fs.writeFileSync(path.join(root, "dist", "bin.js"), `// bin ${version}\n`);
  for (const nativeModule of ["better-sqlite3", "node-pty"]) {
    fs.mkdirSync(path.join(root, "node_modules", nativeModule), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", nativeModule, "index.js"), nativeModule);
  }
  const nodePath = path.join(root, "fake-node");
  fs.writeFileSync(nodePath, `#!/bin/sh\necho "runtime=$VIBEDECKX_RUNTIME_DIR"\n`);
  fs.chmodSync(nodePath, 0o755);
  return validateRuntimeSource(root, nodePath);
}

const root = (): string => runtimeRoot(dataDir);
const read = (...parts: string[]): string => fs.readFileSync(path.join(dataDir, ...parts), "utf8");
const write = (relative: string, contents: string): void => {
  fs.mkdirSync(path.dirname(path.join(dataDir, relative)), { recursive: true });
  fs.writeFileSync(path.join(dataDir, relative), contents);
};

/** Old build A (verified, previous) → new build B (current, never verified). */
function upgradedLayout(): { a: string; b: string } {
  const a = installRuntime(dataDir, fakeRelease("1.0.0")).buildId;
  fs.writeFileSync(path.join(root(), a, ".verified"), "x\n");
  const b = stageRuntime(dataDir, fakeRelease("1.1.0")).buildId;
  activateRuntime(dataDir, b);
  expect(readCurrentVersion(dataDir)).toBe(b);
  expect(readPreviousVersion(dataDir)).toBe(a);
  return { a, b };
}

/** What B's first start would have left: a backup of A's state, a migrated database. */
function backupThenMigrate(b: string): void {
  write("data.sqlite", "db-before");
  write("data.sqlite-wal", "wal-before");
  write("connect/config.json", "config-before");
  const env = { VIBEDECKX_RUNTIME_DIR: path.join(root(), b) };
  expect(takePreUpgradeBackup(dataDir, env).kind).toBe("created");
  write("data.sqlite", "db-migrated");
  write("data.sqlite-wal", "wal-migrated");
  write("data.sqlite-shm", "shm-migrated");
  write("connect/config.json", "config-migrated");
}

type Starter = (dataDir: string) => string;

/** One service start; returns the build it ran. */
const starters: Record<string, Starter> = {
  "POSIX launcher": (dir) => {
    const output = execFileSync(launcherPath(dir, "linux"), ["--service-env", "connect"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return path.basename(/runtime=(.*)/.exec(output)![1]!.trim());
  },
  "guardRuntimeStart (Windows supervise)": (dir) => {
    guardRuntimeStart(dir);
    return readCurrentVersion(dir)!;
  },
};

describe.each(Object.entries(starters))("start guard: %s", (_name, start) => {
  it("rolls an unverified build back after three starts, restoring the pre-upgrade backup", () => {
    const { a, b } = upgradedLayout();
    backupThenMigrate(b);

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect(start(dataDir)).toBe(b);
      expect(fs.readFileSync(path.join(root(), "attempts"), "utf8")).toBe(`${b} ${attempt}\n`);
    }
    expect(start(dataDir)).toBe(a);

    expect(readCurrentVersion(dataDir)).toBe(a);
    expect(readPreviousVersion(dataDir)).toBeUndefined();
    expect(fs.existsSync(path.join(root(), "attempts"))).toBe(false);
    expect(readBadBuilds(dataDir)).toEqual([b]);
    expect(readBadVersions(dataDir)).toEqual(["1.1.0"]);
    expect(readRollbackRecord(dataDir)).toMatchObject({ from: b, to: a, restoredDatabase: true });

    expect(read("data.sqlite")).toBe("db-before");
    expect(read("data.sqlite-wal")).toBe("wal-before");
    expect(fs.existsSync(path.join(dataDir, "data.sqlite-shm"))).toBe(false);
    expect(read("connect", "config.json")).toBe("config-before");
    expect(fs.existsSync(preUpgradeBackupPath(dataDir))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "connect.rollback"))).toBe(false);

    // The restored build is verified: further starts neither count nor move.
    expect(start(dataDir)).toBe(a);
    expect(start(dataDir)).toBe(a);
    expect(fs.existsSync(path.join(root(), "attempts"))).toBe(false);
  });

  it("remembers a database restored by an interrupted rollback when it redoes the rest", () => {
    const { a, b } = upgradedLayout();
    backupThenMigrate(b);
    for (let i = 0; i < 3; i += 1) start(dataDir);
    // The first rollback restored the backup, then died before the record and the switch.
    expect(restorePreUpgradeBackup(dataDir, b)).toBe(true);
    expect(fs.existsSync(preUpgradeBackupPath(dataDir))).toBe(false);

    expect(start(dataDir)).toBe(a);
    expect(readRollbackRecord(dataDir)).toMatchObject({ from: b, to: a, restoredDatabase: true });
    expect(read("data.sqlite")).toBe("db-before");
    expect(fs.existsSync(path.join(root(), "rollback-restored"))).toBe(false);
  });

  it("removes the dead build's WAL when the old database had none", () => {
    const { a, b } = upgradedLayout();
    write("data.sqlite", "db-before");
    expect(takePreUpgradeBackup(dataDir, { VIBEDECKX_RUNTIME_DIR: path.join(root(), b) }).kind).toBe("created");
    write("data.sqlite", "db-migrated");
    write("data.sqlite-wal", "wal-migrated");
    for (let i = 0; i < 3; i += 1) start(dataDir);
    expect(start(dataDir)).toBe(a);
    expect(read("data.sqlite")).toBe("db-before");
    expect(fs.existsSync(path.join(dataDir, "data.sqlite-wal"))).toBe(false);
  });

  it("leaves the database alone when the backup belongs to another build", () => {
    const { a, b } = upgradedLayout();
    backupThenMigrate(b);
    fs.writeFileSync(path.join(preUpgradeBackupPath(dataDir), "build"), "9.9.9+other\n");
    for (let i = 0; i < 3; i += 1) start(dataDir);
    expect(start(dataDir)).toBe(a);
    expect(read("data.sqlite")).toBe("db-migrated");
    expect(readRollbackRecord(dataDir)).toMatchObject({ from: b, to: a, restoredDatabase: false });
  });

  it("clears the counter once the build is verified", () => {
    const { b } = upgradedLayout();
    expect(start(dataDir)).toBe(b);
    expect(start(dataDir)).toBe(b);
    markRuntimeVerified(dataDir, { VIBEDECKX_RUNTIME_DIR: path.join(root(), b) });
    for (let i = 0; i < 5; i += 1) expect(start(dataDir)).toBe(b);
    expect(fs.existsSync(path.join(root(), "attempts"))).toBe(false);
  });

  it("restarts the count for a newly activated build", () => {
    const { b } = upgradedLayout();
    fs.writeFileSync(path.join(root(), "attempts"), "0.9.0+old 7\n");
    expect(start(dataDir)).toBe(b);
    expect(fs.readFileSync(path.join(root(), "attempts"), "utf8")).toBe(`${b} 1\n`);
  });

  it("keeps starting the build when there is nothing to roll back to", () => {
    const b = installRuntime(dataDir, fakeRelease("1.1.0")).buildId;
    for (let i = 0; i < 6; i += 1) expect(start(dataDir)).toBe(b);
    expect(readBadBuilds(dataDir)).toEqual([]);
  });

  it("does not roll back to an incomplete previous build", () => {
    const { a, b } = upgradedLayout();
    fs.rmSync(path.join(root(), a, "package", "dist", "bin.js"));
    for (let i = 0; i < 5; i += 1) expect(start(dataDir)).toBe(b);
  });
});

describe("POSIX launcher", () => {
  it("does not count CLI runs through the shim", () => {
    const { b } = upgradedLayout();
    for (let i = 0; i < 5; i += 1) execFileSync(launcherPath(dataDir), ["connect", "status"], { encoding: "utf8" });
    expect(fs.existsSync(path.join(root(), "attempts"))).toBe(false);
    expect(readCurrentVersion(dataDir)).toBe(b);
  });
});

describe("restorePreUpgradeBackup", () => {
  it("finishes a restore interrupted after the main file moved", () => {
    const { b } = upgradedLayout();
    backupThenMigrate(b);
    // Crash right after the first rename: the live WAL is gone, the saved one not yet moved.
    fs.rmSync(path.join(dataDir, "data.sqlite-wal"));
    fs.rmSync(path.join(dataDir, "data.sqlite-shm"));
    fs.renameSync(path.join(preUpgradeBackupPath(dataDir), "data.sqlite"), path.join(dataDir, "data.sqlite"));

    expect(restorePreUpgradeBackup(dataDir, b)).toBe(true);
    expect(read("data.sqlite")).toBe("db-before");
    expect(read("data.sqlite-wal")).toBe("wal-before");
    expect(read("connect", "config.json")).toBe("config-before");
    expect(fs.existsSync(preUpgradeBackupPath(dataDir))).toBe(false);
  });
});

describe("takePreUpgradeBackup", () => {
  const envFor = (build: string): NodeJS.ProcessEnv => ({ VIBEDECKX_RUNTIME_DIR: path.join(root(), build) });

  it("keeps the first backup across retries of the same build", () => {
    const { b } = upgradedLayout();
    write("data.sqlite", "db-before");
    expect(takePreUpgradeBackup(dataDir, envFor(b)).kind).toBe("created");
    write("data.sqlite", "half-migrated");
    expect(takePreUpgradeBackup(dataDir, envFor(b))).toMatchObject({ kind: "skipped" });
    expect(fs.readFileSync(path.join(preUpgradeBackupPath(dataDir), "data.sqlite"), "utf8")).toBe("db-before");
  });

  it("replaces a backup left for another build", () => {
    const { b } = upgradedLayout();
    write("backups/pre-upgrade/build", "0.1.0+gone\n");
    write("backups/pre-upgrade/data.sqlite", "ancient");
    write("data.sqlite", "db-before");
    expect(takePreUpgradeBackup(dataDir, envFor(b)).kind).toBe("created");
    expect(fs.readFileSync(path.join(preUpgradeBackupPath(dataDir), "data.sqlite"), "utf8")).toBe("db-before");
    expect(fs.readFileSync(path.join(preUpgradeBackupPath(dataDir), "build"), "utf8")).toBe(`${b}\n`);
  });

  it("skips a verified build, a build with no rollback target and a run outside the runtime", () => {
    const { a, b } = upgradedLayout();
    write("data.sqlite", "db");
    expect(takePreUpgradeBackup(dataDir, envFor(a))).toMatchObject({ kind: "skipped" });
    expect(takePreUpgradeBackup(dataDir, {})).toMatchObject({ kind: "skipped" });
    expect(takePreUpgradeBackup(dataDir, { VIBEDECKX_RUNTIME_DIR: path.join(workDir, "elsewhere", b) })).toMatchObject({
      kind: "skipped",
    });
    fs.rmSync(path.join(root(), "previous"));
    expect(takePreUpgradeBackup(dataDir, envFor(b))).toMatchObject({ kind: "skipped" });
    expect(fs.existsSync(preUpgradeBackupPath(dataDir))).toBe(false);
  });
});

describe("markRuntimeVerified", () => {
  it("marks the running build, clears its counter and drops the backup", () => {
    const { b } = upgradedLayout();
    backupThenMigrate(b);
    fs.writeFileSync(path.join(root(), "attempts"), `${b} 2\n`);
    expect(markRuntimeVerified(dataDir, { VIBEDECKX_RUNTIME_DIR: path.join(root(), b) })).toEqual({ build: b });
    expect(fs.existsSync(path.join(root(), b, ".verified"))).toBe(true);
    expect(fs.existsSync(path.join(root(), "attempts"))).toBe(false);
    expect(fs.existsSync(preUpgradeBackupPath(dataDir))).toBe(false);
  });

  it("throws when the marker cannot be written, so the worker does not serve unverified", () => {
    const { b } = upgradedLayout();
    fs.mkdirSync(path.join(root(), b, ".verified", "not-empty"), { recursive: true });
    expect(() => markRuntimeVerified(dataDir, { VIBEDECKX_RUNTIME_DIR: path.join(root(), b) })).toThrow();
  });

  it("only reports a failed cleanup once the marker is written", () => {
    const { b } = upgradedLayout();
    backupThenMigrate(b);
    const backups = path.dirname(preUpgradeBackupPath(dataDir));
    fs.chmodSync(backups, 0o500);
    try {
      const result = markRuntimeVerified(dataDir, { VIBEDECKX_RUNTIME_DIR: path.join(root(), b) });
      expect(result?.build).toBe(b);
      expect(result?.cleanupError).toBeTruthy();
      expect(fs.existsSync(path.join(root(), b, ".verified"))).toBe(true);
    } finally {
      fs.chmodSync(backups, 0o700);
    }
  });

  it("does nothing outside an installed runtime", () => {
    upgradedLayout();
    expect(markRuntimeVerified(dataDir, {})).toBeUndefined();
    expect(runningRuntimeBuild(dataDir, {})).toBeUndefined();
  });
});

describe("activateRuntime", () => {
  it("marks the build the worker runs as verified, unless the guard is counting it", () => {
    const a = installRuntime(dataDir, fakeRelease("1.0.0")).buildId;
    const heartbeat = new HeartbeatWriter({
      dataDir,
      version: "1.0.0",
      connectTo: "https://hub.example",
      installMode: "native-service",
      runtimeDir: path.join(root(), a),
    });
    heartbeat.start();
    try {
      fs.writeFileSync(path.join(root(), "attempts"), `${a} 1\n`);
      const b = stageRuntime(dataDir, fakeRelease("1.1.0")).buildId;
      activateRuntime(dataDir, b);
      expect(fs.existsSync(path.join(root(), a, ".verified"))).toBe(false);

      fs.rmSync(path.join(root(), "attempts"));
      const c = stageRuntime(dataDir, fakeRelease("1.2.0")).buildId;
      activateRuntime(dataDir, c);
      expect(fs.existsSync(path.join(root(), a, ".verified"))).toBe(true);
    } finally {
      heartbeat.stop();
    }
  });
});

describe("clearBadVersion", () => {
  it("forgets every build of the version and its rollback record", () => {
    fs.mkdirSync(root(), { recursive: true });
    fs.writeFileSync(path.join(root(), "bad-versions"), "1.1.0+aaa\n1.1.0+aaa\n1.2.0+bbb\n");
    fs.writeFileSync(path.join(root(), "rollback"), "1.1.0+aaa 1.0.0+ccc 1700000000\n");
    expect(readBadVersions(dataDir)).toEqual(["1.1.0", "1.2.0"]);
    expect(clearBadVersion(dataDir, "1.1.0")).toBe(true);
    expect(readBadVersions(dataDir)).toEqual(["1.2.0"]);
    expect(readRollbackRecord(dataDir)).toBeUndefined();
    expect(clearBadVersion(dataDir, "1.1.0")).toBe(false);
  });
});
