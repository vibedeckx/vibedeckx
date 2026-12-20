import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runConnectWorker } from "./connect-worker.js";

let dataDir: string;
let signalListeners: { SIGINT: Function[]; SIGTERM: Function[] };

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "vdx-worker-"));
  signalListeners = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
});

afterEach(() => {
  // runConnectWorker registers its shutdown handlers on the process.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    for (const listener of process.listeners(signal)) {
      if (!signalListeners[signal].includes(listener)) process.removeListener(signal, listener as () => void);
    }
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const sha = (file: string): string => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

describe("runConnectWorker", () => {
  it("does not open (or migrate) the database when the pre-upgrade backup fails", async () => {
    // Upgraded layout: unverified 1.1.0 is current, verified 1.0.0 is the rollback target.
    const runtime = path.join(dataDir, "runtime");
    for (const build of ["1.0.0+aaaa", "1.1.0+bbbb"]) fs.mkdirSync(path.join(runtime, build), { recursive: true });
    fs.writeFileSync(path.join(runtime, "1.0.0+aaaa", ".verified"), "x\n");
    fs.writeFileSync(path.join(runtime, "current"), "1.1.0+bbbb\n");
    fs.writeFileSync(path.join(runtime, "previous"), "1.0.0+aaaa\n");
    const dbPath = path.join(dataDir, "data.sqlite");
    const db = new Database(dbPath);
    db.exec("CREATE TABLE marker (x)");
    db.close();
    const before = sha(dbPath);
    // The backup cannot be written: backups/ is a file.
    fs.writeFileSync(path.join(dataDir, "backups"), "");

    await expect(
      runConnectWorker({
        dataDir,
        connectToFlag: "http://127.0.0.1:9",
        daemonChild: { isDaemonChild: false, token: undefined },
        force: false,
        env: {
          VIBEDECKX_SUPERVISOR: "systemd",
          VIBEDECKX_INSTALL_MODE: "native-service",
          VIBEDECKX_RUNTIME_DIR: path.join(runtime, "1.1.0+bbbb"),
        },
      }),
    ).rejects.toThrow();

    expect(sha(dbPath)).toBe(before);
    expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
    expect(fs.existsSync(path.join(runtime, "1.1.0+bbbb", ".verified"))).toBe(false);
  });
});
