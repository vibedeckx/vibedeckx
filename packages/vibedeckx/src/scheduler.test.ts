import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { createHash } from "crypto";
import { createSqliteStorage } from "./storage/sqlite.js";
import type { Storage } from "./storage/types.js";
import { EventBus, type GlobalEvent } from "./event-bus.js";
import type { RemoteExecutorInfo } from "./server-types.js";
import { SchedulerService, validateCron, REPORT_INSTRUCTION } from "./scheduler.js";

describe("validateCron", () => {
  it("accepts a standard 5-field expression", () => {
    expect(validateCron("0 9 * * *")).toBeNull();
  });
  it("rejects garbage", () => {
    expect(validateCron("not a cron")).toBeTypeOf("string");
  });
  it("rejects an invalid timezone", () => {
    expect(validateCron("0 9 * * *", "Mars/Olympus")).toContain("Invalid timezone");
  });
  it("accepts a valid timezone", () => {
    expect(validateCron("0 9 * * *", "Asia/Shanghai")).toBeNull();
  });
});

/**
 * A fake worker behind the scheduler's remote deps: records every proxied
 * call, answers `/api/path/execute` with a fresh remote process id (unless a
 * test overrides it), and lets a test finish a run the way
 * RemoteExecutorMonitor does — an executor:stopped event on the bus.
 */
function makeFakeWorker(eventBus: EventBus) {
  let counter = 0;
  const worker = {
    calls: [] as { path: string; body: unknown; serverId: string }[],
    execute: undefined as undefined | ((body: unknown) => Promise<{ ok: boolean; status: number; data: unknown }>),
    executeCalls() {
      return worker.calls.filter((c) => c.path === "/api/path/execute");
    },
    deps() {
      const proxy = async (serverId: string, _method: string, apiPath: string, body?: unknown) => {
        worker.calls.push({ path: apiPath, body, serverId });
        if (apiPath === "/api/path/execute") {
          if (worker.execute) return worker.execute(body);
          return { ok: true, status: 200, data: { processId: `rp-${++counter}` } };
        }
        return { ok: true, status: 200, data: {} };
      };
      return {
        reverseConnectManager: {} as never,
        remoteExecutorMap: new Map<string, RemoteExecutorInfo>(),
        remoteExecutorMonitor: { watch() {}, unwatch() {} } as never,
        proxy: proxy as never,
      };
    },
    /** Finish the run whose remote process is `rp-<n>` (1-based start order). */
    stop(n: number, exitCode: number | null, tailOutput?: string, finalResult?: string) {
      eventBus.emit({
        type: "executor:stopped", projectId: "proj-1", executorId: "schedule-s1",
        processId: `remote-schedule-s1-rp-${n}`, exitCode, target: "remote",
        ...(tailOutput !== undefined ? { tailOutput } : {}),
        ...(finalResult !== undefined ? { finalResult } : {}),
      } as GlobalEvent);
    },
  };
  return worker;
}

