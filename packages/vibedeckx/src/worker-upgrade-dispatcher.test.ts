import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { createSqliteStorage } from "./storage/sqlite.js";
import type { RemoteServer, Storage } from "./storage/types.js";
import type { UpgradePolicyFrame } from "./reverse-connect-types.js";
import { SELF_UPGRADE_CAPABILITY } from "./reverse-connect-capabilities.js";
import { buildUpgradePolicy, isSelfUpgradeEligible, WorkerUpgradeDispatcher } from "./worker-upgrade-dispatcher.js";
import { readWorkerRollout, updateWorkerRollout } from "./worker-upgrade-target.js";
import { refreshLatestWorkerVersion, setLatestVersionFetcherForTests } from "./worker-latest-version.js";
import { sanitizeWorkerUpgradeReport } from "./worker-upgrade-report.js";

const push = { kind: "push", version: "0.3.70", source: "stable" } as const;

describe("buildUpgradePolicy", () => {
  const server = (patch: Partial<RemoteServer>): Pick<RemoteServer, "auto_upgrade" | "upgrade_request" | "worker_upgrade_state"> =>
    ({ auto_upgrade: true, ...patch });

  it("auto-update on: allowed, no request fields", () => {
    expect(buildUpgradePolicy(server({}), push)).toEqual({ type: "upgrade_policy", targetVersion: "0.3.70", allowed: true });
  });

  it("auto-update off: the target is still announced but not allowed", () => {
    expect(buildUpgradePolicy(server({ auto_upgrade: false }), push))
      .toEqual({ type: "upgrade_policy", targetVersion: "0.3.70", allowed: false });
  });

  it("an Update click for the current target allows it with auto-update off", () => {
    const frame = buildUpgradePolicy(
      server({
        auto_upgrade: false,
        upgrade_request: { targetVersion: "0.3.70", requestedAt: 111, retry: true, activateRequestedAt: 222 },
        worker_upgrade_state: { state: "waiting-idle", targetVersion: "0.3.70" },
      }),
      push,
    );
    expect(frame).toEqual({
      type: "upgrade_policy", targetVersion: "0.3.70", allowed: true, requestedAt: 111, retry: true, activateRequestedAt: 222,
    });
  });

  it("a click for an older target lapses: it neither allows nor force-activates the new one", () => {
    const frame = buildUpgradePolicy(
      server({ auto_upgrade: false, upgrade_request: { targetVersion: "0.3.69", requestedAt: 111, activateRequestedAt: 222 } }),
      push,
    );
    expect(frame).toEqual({ type: "upgrade_policy", targetVersion: "0.3.70", allowed: false });
  });

  it("Restart now is only carried while a build of the target is staged", () => {
    const request = { targetVersion: "0.3.70", requestedAt: 1, activateRequestedAt: 2 };
    for (const state of [undefined, { state: "rolled-back", targetVersion: "0.3.70" }, { state: "staged", targetVersion: "0.3.69" }] as const) {
      expect(buildUpgradePolicy(server({ upgrade_request: request, worker_upgrade_state: state }), push).activateRequestedAt).toBeUndefined();
    }
    expect(buildUpgradePolicy(
      server({ upgrade_request: request, worker_upgrade_state: { state: "staged", targetVersion: "0.3.70" } }),
      push,
    ).activateRequestedAt).toBe(2);
  });

  it("no target: an empty, disallowed policy (tells a worker mid-upgrade to abandon it)", () => {
    expect(buildUpgradePolicy(
      server({ upgrade_request: { targetVersion: "0.3.70", requestedAt: 1 } }),
      { kind: "none", reason: "halted", version: "0.3.70" },
    )).toEqual({ type: "upgrade_policy", allowed: false });
  });
});

describe("isSelfUpgradeEligible", () => {
  it("needs both the capability and a native-service install", () => {
    expect(isSelfUpgradeEligible({ worker_capabilities: [SELF_UPGRADE_CAPABILITY], worker_install_mode: "native-service" })).toBe(true);
    expect(isSelfUpgradeEligible({ worker_capabilities: [SELF_UPGRADE_CAPABILITY], worker_install_mode: "docker" })).toBe(false);
    expect(isSelfUpgradeEligible({ worker_capabilities: [SELF_UPGRADE_CAPABILITY], worker_install_mode: "manual" })).toBe(false);
    expect(isSelfUpgradeEligible({ worker_capabilities: [SELF_UPGRADE_CAPABILITY] })).toBe(false);
    expect(isSelfUpgradeEligible({ worker_capabilities: [], worker_install_mode: "native-service" })).toBe(false);
    expect(isSelfUpgradeEligible({ worker_install_mode: "native-service" })).toBe(false);
  });
});

