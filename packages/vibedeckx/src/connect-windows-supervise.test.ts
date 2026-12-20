import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EXIT_UPGRADE_RESTART } from "./connect-runtime.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearStopMarker,
  nextBackoffMs,
  parseLogonId,
  resolveWorkerCommand,
  runSupervise,
  sendSuperviseCommand,
  stopMarkerActive,
  supervisePipePath,
  writeStopMarker,
  type WorkerCommand,
} from "./connect-windows-supervise.js";

let dataDir: string;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "vdx-supervise-"));
});

afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/**
 * A stand-in worker. It appends "start" to events.log, exits at once while
 * `exit-next` exists (consuming it), and otherwise runs until stdin closes
 * ("eof") — unless `ignore-eof` exists.
 */
function fakeWorker(): WorkerCommand {
  const script = path.join(dataDir, "fake-worker.cjs");
  fs.writeFileSync(
    script,
    `
const fs = require("fs"), path = require("path");
const dir = ${JSON.stringify(dataDir)};
const log = (line) => fs.appendFileSync(path.join(dir, "events.log"), line + "\\n");
log("start " + process.pid + " " + (process.env.VIBEDECKX_SUPERVISOR || ""));
const exitNext = path.join(dir, "exit-next");
if (fs.existsSync(exitNext)) { const code = Number(fs.readFileSync(exitNext, "utf8") || 0); fs.unlinkSync(exitNext); log("exit"); process.exit(code); }
if (fs.existsSync(path.join(dir, "ignore-eof"))) { process.stdin.resume(); setInterval(() => {}, 1000); }
else { process.stdin.on("end", () => { log("eof"); process.exit(0); }); process.stdin.resume(); }
`,
  );
  return { command: process.execPath, args: [script] };
}