// The hub runs nothing itself: every schedule runs on a machine, so these
// drive the durable-run machinery through the remote path.
describe("SchedulerService.runNow", () => {
  let dir: string;
  let dbPath: string;
  let storage: Storage;
  let serverId: string;
  let eventBus: EventBus;
  let worker: ReturnType<typeof makeFakeWorker>;
  let scheduler: SchedulerService;

  const makeScheduler = (w = worker) => {
    const s = new SchedulerService(storage, w.deps());
    s.setEventBus(eventBus);
    return s;
  };
  const restart = async () => {
    scheduler.shutdown();
    await storage.close();
    storage = await createSqliteStorage(dbPath);
    eventBus = new EventBus();
    worker = makeFakeWorker(eventBus);
    scheduler = makeScheduler();
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-schedsvc-"));
    dbPath = path.join(dir, "test.sqlite");
    storage = await createSqliteStorage(dbPath);
    await storage.projects.create({ id: "proj-1", name: "p", path: null });
    serverId = (await storage.remoteServers.create({ name: "This machine" })).id;
    await storage.projectRemotes.add({ project_id: "proj-1", remote_server_id: serverId, remote_path: "/srv/app" });
    await storage.scheduledTasks.create({
      id: "s1", project_id: "proj-1", name: "echo", cron_expr: "0 9 * * *",
      timezone: "UTC", run_type: "command", content: "echo hi",
      cwd_mode: "directory", directory: dir, timeout_seconds: 60, target: serverId,
    });
    eventBus = new EventBus();
    worker = makeFakeWorker(eventBus);
    scheduler = makeScheduler();
  });

  afterEach(async () => {
    scheduler.shutdown();
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("starts the run on its machine in the task directory and records a completed run with output", async () => {
    const result = await scheduler.runNow("s1");
    expect(result).toMatchObject({ skipped: false });
    expect(worker.executeCalls()).toHaveLength(1);
    expect(worker.executeCalls()[0]).toMatchObject({
      serverId,
      body: { path: dir, command: "echo hi", executor_type: "command", prompt_provider: null },
    });
    expect(scheduler.isRunning("s1")).toBe(true);

    worker.stop(1, 0, "hello world");
    await settle();

    const runId = (result as { runId: string }).runId;
    const run = await storage.scheduledTaskRuns.getById(runId);
    expect(run?.status).toBe("completed");
    expect(run?.exit_code).toBe(0);
    expect(run?.output).toBe("hello world");
    expect(scheduler.isRunning("s1")).toBe(false);
  });

  it("refuses a legacy hub-local schedule without asking any machine, and records the failure", async () => {
    await storage.scheduledTasks.update("s1", { target: "local" });
    const result = await scheduler.runNow("s1");
    expect(result).toMatchObject({ error: expect.stringContaining("does not run schedules itself") });
    expect(worker.calls).toHaveLength(0);
    const runs = await storage.scheduledTaskRuns.getByScheduleId("s1");
    expect(runs[0].status).toBe("failed");
  });

  it("uses a caller-preallocated run id for recoverable operation correlation", async () => {
    const result = await scheduler.runNow("s1", "commander-run-1");
    expect(result).toEqual({ runId: "commander-run-1", skipped: false });
    expect(await storage.scheduledTaskRuns.getById("commander-run-1"))
      .toMatchObject({ schedule_id: "s1", status: "running" });
  });

  it("resumes a request-only crash with the same run identity after restart", async () => {
    await storage.scheduledTaskRuns.claimManualRequest({
      requestId: "request-before-run", runId: "run-after-restart", projectId: "proj-1", scheduleId: "s1",
    });
    await restart();

    await expect(scheduler.runNow("s1", "run-after-restart"))
      .resolves.toEqual({ runId: "run-after-restart", skipped: false });
    expect(worker.executeCalls()).toHaveLength(1);
  });

  it("preserves a compact manual outcome when its completed bulky result is pruned", async () => {
    await storage.scheduledTaskRuns.create({ id: "source-run", schedule_id: "s1", status: "failed" });
    await storage.scheduledTaskRuns.claimManualRequest({
      requestId: "request-terminal", runId: "manual-terminal", projectId: "proj-1",
      scheduleId: "s1", sourceRunId: "source-run",
    });
    const result = await scheduler.runNow("s1", "manual-terminal");
    expect(result).toEqual({ runId: "manual-terminal", skipped: false });
    worker.stop(1, 0);
    await settle();
    for (let index = 0; index < 55; index += 1) {
      await storage.scheduledTaskRuns.create({ id: `new-terminal-${index}`, schedule_id: "s1", status: "completed" });
    }
    await storage.scheduledTaskRuns.prune("s1", 50);
    await restart();

    expect(await storage.scheduledTaskRuns.getById("manual-terminal")).toBeUndefined();
    expect(await storage.scheduledTaskRuns.getManualRequest("request-terminal"))
      .toMatchObject({ terminalStatus: "completed", terminalResponseStatus: 200 });
    expect(worker.calls).toHaveLength(0);
  });

  it("persists a starting claim and deterministic process id before the remote start", async () => {
    const observed: Array<{ status?: string; processId?: string | null }> = [];
    worker.execute = async (body) => {
      const row = await storage.scheduledTaskRuns.getById("claimed-run");
      observed.push({ status: row?.status, processId: row?.process_id });
      expect(body).toMatchObject({ processId: "schedule-run-claimed-run" });
      return { ok: true, status: 200, data: { processId: "rp-1" } };
    };

    await expect(scheduler.runNow("s1", "claimed-run"))
      .resolves.toEqual({ runId: "claimed-run", skipped: false });
    expect(observed).toEqual([{ status: "starting", processId: "schedule-run-claimed-run" }]);
    expect((await storage.scheduledTaskRuns.getById("claimed-run"))?.status).toBe("running");
  });

  it("recovers a durable starting claim without creating a second run", async () => {
    const fingerprint = createHash("sha256").update(JSON.stringify({
      projectId: "proj-1", scheduleId: "s1", runId: "claimed-run", path: dir,
      command: "echo hi", target: serverId, executorType: "command", provider: null, branch: null,
    })).digest("hex");
    await storage.scheduledTaskRuns.claimStart({
      id: "claimed-run", scheduleId: "s1", processId: "schedule-run-claimed-run",
      ownerToken: "dead-instance", effectFingerprint: fingerprint, leaseMs: 1,
    });
    await restart();
    await new Promise((resolve) => setTimeout(resolve, 5));

    await expect(scheduler.runNow("s1", "claimed-run"))
      .resolves.toEqual({ runId: "claimed-run", skipped: false });
    expect(worker.executeCalls()).toHaveLength(1);
    expect(worker.executeCalls()[0].body).toMatchObject({
      processId: "schedule-run-claimed-run", effectFingerprint: fingerprint,
    });
  });

  it("uses the durable active claim to prevent two scheduler instances from starting", async () => {
    const otherWorker = makeFakeWorker(eventBus);
    const other = makeScheduler(otherWorker);
    try {
      const [first, second] = await Promise.all([
        scheduler.runNow("s1", "run-a"), other.runNow("s1", "run-b"),
      ]);
      expect([first, second].filter((result) => !("error" in result) && !result.skipped)).toHaveLength(1);
      expect(worker.executeCalls().length + otherWorker.executeCalls().length).toBe(1);
    } finally {
      other.shutdown();
    }
  });

  it("starts the same durable run only once across scheduler owners", async () => {
    const otherWorker = makeFakeWorker(eventBus);
    const other = makeScheduler(otherWorker);
    try {
      const [first, second] = await Promise.all([
        scheduler.runNow("s1", "shared-run"), other.runNow("s1", "shared-run"),
      ]);
      expect(first).toMatchObject({ runId: "shared-run" });
      expect(second).toMatchObject({ runId: "shared-run" });
      expect(worker.executeCalls().length + otherWorker.executeCalls().length).toBe(1);
    } finally { other.shutdown(); }
  });

  it("does not terminalize a live owner's run when pre-claim validation fails", async () => {
    await storage.scheduledTaskRuns.claimStart({
      id: "validation-race", scheduleId: "s1", processId: "live-process",
      ownerToken: "live-owner", effectFingerprint: "live-effect",
    });
    await storage.scheduledTasks.update("s1", { directory: "relative/path" });

    await scheduler.runNow("s1", "validation-race");

    expect(await storage.scheduledTaskRuns.getById("validation-race"))
      .toMatchObject({ status: "starting", output: null, process_id: "live-process" });
    expect(worker.calls).toHaveLength(0);
  });

  it("records a claimed pre-start failure as a durable 400 manual outcome", async () => {
    await storage.scheduledTaskRuns.claimManualRequest({
      requestId: "request-spawn-failure", runId: "spawn-failure", projectId: "proj-1", scheduleId: "s1",
    });
    worker.execute = async () => { throw new Error("worker spawn denied"); };

    await expect(scheduler.runNow("s1", "spawn-failure"))
      .resolves.toEqual({ error: "Remote start failed: worker spawn denied" });
    expect(await storage.scheduledTaskRuns.getManualRequest("request-spawn-failure"))
      .toMatchObject({
        terminalStatus: "failed", terminalResponseStatus: 400,
        terminalError: "Remote start failed: worker spawn denied",
      });
  });

  it("does not let a concurrent retry of the same starting run stop its process", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let starts = 0;
    worker.execute = async () => {
      starts += 1;
      await blocked;
      return { ok: true, status: 200, data: { processId: "rp-1" } };
    };

    const first = scheduler.runNow("s1", "same-run");
    await vi.waitFor(() => expect(starts).toBe(1));
    const retry = await scheduler.runNow("s1", "same-run");
    release();

    await expect(first).resolves.toEqual({ runId: "same-run", skipped: false });
    expect(retry).toEqual({ runId: "same-run", skipped: false });
    expect(starts).toBe(1);
    expect(worker.calls.some((c) => c.path.endsWith("/stop"))).toBe(false);
  });

  it("records failed on non-zero exit", async () => {
    const result = await scheduler.runNow("s1") as { runId: string };
    worker.stop(1, 3);
    await settle();
    const run = await storage.scheduledTaskRuns.getById(result.runId);
    expect(run?.status).toBe("failed");
    expect(run?.exit_code).toBe(3);
  });

  it("skips (and records the skip) when a run is already active, and emits schedule:run-finished", async () => {
    const events: GlobalEvent[] = [];
    eventBus.subscribe((e) => events.push(e));

    await scheduler.runNow("s1");
    const second = await scheduler.runNow("s1");
    expect(second).toMatchObject({ skipped: true });
    const runs = await storage.scheduledTaskRuns.getByScheduleId("s1");
    expect(runs.some((r) => r.status === "skipped")).toBe(true);
    expect(worker.executeCalls()).toHaveLength(1);

    const skipRunId = (second as { runId: string }).runId;
    expect(events).toContainEqual({
      type: "schedule:run-finished",
      projectId: "proj-1",
      scheduleId: "s1",
      runId: skipRunId,
      status: "skipped",
      exitCode: null,
    });
  });

  it("stops the remote process and marks timeout when the run exceeds timeout_seconds", async () => {
    vi.useFakeTimers();
    try {
      const result = await scheduler.runNow("s1") as { runId: string };
      await vi.advanceTimersByTimeAsync(61_000);
      expect(worker.calls.some((c) => c.path === "/api/executor-processes/rp-1/stop")).toBe(true);
      expect((await storage.scheduledTaskRuns.getById(result.runId))?.status).toBe("timeout");
      // A late stop event after the kill must not overwrite the timeout status
      worker.stop(1, 137);
      await vi.advanceTimersByTimeAsync(0);
      expect((await storage.scheduledTaskRuns.getById(result.runId))?.status).toBe("timeout");
    } finally {
      vi.useRealTimers();
    }
  });

  it("prompt tasks use their configured prompt provider and get the report instruction", async () => {
    await storage.scheduledTasks.create({
      id: "s2", project_id: "proj-1", name: "ai", cron_expr: "0 9 * * *",
      timezone: "UTC", run_type: "prompt", prompt_provider: "codex", content: "analyze the logs",
      cwd_mode: "directory", directory: dir, target: serverId,
    });
    await scheduler.runNow("s2");
    const exec = worker.executeCalls().at(-1)!;
    expect(exec.body).toMatchObject({
      executor_type: "prompt",
      prompt_provider: "codex",
      command: "analyze the logs" + REPORT_INSTRUCTION,
    });
  });

  it("command tasks do NOT get the report instruction appended", async () => {
    await scheduler.runNow("s1");
    expect(worker.executeCalls()[0].body).toMatchObject({ command: "echo hi" });
  });

  it("stores the stop event's finalResult as the run report", async () => {
    const result = await scheduler.runNow("s1") as { runId: string };
    worker.stop(1, 0, "noise", "# Report\nAll good.");
    await settle();

    const run = await storage.scheduledTaskRuns.getById(result.runId);
    expect(run?.report).toBe("# Report\nAll good.");
    expect(run?.output).toBe("noise");
    // List queries must omit the report column, like output.
    const listed = await storage.scheduledTaskRuns.getByScheduleId("s1");
    expect(listed[0].report).toBeNull();
  });

  it("leaves report null when the stop event carries no finalResult", async () => {
    const result = await scheduler.runNow("s1") as { runId: string };
    worker.stop(1, 0);
    await settle();
    expect((await storage.scheduledTaskRuns.getById(result.runId))?.report).toBeNull();
  });

  it("caps persisted output at 200_000 characters, keeping the tail", async () => {
    const result = await scheduler.runNow("s1") as { runId: string };
    worker.stop(1, 0, "A".repeat(150_000) + "B".repeat(150_000));
    await settle();

    const run = await storage.scheduledTaskRuns.getById(result.runId);
    expect(run?.output).toHaveLength(200_000);
    // The tail 200_000 chars drop the first 100_000 "A"s and keep the rest.
    expect(run?.output?.slice(0, 50_000)).toBe("A".repeat(50_000));
    expect(run?.output?.slice(50_000)).toBe("B".repeat(150_000));
  });

  it("prunes run history to the most recent 50 rows per schedule", async () => {
    // Seed 55 old run rows directly (bypassing the scheduler) so we don't
    // have to execute 51 real runs.
    const oldIds: string[] = [];
    for (let i = 0; i < 55; i++) {
      const id = `old-${i}`;
      await storage.scheduledTaskRuns.create({ id, schedule_id: "s1", status: "completed" });
      oldIds.push(id);
    }
    expect(await storage.scheduledTaskRuns.getByScheduleId("s1", 1000)).toHaveLength(55);

    // Trigger one real run so the scheduler's own prune() call fires.
    const result = await scheduler.runNow("s1") as { runId: string };
    worker.stop(1, 0);
    // finalize() (finish() then prune()) runs fire-and-forget off the event,
    // so give its chained awaits a chance to settle.
    await settle();
    await settle();

    const runs = await storage.scheduledTaskRuns.getByScheduleId("s1", 1000);
    expect(runs.length).toBeLessThanOrEqual(50);
    // The oldest rows (inserted first) must be the ones pruned away.
    expect(await storage.scheduledTaskRuns.getById(oldIds[0])).toBeUndefined();
    expect(await storage.scheduledTaskRuns.getById(result.runId)).toBeDefined();
  });

  it("shutdown cancels the in-flight run's timeout timer instead of writing a late 'timeout' status", async () => {
    vi.useFakeTimers();
    try {
      const result = await scheduler.runNow("s1") as { runId: string };
      expect(scheduler.isRunning("s1")).toBe(true);

      scheduler.shutdown();
      // A timer tick past the original timeout must not fire after shutdown:
      // no remote stop call, and the run row must not be (re)written with a
      // 'timeout' status — it stays 'running' for the startup fixup to mark
      // 'killed' on next boot.
      await vi.advanceTimersByTimeAsync(61_000);

      expect(worker.calls.some((c) => c.path.endsWith("/stop"))).toBe(false);
      const run = await storage.scheduledTaskRuns.getById(result.runId);
      expect(run?.status).toBe("running");
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects runNow after shutdown instead of re-registering cleanup state", async () => {
    scheduler.shutdown();
    const result = await scheduler.runNow("s1");
    expect(result).toMatchObject({ error: "Scheduler stopped" });
    expect(worker.calls).toHaveLength(0);
  });
});

describe("SchedulerService remote runs", () => {
  let dir: string;
  let dbPath: string;
  let storage: Storage;
  let eventBus: EventBus;
  let proxyCalls: { path: string; body: unknown; serverId: string }[];
  let executeOverride: (() => Promise<{ ok: boolean; status: number; data: unknown }>) | undefined;
  let scheduler: SchedulerService;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-sched-remote-"));
    dbPath = path.join(dir, "test.sqlite");
    storage = await createSqliteStorage(dbPath);
    await storage.projects.create({ id: "proj-1", name: "p", path: dir });
    const server = await storage.remoteServers.create({ name: "r" });
    await storage.projectRemotes.add({ project_id: "proj-1", remote_server_id: server.id, remote_path: "/srv/app" });
    await storage.scheduledTasks.create({
      id: "s1", project_id: "proj-1", name: "remote scan", cron_expr: "0 9 * * *",
      timezone: "UTC", run_type: "command", content: "echo hi",
      cwd_mode: "branch", branch: "main", target: server.id,
    });

    eventBus = new EventBus();
    proxyCalls = [];
    executeOverride = undefined;
    const fakeProxy = async (serverId: string, _method: string, apiPath: string, body?: unknown) => {
      proxyCalls.push({ path: apiPath, body, serverId });
      if (apiPath === "/api/path/execute" && executeOverride) return executeOverride();
      if (apiPath === "/api/path/execute") return { ok: true, status: 200, data: { processId: "rp-1" } };
      return { ok: true, status: 200, data: {} };
    };
    scheduler = new SchedulerService(storage, {
      reverseConnectManager: {} as never,
      remoteExecutorMap: new Map<string, RemoteExecutorInfo>(),
      remoteExecutorMonitor: { watch() {}, unwatch() {} } as never,
      proxy: fakeProxy as never,
    });
    scheduler.setEventBus(eventBus);
  });

  afterEach(async () => {
    scheduler.shutdown();
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("proxies /api/path/execute with branch payload and records a running run", async () => {
    const result = await scheduler.runNow("s1");
    expect(result).toMatchObject({ skipped: false });
    const exec = proxyCalls.find((c) => c.path === "/api/path/execute");
    expect(exec).toBeDefined();
    expect(exec!.body).toMatchObject({
      path: "/srv/app", branch: "main", command: "echo hi",
      processId: expect.stringMatching(/^schedule-run-/),
    });
    const runs = await storage.scheduledTaskRuns.getByScheduleId("s1");
    expect(runs[0].status).toBe("running");
    expect(runs[0].process_id).toBe("remote-schedule-s1-rp-1");
  });

  it("does not terminalize a taken-over run when the remote proxy fails", async () => {
    executeOverride = async () => {
      const raw = new (await import("better-sqlite3")).default(dbPath);
      raw.prepare("UPDATE scheduled_task_execution_claims SET owner_token = ? WHERE run_id = ?")
        .run("new-remote-owner", "remote-proxy-race");
      raw.close();
      throw new Error("proxy failed");
    };

    await scheduler.runNow("s1", "remote-proxy-race");

    expect(await storage.scheduledTaskRuns.getById("remote-proxy-race"))
      .toMatchObject({ status: "starting", output: null });
    await expect(storage.scheduledTaskRuns.heartbeat("remote-proxy-race", "new-remote-owner"))
      .resolves.toBe(true);
  });

  it("finalizes completed from an executor:stopped event, storing tailOutput", async () => {
    const result = await scheduler.runNow("s1") as { runId: string };
    eventBus.emit({
      type: "executor:stopped", projectId: "proj-1", executorId: "schedule-s1",
      processId: "remote-schedule-s1-rp-1", exitCode: 0, target: "remote", tailOutput: "remote-done",
    } as GlobalEvent);
    const run = await storage.scheduledTaskRuns.getById(result.runId);
    expect(run?.status).toBe("completed");
    expect(run?.output).toBe("remote-done");
    expect(run?.report).toBeNull();
  });

  it("stores the executor:stopped event's finalResult as the run report", async () => {
    const result = await scheduler.runNow("s1") as { runId: string };
    eventBus.emit({
      type: "executor:stopped", projectId: "proj-1", executorId: "schedule-s1",
      processId: "remote-schedule-s1-rp-1", exitCode: 0, target: "remote",
      tailOutput: "remote-done", finalResult: "## Remote report\nDone.",
    } as GlobalEvent);
    const run = await storage.scheduledTaskRuns.getById(result.runId);
    expect(run?.report).toBe("## Remote report\nDone.");
  });

  it("directory mode proxies path=<directory>, branch undefined", async () => {
    await storage.scheduledTasks.update("s1", { cwd_mode: "directory", directory: "/var/log" });
    await scheduler.runNow("s1");
    const exec = proxyCalls.find((c) => c.path === "/api/path/execute")!;
    expect(exec.body).toMatchObject({ path: "/var/log" });
    expect((exec.body as { branch?: unknown }).branch).toBeUndefined();
  });

  it.each(["codex", "fx"] as const)("remote prompt runs proxy their configured %s provider with the report instruction", async (provider) => {
    await storage.scheduledTasks.update("s1", {
      run_type: "prompt",
      prompt_provider: provider,
      content: "inspect remote state",
    });
    await scheduler.runNow("s1");
    const exec = proxyCalls.find((c) => c.path === "/api/path/execute")!;
    expect(exec.body).toMatchObject({
      executor_type: "prompt",
      prompt_provider: provider,
      command: "inspect remote state" + REPORT_INSTRUCTION,
    });
  });

  it("records failed without a proxy call when the remote target is unknown", async () => {
    await storage.scheduledTasks.update("s1", { target: "nonexistent-server" });
    const result = await scheduler.runNow("s1");
    expect(result).toMatchObject({ error: expect.stringContaining("Remote server config not found") });
    expect(proxyCalls).toHaveLength(0);
    expect((await storage.scheduledTaskRuns.getByScheduleId("s1"))[0].status).toBe("failed");
  });

  it("overlap guard holds across the async remote start (concurrent triggers → one runs, one skips)", async () => {
    const [r1, r2] = await Promise.all([scheduler.runNow("s1"), scheduler.runNow("s1")]);
    const results = [r1, r2];
    expect(results.filter((r) => "skipped" in r && r.skipped === true)).toHaveLength(1);
    expect(results.filter((r) => "skipped" in r && r.skipped === false)).toHaveLength(1);
    // Only ONE remote process was actually started.
    expect(proxyCalls.filter((c) => c.path === "/api/path/execute")).toHaveLength(1);
  });

  it("on timeout, proxies the remote stop endpoint and records timeout", async () => {
    vi.useFakeTimers();
    try {
      await storage.scheduledTasks.update("s1", { timeout_seconds: 1 });
      const result = await scheduler.runNow("s1") as { runId: string };
      await vi.advanceTimersByTimeAsync(1100);
      expect(proxyCalls.some((c) => c.path === "/api/executor-processes/rp-1/stop")).toBe(true);
      expect((await storage.scheduledTaskRuns.getById(result.runId))?.status).toBe("timeout");
    } finally {
      vi.useRealTimers();
    }
  });
});
