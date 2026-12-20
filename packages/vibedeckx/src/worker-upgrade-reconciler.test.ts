import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpgradePolicyFrame } from "./reverse-connect-types.js";
import { WorkerDrainGate } from "./worker-drain.js";
import { WorkerUpgradeState } from "./worker-upgrade-state.js";
import {
  isActivityEvent,
  NO_SELF_UPGRADE_ENV,
  PermanentStageError,
  workerBusyReason,
  WorkerUpgradeReconciler,
  type UpgradeReconcilerOptions,
} from "./worker-upgrade-reconciler.js";

let dataDir: string;

beforeEach(() => {
  vi.useFakeTimers();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "vdx-reconcile-"));
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const policy = (patch: Partial<UpgradePolicyFrame> = {}): UpgradePolicyFrame => ({
  type: "upgrade_policy",
  targetVersion: "0.3.70",
  allowed: true,
  ...patch,
});

function setup(overrides: Partial<UpgradeReconcilerOptions> = {}) {
  const state = new WorkerUpgradeState("native-service");
  const drain = new WorkerDrainGate();
  let busy: string | null = null;
  const activity = new Set<() => void>();
  const calls = {
    stage: vi.fn(async (version: string) => `${version}+abc`),
    activate: vi.fn((_buildId: string) => {}),
    discard: vi.fn((_buildId: string) => {}),
    restart: vi.fn(() => {}),
  };
  const reconciler = new WorkerUpgradeReconciler({
    dataDir,
    runningVersion: "0.3.69",
    state,
    drain,
    supervised: true,
    env: {},
    busyReason: () => busy,
    onActivityChange: (listener) => {
      activity.add(listener);
      return () => activity.delete(listener);
    },
    log: () => {},
    ...calls,
    ...overrides,
  });
  reconciler.start();
  return {
    state,
    drain,
    reconciler,
    calls,
    setBusy: (reason: string | null) => {
      busy = reason;
    },
    fireActivity: () => {
      for (const listener of [...activity]) listener();
    },
    activityListeners: () => activity.size,
  };
}

/** Run timers and the promise jobs they release. */
async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