function events(): string[] {
  try {
    return fs.readFileSync(path.join(dataDir, "events.log"), "utf8").trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

async function waitFor<T>(probe: () => T | undefined | false, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("stop marker", () => {
  const session = { bootTimeMs: 1_000_000, logonId: "S-1-5-5-0-1111" };

  it("holds for the boot it was written in and lapses on another", () => {
    expect(stopMarkerActive(dataDir, session)).toBe(false);
    writeStopMarker(dataDir, session);
    expect(stopMarkerActive(dataDir, { ...session, bootTimeMs: 1_000_000 + 30_000 })).toBe(true);
    expect(stopMarkerActive(dataDir, { ...session, bootTimeMs: 1_000_000 + 60 * 60_000 })).toBe(false);
    clearStopMarker(dataDir);
    expect(stopMarkerActive(dataDir, session)).toBe(false);
  });

  it("lapses with a new logon session even when the boot time survives (Fast Startup)", () => {
    writeStopMarker(dataDir, session);
    expect(stopMarkerActive(dataDir, { ...session, logonId: "S-1-5-5-0-2222" })).toBe(false);
    // Unknown on either side: fall back to the boot time.
    expect(stopMarkerActive(dataDir, { bootTimeMs: session.bootTimeMs })).toBe(true);
  });

  it("finds the logon SID in whoami /logonid output", () => {
    expect(parseLogonId("S-1-5-5-0-6187241\r\n")).toBe("S-1-5-5-0-6187241");
    expect(parseLogonId("ERROR: Access is denied.")).toBeUndefined();
  });
});

describe("nextBackoffMs", () => {
  it("doubles from 1 s and caps at 30 s", () => {
    expect([0, 1, 2, 3, 4, 5, 10].map(nextBackoffMs)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });
});

describe("resolveWorkerCommand", () => {
  it("runs the build named by runtime/current", () => {
    const versionDir = path.join(dataDir, "runtime", "1.2.3+abc");
    fs.mkdirSync(path.join(versionDir, "package", "dist"), { recursive: true });
    fs.writeFileSync(path.join(versionDir, process.platform === "win32" ? "node.exe" : "node"), "");
    fs.writeFileSync(path.join(versionDir, "package", "dist", "bin.js"), "");
    fs.writeFileSync(path.join(dataDir, "runtime", "current"), "1.2.3+abc\n");
    const resolved = resolveWorkerCommand(dataDir, "/unused/entry.js");
    expect(resolved.runtimeDir).toBe(versionDir);
    expect(resolved.args).toEqual([path.join(versionDir, "package", "dist", "bin.js"), "connect", "--data-dir", dataDir]);
  });

  it("falls back to this process outside an installed runtime", () => {
    expect(resolveWorkerCommand(dataDir, "/dev/entry.js")).toEqual({
      command: process.execPath,
      args: ["/dev/entry.js", "connect", "--data-dir", dataDir],
    });
  });
});

describe("supervisePipePath", () => {
  it("is a named pipe on Windows, stable per data-dir", () => {
    const pipe = supervisePipePath("C:\\Users\\me\\.vibedeckx", "win32");
    expect(pipe).toMatch(/^\\\\\.\\pipe\\vibedeckx-supervise-[0-9a-f]{16}$/);
    expect(supervisePipePath("C:\\Users\\me\\.vibedeckx", "win32")).toBe(pipe);
    expect(supervisePipePath("C:\\Users\\me\\other", "win32")).not.toBe(pipe);
  });
});

describe("runSupervise", () => {
  it("restarts the worker after any exit and stops it gracefully on quit", async () => {
    fs.writeFileSync(path.join(dataDir, "exit-next"), "");
    const supervised = runSupervise({ dataDir, resolveWorker: fakeWorker, backoff: () => 50 });

    // First run exits 0 at once; the supervisor starts it again.
    await waitFor(() => events().filter((line) => line.startsWith("start")).length >= 2);
    expect(events()[0]).toMatch(/^start \d+ task-scheduler$/);
    expect(events()).toContain("exit");

    const ping = JSON.parse((await sendSuperviseCommand(dataDir, "ping")) ?? "{}");
    expect(ping.pid).toBe(process.pid);
    expect(typeof ping.workerPid).toBe("number");

    expect(await sendSuperviseCommand(dataDir, "quit")).toBe("ok");
    expect(await supervised).toBe(0);
    // Graceful: the worker saw its stdin close, and was not restarted.
    expect(events().at(-1)).toBe("eof");
    expect(await sendSuperviseCommand(dataDir, "ping")).toBeUndefined();
  });

  it("restarts at once, without backoff, after an upgrade exit", async () => {
    fs.writeFileSync(path.join(dataDir, "exit-next"), String(EXIT_UPGRADE_RESTART));
    // A crash would wait a minute; the upgrade exit must not.
    const supervised = runSupervise({ dataDir, resolveWorker: fakeWorker, backoff: () => 60_000 });
    await waitFor(() => events().filter((line) => line.startsWith("start")).length >= 2, 5_000);
    expect(await sendSuperviseCommand(dataDir, "quit")).toBe("ok");
    expect(await supervised).toBe(0);
  });

  it("does not start the worker while the rollback guard fails, and starts it once the guard succeeds", async () => {
    // An unverified current build whose counter cannot be written: the guard throws.
    const build = "1.1.0+bbbb";
    const buildDir = path.join(dataDir, "runtime", build);
    fs.mkdirSync(path.join(buildDir, "package", "dist"), { recursive: true });
    fs.writeFileSync(path.join(buildDir, process.platform === "win32" ? "node.exe" : "node"), "");
    fs.writeFileSync(path.join(buildDir, "package", "dist", "bin.js"), "");
    fs.writeFileSync(path.join(dataDir, "runtime", "current"), `${build}\n`);
    const blocker = path.join(dataDir, "runtime", "attempts");
    fs.mkdirSync(path.join(blocker, "not-empty"), { recursive: true });

    const supervised = runSupervise({ dataDir, resolveWorker: fakeWorker, backoff: () => 50 });
    const log = (): string => {
      try {
        return fs.readFileSync(path.join(dataDir, "logs", "supervise.log"), "utf8");
      } catch {
        return "";
      }
    };
    await waitFor(() => (log().match(/rollback guard failed/g) ?? []).length >= 2);
    expect(log()).toMatch(/not starting the worker/);
    expect(events()).toEqual([]);

    fs.rmSync(blocker, { recursive: true });
    await waitFor(() => events().some((line) => line.startsWith("start")));
    expect(fs.readFileSync(blocker, "utf8")).toBe(`${build} 1\n`);

    expect(await sendSuperviseCommand(dataDir, "quit")).toBe("ok");
    expect(await supervised).toBe(0);
  });

  it("kills a worker that ignores the graceful stop", async () => {
    fs.writeFileSync(path.join(dataDir, "ignore-eof"), "");
    const supervised = runSupervise({ dataDir, resolveWorker: fakeWorker, stopGraceMs: 200 });
    await waitFor(() => events().length >= 1);
    const workerPid = Number(events()[0].split(" ")[1]);
    expect(await sendSuperviseCommand(dataDir, "quit")).toBe("ok");
    expect(await supervised).toBe(0);
    expect(() => process.kill(workerPid, 0)).toThrow();
  });

  it("leaves the running supervisor alone and exits", async () => {
    const first = runSupervise({ dataDir, resolveWorker: fakeWorker });
    await waitFor(() => events().length >= 1);
    expect(await runSupervise({ dataDir, resolveWorker: fakeWorker })).toBe(0);
    expect(events().filter((line) => line.startsWith("start"))).toHaveLength(1);
    await sendSuperviseCommand(dataDir, "quit");
    expect(await first).toBe(0);
  });

  it("does not start the worker after `connect stop` in this boot", async () => {
    writeStopMarker(dataDir);
    expect(await runSupervise({ dataDir, resolveWorker: fakeWorker })).toBe(0);
    expect(events()).toEqual([]);
    expect(fs.readFileSync(path.join(dataDir, "logs", "supervise.log"), "utf8")).toMatch(/stopped by `connect stop`/);
  });
});