describe("sanitizeWorkerUpgradeReport", () => {
  it("keeps a well-formed report and drops junk fields", () => {
    expect(sanitizeWorkerUpgradeReport({ state: "staged", targetVersion: "0.3.70", extra: 1 }))
      .toEqual({ state: "staged", targetVersion: "0.3.70" });
    expect(sanitizeWorkerUpgradeReport({ state: "rebooting" })).toBeUndefined();
    expect(sanitizeWorkerUpgradeReport("idle")).toBeUndefined();
    expect(sanitizeWorkerUpgradeReport(null)).toBeUndefined();
  });

  it("caps the error text and the bad-version list", () => {
    const report = sanitizeWorkerUpgradeReport({
      state: "failed",
      error: "x".repeat(5000),
      badVersions: [...Array.from({ length: 30 }, (_, i) => `0.3.${i}`), 5, "0.3.29"],
    })!;
    expect(report.error!.length).toBe(500);
    expect(report.badVersions).toHaveLength(20);
    expect(report.badVersions!.at(-1)).toBe("0.3.29");
  });
});

describe("WorkerUpgradeDispatcher", () => {
  let storage: Storage;
  let dir: string;
  let sent: Array<{ id: string; frame: UpgradePolicyFrame }>;
  let connected: Set<string>;
  let latest: string | undefined;
  let env: NodeJS.ProcessEnv;
  let dispatcher: WorkerUpgradeDispatcher;

  const manager = {
    isConnected: (id: string) => connected.has(id),
    connectedServerIds: () => [...connected],
    sendControlFrame: (id: string, frame: UpgradePolicyFrame) => {
      if (!connected.has(id)) return false;
      sent.push({ id, frame });
      return true;
    },
  };

  async function machine(name: string, opts: {
    version?: string; caps?: string[]; installMode?: "native-service" | "docker" | "manual"; channel?: "canary" | "stable"; online?: boolean;
  } = {}): Promise<string> {
    const { id } = await storage.remoteServers.create({ name });
    await storage.remoteServers.updateWorkerVersion(id, opts.version ?? "0.3.65", opts.caps ?? [SELF_UPGRADE_CAPABILITY]);
    await storage.remoteServers.updateWorkerUpgradeReport(id, { installMode: opts.installMode ?? "native-service", upgrade: { state: "idle" } });
    if (opts.channel) await storage.remoteServers.setUpgradeChannel(id, opts.channel);
    if (opts.online !== false) connected.add(id);
    return id;
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-wud-"));
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    sent = [];
    connected = new Set();
    latest = "0.3.70";
    env = {};
    dispatcher = new WorkerUpgradeDispatcher({ storage, manager, env, getLatest: () => latest });
  });

  afterEach(async () => {
    setLatestVersionFetcherForTests(undefined);
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("new machines default to the stable ring with auto-update on", async () => {
    const id = await machine("fresh");
    const server = (await storage.remoteServers.getById(id))!;
    expect(server.upgrade_channel).toBe("stable");
    expect(server.auto_upgrade).toBe(true);
    expect(server.worker_install_mode).toBe("native-service");
  });

  it("does not push to the stable ring before a stableVersion is confirmed", async () => {
    const id = await machine("stable-box");
    expect(await dispatcher.sendPolicy(id, { force: true })).toBe("sent");
    expect(sent).toEqual([{ id, frame: { type: "upgrade_policy", allowed: false } }]);

    await updateWorkerRollout(storage, (r) => ({ ...r, stableVersion: "0.3.68" }));
    await dispatcher.sendPolicy(id);
    expect(sent.at(-1)!.frame).toEqual({ type: "upgrade_policy", targetVersion: "0.3.68", allowed: true });
  });

  it("pushes npm latest to the canary ring", async () => {
    const id = await machine("canary-box", { channel: "canary" });
    await dispatcher.sendPolicy(id, { force: true });
    expect(sent[0]!.frame).toEqual({ type: "upgrade_policy", targetVersion: "0.3.70", allowed: true });
  });

  it("sends nothing to workers that cannot upgrade themselves, or are offline", async () => {
    const old = await machine("old", { caps: [] });
    const docker = await machine("docker", { installMode: "docker" });
    const offline = await machine("offline", { online: false });
    expect(await dispatcher.sendPolicy(old, { force: true })).toBe("ineligible");
    expect(await dispatcher.sendPolicy(docker, { force: true })).toBe("ineligible");
    expect(await dispatcher.sendPolicy(offline, { force: true })).toBe("offline");
    expect(await dispatcher.sendPolicy("no-such-id", { force: true })).toBe("offline");
    expect(sent).toEqual([]);
  });

  it("stays quiet when nothing changed, and re-sends after a reconnect", async () => {
    const id = await machine("quiet", { channel: "canary" });
    expect(await dispatcher.sendPolicy(id, { force: true })).toBe("sent");
    expect(await dispatcher.sendPolicy(id)).toBe("unchanged");
    dispatcher.forgetConnection(id);
    expect(await dispatcher.sendPolicy(id)).toBe("sent");
    expect(sent).toHaveLength(2);
  });

  it("recomputeAndDispatch reaches every connected ring member whose policy changed", async () => {
    const stable = await machine("s1");
    const canary = await machine("c1", { channel: "canary" });
    await dispatcher.sendPolicy(stable, { force: true });
    await dispatcher.sendPolicy(canary, { force: true });
    sent = [];

    // Confirming a stable version changes only the stable ring's policy.
    await updateWorkerRollout(storage, (r) => ({ ...r, stableVersion: "0.3.69" }));
    expect(await dispatcher.recomputeAndDispatch()).toBe(1);
    expect(sent).toEqual([{ id: stable, frame: { type: "upgrade_policy", targetVersion: "0.3.69", allowed: true } }]);

    // Halting npm latest withdraws it from the canary ring.
    sent = [];
    await updateWorkerRollout(storage, (r) => ({ ...r, haltedVersions: ["0.3.70"] }));
    expect(await dispatcher.recomputeAndDispatch({ channel: "canary" })).toBe(1);
    expect(sent).toEqual([{ id: canary, frame: { type: "upgrade_policy", allowed: false } }]);
  });

  it("a ring change takes effect on the next send", async () => {
    const id = await machine("mover");
    await updateWorkerRollout(storage, (r) => ({ ...r, stableVersion: "0.3.69" }));
    await dispatcher.sendPolicy(id, { force: true });
    await storage.remoteServers.setUpgradeChannel(id, "canary");
    expect(await dispatcher.sendPolicy(id)).toBe("sent");
    expect(sent.map((s) => s.frame.targetVersion)).toEqual(["0.3.69", "0.3.70"]);
  });

  it("the env switches apply: off sends an empty policy, the override wins", async () => {
    const id = await machine("env-box", { channel: "canary" });
    env.VIBEDECKX_WORKER_UPGRADES = "off";
    await dispatcher.sendPolicy(id, { force: true });
    expect(sent.at(-1)!.frame).toEqual({ type: "upgrade_policy", allowed: false });
    delete env.VIBEDECKX_WORKER_UPGRADES;
    env.VIBEDECKX_WORKER_TARGET_VERSION = "0.3.66";
    await dispatcher.sendPolicy(id);
    expect(sent.at(-1)!.frame).toEqual({ type: "upgrade_policy", targetVersion: "0.3.66", allowed: true });
  });

  it("a newly seen npm latest is pushed to the canary ring only", async () => {
    const stable = await machine("s", {});
    const canary = await machine("c", { channel: "canary" });
    await updateWorkerRollout(storage, (r) => ({ ...r, stableVersion: "0.3.69" }));
    // Use the shared cache this time, so the change listener is what triggers.
    const live = new WorkerUpgradeDispatcher({ storage, manager, env });
    let npm = "0.3.70";
    setLatestVersionFetcherForTests(async () => npm);
    await refreshLatestWorkerVersion();
    await live.sendPolicy(stable, { force: true });
    await live.sendPolicy(canary, { force: true });
    sent = [];

    const stop = live.start({ poll: false });
    try {
      npm = "0.3.71";
      await refreshLatestWorkerVersion();
      await expect.poll(() => sent.length).toBe(1);
      expect(sent[0]).toEqual({ id: canary, frame: { type: "upgrade_policy", targetVersion: "0.3.71", allowed: true } });
      // An unchanged latest dispatches nothing.
      await refreshLatestWorkerVersion();
      await new Promise((r) => setTimeout(r, 50));
      expect(sent).toHaveLength(1);
    } finally {
      stop();
    }
  });

  it("records the report from a post-handshake status frame and re-sends on an install-mode change", async () => {
    await updateWorkerRollout(storage, (r) => ({ ...r, stableVersion: "0.3.69" }));
    const id = await machine("reporting", { installMode: "manual" });
    await dispatcher.handleStatusFrame(id, {
      type: "status",
      ready: true,
      installMode: "native-service",
      upgrade: { state: "waiting-idle", targetVersion: "0.3.69" },
    });
    const server = (await storage.remoteServers.getById(id))!;
    expect(server.worker_install_mode).toBe("native-service");
    expect(server.worker_upgrade_state).toEqual({ state: "waiting-idle", targetVersion: "0.3.69" });
    expect(sent).toEqual([{ id, frame: { type: "upgrade_policy", targetVersion: "0.3.69", allowed: true } }]);

    // A frame without the fields (an older worker) leaves the record alone.
    await dispatcher.handleStatusFrame(id, { type: "status", ready: true });
    expect((await storage.remoteServers.getById(id))!.worker_upgrade_state).toEqual({ state: "waiting-idle", targetVersion: "0.3.69" });
    expect(sent).toHaveLength(1);
  });

  it("a failed dispatch rejects to the caller only, and the next one for the server still goes out", async () => {
    const id = await machine("flaky", { channel: "canary" });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let fail = true;
      const flakyStorage = {
        ...storage,
        remoteServers: {
          ...storage.remoteServers,
          getById: async (...args: Parameters<Storage["remoteServers"]["getById"]>) => {
            if (fail) throw new Error("db down");
            return storage.remoteServers.getById(...args);
          },
        },
      } as Storage;
      const flaky = new WorkerUpgradeDispatcher({ storage: flakyStorage, manager, env, getLatest: () => latest });
      await expect(flaky.sendPolicy(id, { force: true })).rejects.toThrow("db down");
      fail = false;
      expect(await flaky.sendPolicy(id, { force: true })).toBe("sent");
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  describe("auto-halt", () => {
    const status = (upgrade: { state: "idle" | "staging" | "rolled-back"; targetVersion?: string; badVersions?: string[]; error?: string; rolledBackAt?: number }) =>
      ({ type: "status", ready: true, installMode: "native-service", upgrade }) as const;
    const rolledBack = status({ state: "rolled-back", targetVersion: "0.3.70", badVersions: ["0.3.70"], error: "crashed" });
    const halted = async () => (await readWorkerRollout(storage)).haltedVersions;
    const kinds = async () => (await storage.workerRollout.listEvents({ limit: 50 })).map((e) => e.kind);

    it("one rollback halts the version and withdraws it from machines already preparing it", async () => {
      const failing = await machine("failing", { channel: "canary" });
      const staging = await machine("staging", { channel: "canary" });
      await dispatcher.sendPolicy(staging, { force: true });
      expect(sent.at(-1)!.frame.targetVersion).toBe("0.3.70");

      await dispatcher.handleStatusFrame(failing, rolledBack);
      expect(await halted()).toEqual(["0.3.70"]);
      await vi.waitFor(() =>
        expect(sent.filter((s) => s.id === staging).at(-1)!.frame).toEqual({ type: "upgrade_policy", allowed: false }));
      expect(await storage.workerRollout.listEvents({ limit: 50 })).toMatchObject([
        { kind: "rollback", version: "0.3.70", serverId: failing, serverName: "failing", detail: "crashed" },
        { kind: "auto-halt", version: "0.3.70", serverId: failing },
      ]);
    });

    it("a machine repeating an old rollback does not undo an unhalt, even after its report was cleared", async () => {
      const id = await machine("repeater");
      await dispatcher.handleStatusFrame(id, rolledBack);
      await updateWorkerRollout(storage, (r) => ({ ...r, haltedVersions: [] }));

      await dispatcher.handleStatusFrame(id, rolledBack);
      await dispatcher.handleStatusFrame(id, status({ state: "idle", badVersions: ["0.3.70"] }));
      await storage.remoteServers.updateWorkerUpgradeReport(id, {}); // an older build connected
      await dispatcher.handleStatusFrame(id, rolledBack);
      expect(await halted()).toEqual([]);
      expect(await kinds()).toEqual(["rollback", "auto-halt"]);

      // A retry (the worker forgets the bad version) that rolls back again does count.
      await dispatcher.handleStatusFrame(id, status({ state: "staging", targetVersion: "0.3.70" }));
      await dispatcher.handleStatusFrame(id, rolledBack);
      expect(await halted()).toEqual(["0.3.70"]);
    });

    it("a second machine's rollback is recorded without halting twice; junk versions are ignored", async () => {
      await dispatcher.handleStatusFrame(await machine("one"), rolledBack);
      await dispatcher.handleStatusFrame(await machine("two"), rolledBack);
      await dispatcher.handleStatusFrame(await machine("junk"), status({ state: "idle", badVersions: ["latest", ""] }));
      expect(await kinds()).toEqual(["rollback", "auto-halt", "rollback"]);
      expect(await storage.workerRollout.rollbackCounts()).toEqual([{ version: "0.3.70", rollbacks: 2, machines: 2 }]);
    });

    it("a second rollback from the same version counts even when nothing was reported in between", async () => {
      const id = await machine("cli-retry");
      const at = (rolledBackAt: number) =>
        status({ state: "rolled-back", targetVersion: "0.3.70", badVersions: ["0.3.70"], rolledBackAt });
      await dispatcher.handleStatusFrame(id, at(1000));
      await updateWorkerRollout(storage, (r) => ({ ...r, haltedVersions: [] }));

      // The same rollback again, also after other reports in between or none stored: old news.
      await dispatcher.handleStatusFrame(id, at(1000));
      await dispatcher.handleStatusFrame(id, status({ state: "staging", targetVersion: "0.3.71" }));
      await dispatcher.handleStatusFrame(id, at(1000));
      await storage.remoteServers.updateWorkerUpgradeReport(id, {});
      await dispatcher.handleStatusFrame(id, at(1000));
      expect(await halted()).toEqual([]);

      // `connect upgrade` on the machine retried it and it failed before connecting.
      await dispatcher.handleStatusFrame(id, at(2000));
      expect(await halted()).toEqual(["0.3.70"]);
      expect(await kinds()).toEqual(["rollback", "auto-halt", "rollback", "auto-halt"]);
    });

    it("the halt reaches other machines even when storing the reporter's state fails", async () => {
      const failing = await machine("failing", { channel: "canary" });
      const waiting = await machine("waiting", { channel: "canary" });
      await dispatcher.sendPolicy(waiting, { force: true });
      const update = storage.remoteServers.updateWorkerUpgradeReport;
      storage.remoteServers.updateWorkerUpgradeReport = async () => { throw new Error("db down"); };
      await expect(dispatcher.handleStatusFrame(failing, rolledBack)).rejects.toThrow("db down");
      storage.remoteServers.updateWorkerUpgradeReport = update;
      await vi.waitFor(() =>
        expect(sent.filter((s) => s.id === waiting).at(-1)!.frame).toEqual({ type: "upgrade_policy", allowed: false }));
    });

    it("voids requests of machines that are offline for the whole halt, and only for that version", async () => {
      const offline = await machine("offline", { channel: "canary", online: false });
      const other = await machine("other", { online: false });
      await storage.remoteServers.update(offline, { auto_upgrade: false });
      await storage.remoteServers.setUpgradeRequest(offline, { targetVersion: "0.3.70", requestedAt: 10 });
      await storage.remoteServers.setUpgradeRequest(other, { targetVersion: "0.3.69", requestedAt: 10 });
      await dispatcher.handleStatusFrame(await machine("failing"), rolledBack);
      await updateWorkerRollout(storage, (r) => ({ ...r, haltedVersions: [] }));

      connected.add(offline);
      await dispatcher.sendPolicy(offline, { force: true });
      expect(sent.at(-1)).toEqual({ id: offline, frame: { type: "upgrade_policy", targetVersion: "0.3.70", allowed: false } });
      expect((await storage.remoteServers.getById(other))!.upgrade_request).toEqual({ targetVersion: "0.3.69", requestedAt: 10 });
    });

    it("does not write a voided Restart now request back", async () => {
      const id = await machine("forced", { channel: "canary" });
      await dispatcher.handleStatusFrame(id, status({ state: "rolled-back", targetVersion: "0.3.70", rolledBackAt: 1000 }));
      await updateWorkerRollout(storage, (r) => ({ ...r, haltedVersions: [] }));
      await storage.remoteServers.setUpgradeRequest(id, { targetVersion: "0.3.70", requestedAt: 10, activateRequestedAt: 20 });
      await dispatcher.handleStatusFrame(id, status({ state: "rolled-back", targetVersion: "0.3.70", rolledBackAt: 2000 }));
      expect((await storage.remoteServers.getById(id))!.upgrade_request).toBeUndefined();
    });

    it("a halt that fails is retried by the next report", async () => {
      const id = await machine("retry-halt");
      const commit = storage.workerRollout.commit;
      storage.workerRollout.commit = async () => { throw new Error("db down"); };
      await expect(dispatcher.handleStatusFrame(id, rolledBack)).rejects.toThrow("db down");
      storage.workerRollout.commit = commit;
      await dispatcher.handleStatusFrame(id, rolledBack);
      expect(await halted()).toEqual(["0.3.70"]);
    });
  });

  describe("request lifecycle", () => {
    const report = (upgrade: Parameters<Storage["remoteServers"]["updateWorkerUpgradeReport"]>[1]["upgrade"]) =>
      ({ type: "status", ready: true, installMode: "native-service", upgrade }) as const;

    async function requested(id: string, request: Parameters<Storage["remoteServers"]["setUpgradeRequest"]>[1]) {
      await storage.remoteServers.update(id, { auto_upgrade: false });
      await storage.remoteServers.setUpgradeRequest(id, request);
    }

    beforeEach(async () => {
      await updateWorkerRollout(storage, (r) => ({ ...r, stableVersion: "1.1.0" }));
    });

    it("a rollback from the requested version ends the request; a reconnect does not replay it", async () => {
      const id = await machine("rb", { version: "1.0.0" });
      await requested(id, { targetVersion: "1.1.0", requestedAt: 10, retry: true, activateRequestedAt: 20 });
      await dispatcher.handleStatusFrame(id, report({ state: "waiting-idle", targetVersion: "1.1.0" }));
      expect(sent.at(-1)!.frame).toMatchObject({ allowed: true, retry: true, activateRequestedAt: 20 });

      await dispatcher.handleStatusFrame(id, report({ state: "rolled-back", targetVersion: "1.1.0", badVersions: ["1.1.0"] }));
      expect((await storage.remoteServers.getById(id))!.upgrade_request).toBeUndefined();
      await updateWorkerRollout(storage, (r) => ({ ...r, haltedVersions: [] })); // the rollback halted it
      dispatcher.forgetConnection(id);
      await dispatcher.sendPolicy(id, { force: true });
      expect(sent.at(-1)!.frame).toEqual({ type: "upgrade_policy", targetVersion: "1.1.0", allowed: false });
    });

    it("a Retry clicked while the worker still reports that rollback survives it", async () => {
      const id = await machine("retry", { version: "1.0.0" });
      await dispatcher.handleStatusFrame(id, report({ state: "rolled-back", targetVersion: "1.1.0" }));
      await updateWorkerRollout(storage, (r) => ({ ...r, haltedVersions: [] })); // the rollback halted it
      await requested(id, { targetVersion: "1.1.0", requestedAt: 30, retry: true });
      // The worker repeats its standing report (e.g. on reconnect): not a new rollback.
      await dispatcher.recordReport(id, await storage.remoteServers.getById(id), {
        installMode: "native-service",
        upgrade: { state: "rolled-back", targetVersion: "1.1.0" },
      });
      await dispatcher.sendPolicy(id, { force: true });
      expect(sent.at(-1)!.frame).toMatchObject({ targetVersion: "1.1.0", allowed: true, retry: true, requestedAt: 30 });
    });

    it("a halt consumes the request, so unhalting does not revive it", async () => {
      const id = await machine("halt", { version: "1.0.0" });
      await requested(id, { targetVersion: "1.1.0", requestedAt: 10, retry: true });
      await updateWorkerRollout(storage, (r) => ({ ...r, haltedVersions: ["1.1.0"] }));
      await dispatcher.sendPolicy(id, { force: true });
      expect(sent.at(-1)!.frame).toEqual({ type: "upgrade_policy", allowed: false });
      expect((await storage.remoteServers.getById(id))!.upgrade_request).toBeUndefined();

      await updateWorkerRollout(storage, (r) => ({ ...r, haltedVersions: [] }));
      dispatcher.forgetConnection(id);
      await dispatcher.sendPolicy(id, { force: true });
      expect(sent.at(-1)!.frame).toEqual({ type: "upgrade_policy", targetVersion: "1.1.0", allowed: false });
    });

    it("a target that moves away and back does not bring the old click with it", async () => {
      const id = await machine("mover", { version: "1.0.0" });
      await requested(id, { targetVersion: "1.1.0", requestedAt: 10 });
      await updateWorkerRollout(storage, (r) => ({ ...r, stableVersion: "1.2.0" }));
      await dispatcher.sendPolicy(id, { force: true });
      expect(sent.at(-1)!.frame).toEqual({ type: "upgrade_policy", targetVersion: "1.2.0", allowed: false });
      await updateWorkerRollout(storage, (r) => ({ ...r, stableVersion: "1.1.0" }));
      await dispatcher.sendPolicy(id);
      expect(sent.at(-1)!.frame).toEqual({ type: "upgrade_policy", targetVersion: "1.1.0", allowed: false });
    });

    it("an ordinary reconnect keeps a pending request, and a transient unknown target does not consume it", async () => {
      const id = await machine("pending", { version: "1.0.0", channel: "canary" });
      await requested(id, { targetVersion: "0.3.70", requestedAt: 10 });
      latest = undefined; // npm not fetched yet after a hub restart
      await dispatcher.sendPolicy(id, { force: true });
      expect(sent.at(-1)!.frame).toEqual({ type: "upgrade_policy", allowed: false });
      latest = "0.3.70";
      dispatcher.forgetConnection(id);
      // (1.0.0 is newer than 0.3.70, so use an older worker for the push case.)
      await storage.remoteServers.updateWorkerVersion(id, "0.3.65", [SELF_UPGRADE_CAPABILITY]);
      await dispatcher.sendPolicy(id, { force: true });
      expect(sent.at(-1)!.frame).toMatchObject({ targetVersion: "0.3.70", allowed: true, requestedAt: 10 });
    });

    it("Restart now confirms one staged attempt: a restart that re-stages the same version waits for idle again", async () => {
      const id = await machine("restart-once", { version: "1.0.0" });
      await requested(id, { targetVersion: "1.1.0", requestedAt: 1000, activateRequestedAt: 2000 });
      await dispatcher.handleStatusFrame(id, report({ state: "waiting-idle", targetVersion: "1.1.0" }));
      expect(sent.at(-1)!.frame.activateRequestedAt).toBe(2000);

      // An ordinary reconnect still holding the staged build keeps the confirmation.
      await dispatcher.recordReport(id, await storage.remoteServers.getById(id), {
        installMode: "native-service",
        upgrade: { state: "waiting-idle", targetVersion: "1.1.0" },
      });
      expect((await storage.remoteServers.getById(id))!.upgrade_request?.activateRequestedAt).toBe(2000);

      // The worker restarted before activating: idle → staging → waiting-idle.
      for (const state of ["idle", "staging", "waiting-idle"] as const) {
        await dispatcher.handleStatusFrame(id, report(state === "idle" ? { state } : { state, targetVersion: "1.1.0" }));
      }
      const frame = sent.at(-1)!.frame;
      expect(frame).toMatchObject({ targetVersion: "1.1.0", allowed: true, requestedAt: 1000 });
      expect(frame.activateRequestedAt).toBeUndefined();
      expect((await storage.remoteServers.getById(id))!.upgrade_request).toEqual({ targetVersion: "1.1.0", requestedAt: 1000 });
    });

    it("reaching the version ends the request", async () => {
      const id = await machine("done", { version: "1.1.0" });
      await requested(id, { targetVersion: "1.1.0", requestedAt: 10 });
      await dispatcher.sendPolicy(id, { force: true });
      expect((await storage.remoteServers.getById(id))!.upgrade_request).toBeUndefined();
    });
  });
});