describe("WorkerUpgradeReconciler", () => {
  it("stages, activates when idle, and exits for a restart", async () => {
    const t = setup();
    const reports: string[] = [];
    t.state.onReportChange(() => reports.push(t.state.current().state));
    t.state.receivePolicy(policy());
    await advance(0);
    expect(t.calls.stage).toHaveBeenCalledWith("0.3.70");
    // Drain gate closed while the settle period runs.
    expect(t.drain.isDraining).toBe(true);
    expect(t.calls.activate).not.toHaveBeenCalled();
    await advance(2_000);
    expect(t.calls.activate).toHaveBeenCalledWith("0.3.70+abc");
    expect(t.state.current()).toEqual({ state: "activating", targetVersion: "0.3.70" });
    expect(t.calls.restart).not.toHaveBeenCalled();
    await advance(1_000);
    expect(t.calls.restart).toHaveBeenCalledTimes(1);
    expect(reports).toEqual(["staging", "staged", "activating"]);
  });

  it("waits while busy, and activates once the work ends", async () => {
    const t = setup();
    t.setBusy("1 executor or terminal process is running");
    t.state.receivePolicy(policy());
    await advance(0);
    expect(t.state.current()).toEqual({ state: "waiting-idle", targetVersion: "0.3.70" });
    expect(t.drain.isDraining).toBe(false);
    // The 60s fallback check finds it still busy.
    await advance(60_000);
    expect(t.calls.activate).not.toHaveBeenCalled();
    // An executor stops: the activity event (debounced) triggers the check.
    t.setBusy(null);
    t.fireActivity();
    await advance(1_000);
    expect(t.drain.isDraining).toBe(true);
    await advance(2_000);
    expect(t.calls.activate).toHaveBeenCalledTimes(1);
    await advance(1_000);
    expect(t.calls.restart).toHaveBeenCalledTimes(1);
    expect(t.activityListeners()).toBe(0);
  });

  it("the 60s timer alone also notices idleness", async () => {
    const t = setup();
    t.setBusy("1 agent session is mid-turn");
    t.state.receivePolicy(policy());
    await advance(0);
    t.setBusy(null);
    await advance(60_000 + 2_000 + 1_000);
    expect(t.calls.restart).toHaveBeenCalledTimes(1);
  });

  it("reopens the gate and goes back to waiting when work shows up during the drain", async () => {
    const t = setup();
    t.state.receivePolicy(policy());
    await advance(0);
    expect(t.drain.isDraining).toBe(true);
    // A spawn that was already in flight registers during the settle period.
    t.setBusy("1 agent session is mid-turn");
    await advance(2_000);
    expect(t.drain.isDraining).toBe(false);
    expect(t.calls.activate).not.toHaveBeenCalled();
    expect(t.state.current().state).toBe("waiting-idle");
    t.setBusy(null);
    t.fireActivity();
    await advance(1_000 + 2_000 + 1_000);
    expect(t.calls.restart).toHaveBeenCalledTimes(1);
  });

  it("Restart now skips the idle wait", async () => {
    const t = setup();
    t.setBusy("1 executor or terminal process is running");
    t.state.receivePolicy(policy());
    await advance(0);
    expect(t.state.current().state).toBe("waiting-idle");
    t.state.receivePolicy(policy({ activateRequestedAt: 123 }));
    await advance(0);
    expect(t.drain.isDraining).toBe(true);
    await advance(2_000 + 1_000);
    expect(t.calls.activate).toHaveBeenCalledWith("0.3.70+abc");
    expect(t.calls.restart).toHaveBeenCalledTimes(1);
  });

  it("does nothing without a newer allowed target", async () => {
    const t = setup();
    t.state.receivePolicy(policy({ allowed: false }));
    t.state.receivePolicy(policy({ targetVersion: "0.3.69" }));
    t.state.receivePolicy(policy({ targetVersion: "0.3.60" }));
    t.state.receivePolicy(policy({ targetVersion: undefined }));
    await advance(10_000);
    expect(t.calls.stage).not.toHaveBeenCalled();
    expect(t.state.current()).toEqual({ state: "idle" });
  });

  it("never upgrades an unsupervised or non-service worker", async () => {
    for (const overrides of [{ supervised: false }, { state: new WorkerUpgradeState("docker") }]) {
      const t = setup(overrides);
      (overrides.state ?? t.state).receivePolicy(policy());
      await advance(10_000);
      expect(t.calls.stage).not.toHaveBeenCalled();
    }
  });

  it(`reports "disabled locally" under ${NO_SELF_UPGRADE_ENV}=1`, async () => {
    const t = setup({ env: { [NO_SELF_UPGRADE_ENV]: "1" } });
    t.state.receivePolicy(policy());
    await advance(10_000);
    expect(t.calls.stage).not.toHaveBeenCalled();
    expect(t.state.current()).toMatchObject({ state: "failed", targetVersion: "0.3.70", error: expect.stringMatching(/disabled locally/i) });
  });

  it("skips a version that rolled back, unless the hub asks for a retry", async () => {
    fs.mkdirSync(path.join(dataDir, "runtime"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "runtime", "bad-versions"), "0.3.70+abc\n");
    const t = setup();
    t.state.receivePolicy(policy());
    await advance(0);
    expect(t.calls.stage).not.toHaveBeenCalled();
    t.state.receivePolicy(policy({ retry: true, requestedAt: 5 }));
    await advance(0);
    expect(t.calls.stage).toHaveBeenCalledWith("0.3.70");
    expect(fs.existsSync(path.join(dataDir, "runtime", "bad-versions"))).toBe(false);
  });

  it("retries a failed download with exponential backoff", async () => {
    const stage = vi.fn(async (): Promise<string> => {
      throw new Error("The npm registry answered 404");
    });
    const t = setup({ stage });
    t.state.receivePolicy(policy());
    await advance(0);
    expect(stage).toHaveBeenCalledTimes(1);
    expect(t.state.current()).toMatchObject({ state: "failed", error: "The npm registry answered 404" });
    await advance(59_000);
    expect(stage).toHaveBeenCalledTimes(1);
    await advance(1_000);
    expect(stage).toHaveBeenCalledTimes(2);
    await advance(119_000);
    expect(stage).toHaveBeenCalledTimes(2);
    await advance(1_000);
    expect(stage).toHaveBeenCalledTimes(3);
    // A fresh click retries right away.
    t.state.receivePolicy(policy({ requestedAt: 9 }));
    await advance(0);
    expect(stage).toHaveBeenCalledTimes(4);
  });

  it("does not retry a permanent failure on its own", async () => {
    const stage = vi.fn(async (): Promise<string> => {
      throw new PermanentStageError("vibedeckx 0.3.70 needs Node >=22");
    });
    const t = setup({ stage });
    t.state.receivePolicy(policy());
    await advance(10 * 60 * 60_000);
    expect(stage).toHaveBeenCalledTimes(1);
    expect(t.state.current().state).toBe("failed");
  });

  it("abandons a staged upgrade whose target is withdrawn, removing the build", async () => {
    const t = setup();
    t.setBusy("1 agent session is mid-turn");
    t.state.receivePolicy(policy());
    await advance(0);
    expect(t.state.current().state).toBe("waiting-idle");
    t.state.receivePolicy(policy({ targetVersion: undefined }));
    expect(t.calls.discard).toHaveBeenCalledWith("0.3.70+abc");
    expect(t.state.current()).toEqual({ state: "idle" });
    expect(t.activityListeners()).toBe(0);
    t.setBusy(null);
    await advance(120_000);
    expect(t.calls.activate).not.toHaveBeenCalled();
  });

  it("switches to a newer target, dropping the old staged build", async () => {
    const t = setup();
    t.setBusy("busy");
    t.state.receivePolicy(policy());
    await advance(0);
    t.state.receivePolicy(policy({ targetVersion: "0.3.71" }));
    await advance(0);
    expect(t.calls.discard).toHaveBeenCalledWith("0.3.70+abc");
    expect(t.calls.stage).toHaveBeenLastCalledWith("0.3.71");
    expect(t.state.current()).toEqual({ state: "waiting-idle", targetVersion: "0.3.71" });
  });

  it("drops a build whose staging finished after the attempt was abandoned", async () => {
    let finish: (id: string) => void = () => {};
    const stage = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    const t = setup({ stage });
    t.state.receivePolicy(policy());
    await advance(0);
    t.state.receivePolicy(policy({ targetVersion: undefined }));
    finish("0.3.70+late");
    await advance(10_000);
    expect(t.calls.discard).toHaveBeenCalledWith("0.3.70+late");
    expect(t.calls.activate).not.toHaveBeenCalled();
    expect(t.state.current()).toEqual({ state: "idle" });
  });

  it("starts a target that replaced the old one during the drain, once the drain ends", async () => {
    const t = setup();
    t.state.receivePolicy(policy());
    await advance(0);
    expect(t.drain.isDraining).toBe(true);
    t.state.receivePolicy(policy({ targetVersion: "0.3.71" }));
    expect(t.calls.discard).toHaveBeenCalledWith("0.3.70+abc");
    await advance(2_000);
    expect(t.calls.activate).not.toHaveBeenCalledWith("0.3.70+abc");
    expect(t.calls.stage).toHaveBeenLastCalledWith("0.3.71");
    // The new attempt drains and activates on its own.
    await advance(2_000 + 1_000);
    expect(t.calls.activate).toHaveBeenCalledWith("0.3.71+abc");
    expect(t.calls.restart).toHaveBeenCalledTimes(1);
  });

  it("a target withdrawn during the drain and pushed again is acted on", async () => {
    const t = setup();
    t.state.receivePolicy(policy());
    await advance(0);
    t.state.receivePolicy(policy({ targetVersion: undefined }));
    await advance(2_000);
    expect(t.drain.isDraining).toBe(false);
    expect(t.state.current()).toEqual({ state: "idle" });
    t.state.receivePolicy(policy());
    await advance(0);
    expect(t.calls.stage).toHaveBeenCalledTimes(2);
    await advance(2_000 + 1_000);
    expect(t.calls.restart).toHaveBeenCalledTimes(1);
  });

  it("acts on a policy received before it started", async () => {
    const state = new WorkerUpgradeState("native-service");
    state.receivePolicy(policy());
    const t = setup({ state });
    await advance(0);
    expect(t.calls.stage).toHaveBeenCalledWith("0.3.70");
  });

  it("an activation failure reopens the gate and reports it", async () => {
    const t = setup({ activate: () => { throw new Error("EACCES"); } });
    t.state.receivePolicy(policy());
    await advance(2_000);
    expect(t.drain.isDraining).toBe(false);
    expect(t.calls.restart).not.toHaveBeenCalled();
    expect(t.state.current()).toMatchObject({ state: "failed", error: expect.stringContaining("EACCES") });
  });

  it("attaches the machine's bad versions to every report", async () => {
    fs.mkdirSync(path.join(dataDir, "runtime"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "runtime", "bad-versions"), "0.3.68+old\n");
    const t = setup();
    t.setBusy("busy");
    t.state.receivePolicy(policy());
    await advance(0);
    expect(t.state.current()).toEqual({ state: "waiting-idle", targetVersion: "0.3.70", badVersions: ["0.3.68"] });
  });
});

describe("workerBusyReason", () => {
  const sources = (turns: number, processes: number, flows = false) => ({
    agentSessionManager: { getRunningResidentProcesses: () => Array.from({ length: turns }) },
    processManager: { getRunningProcessIds: () => Array.from({ length: processes }, (_, i) => `p${i}`) },
    agentCliFlows: { anyLive: () => flows },
  });

  it("is idle with nothing running", () => {
    expect(workerBusyReason(sources(0, 0))).toBeNull();
  });

  it("names what keeps the worker busy", () => {
    expect(workerBusyReason(sources(2, 0))).toMatch(/2 agent sessions are mid-turn/);
    expect(workerBusyReason(sources(0, 1))).toMatch(/1 executor or terminal process is running/);
    expect(workerBusyReason(sources(0, 0, true))).toMatch(/install or sign-in/);
  });
});

describe("isActivityEvent", () => {
  it("covers sessions, executors and terminals", () => {
    expect(isActivityEvent("session:status")).toBe(true);
    expect(isActivityEvent("executor:stopped")).toBe(true);
    expect(isActivityEvent("terminal:opened")).toBe(true);
    expect(isActivityEvent("branch:activity")).toBe(false);
  });
});
