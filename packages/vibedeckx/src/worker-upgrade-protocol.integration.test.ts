import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import WebSocket from "ws";
import { generateKeyPairSync, sign as cryptoSign } from "crypto";
import type { FastifyInstance } from "fastify";
import { createServer } from "./server.js";
import { createSqliteStorage } from "./storage/sqlite.js";
import type { Storage } from "./storage/types.js";
import { ReverseConnectClient } from "./reverse-connect-client.js";
import { SELF_UPGRADE_CAPABILITY } from "./reverse-connect-capabilities.js";
import { updateWorkerRollout } from "./worker-upgrade-target.js";
import { refreshLatestWorkerVersion, setLatestVersionFetcherForTests } from "./worker-latest-version.js";
import { initialUpgradeReport, WorkerUpgradeState } from "./worker-upgrade-state.js";
import { BAD_VERSIONS_NAME, ROLLBACK_RECORD_NAME, runtimeRoot } from "./connect-runtime.js";

/**
 * The auto-upgrade tunnel protocol end to end (.dev/worker-auto-upgrade-design.md
 * §3.1-§3.2): a real hub, and both a hand-rolled worker (to claim the
 * self-upgrade capability no shipped worker reports yet) and the real
 * ReverseConnectClient.
 */
describe("worker auto-upgrade protocol", () => {
  let hubUrl: string;
  let hub: FastifyInstance;
  let storage: Storage;
  let dir: string;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-wup-"));
    storage = await createSqliteStorage(path.join(dir, "hub.sqlite"));
    const server = await createServer({ storage, uiRoot: null });
    const started = await server.startLocal(0);
    hub = started.instance;
    hubUrl = started.url;
    cleanups.push(async () => {
      await server.close();
      await storage.close();
    });
    await updateWorkerRollout(storage, (r) => ({ ...r, stableVersion: "0.3.69" }));
  }, 30_000);

  afterAll(async () => {
    for (const fn of cleanups.reverse()) await fn();
    rmSync(dir, { recursive: true, force: true });
  });

  async function newWorkerRecord(name: string): Promise<{ id: string; token: string }> {
    const record = await storage.remoteServers.create({ name });
    const token = (await storage.remoteServers.generateToken(record.id))!;
    return { id: record.id, token };
  }

  async function pollUntil<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 5000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await fn();
      if (value !== undefined) return value;
      if (Date.now() > deadline) throw new Error("pollUntil timed out");
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /** A worker that answers the challenge with the given report and records every frame it gets. */
  function rawWorker(token: string, report: Record<string, unknown>): { frames: Array<Record<string, unknown>>; ws: WebSocket } {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const ws = new WebSocket(`${hubUrl.replace(/^http/, "ws")}/api/reverse-connect?token=${encodeURIComponent(token)}`);
    const frames: Array<Record<string, unknown>> = [];
    ws.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as Record<string, unknown>;
      frames.push(frame);
      if (frame.type !== "machine_challenge") return;
      ws.send(JSON.stringify({
        type: "machine_auth",
        publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
        signature: cryptoSign(null, Buffer.from(frame.nonce as string, "base64"), privateKey).toString("base64"),
        ...report,
      }));
    });
    cleanups.push(() => ws.close());
    return { frames, ws };
  }

  it("sends the handshake policy to a self-upgrading native-service worker", async () => {
    const { id, token } = await newWorkerRecord("self-upgrader");
    const { frames } = rawWorker(token, {
      version: "0.3.65",
      capabilities: [SELF_UPGRADE_CAPABILITY],
      installMode: "native-service",
      upgrade: { state: "idle", badVersions: ["0.3.64"] },
    });
    const policy = await pollUntil(() => frames.find((f) => f.type === "upgrade_policy"));
    expect(policy).toEqual({ type: "upgrade_policy", targetVersion: "0.3.69", allowed: true });
    const row = (await storage.remoteServers.getById(id))!;
    expect(row.worker_install_mode).toBe("native-service");
    expect(row.worker_upgrade_state).toEqual({ state: "idle", badVersions: ["0.3.64"] });
  }, 15_000);

  it("sends nothing to a worker without the capability, or not a native service", async () => {
    const plain = await newWorkerRecord("plain");
    const docker = await newWorkerRecord("docker");
    const a = rawWorker(plain.token, { version: "0.3.65", capabilities: [], installMode: "native-service" });
    const b = rawWorker(docker.token, { version: "0.3.65", capabilities: [SELF_UPGRADE_CAPABILITY], installMode: "docker" });
    await pollUntil(async () => (await storage.remoteServers.getById(plain.id))?.worker_install_mode);
    await pollUntil(async () => (await storage.remoteServers.getById(docker.id))?.worker_install_mode);
    await new Promise((r) => setTimeout(r, 200));
    expect(a.frames.some((f) => f.type === "upgrade_policy")).toBe(false);
    expect(b.frames.some((f) => f.type === "upgrade_policy")).toBe(false);
  }, 15_000);

  it("a reconnect from an older build clears the previous upgrade report", async () => {
    const { id, token } = await newWorkerRecord("downgraded");
    const first = rawWorker(token, { version: "0.3.65", capabilities: [], installMode: "native-service", upgrade: { state: "failed", error: "disk" } });
    await pollUntil(async () => (await storage.remoteServers.getById(id))?.worker_upgrade_state);
    first.ws.close();
    await pollUntil(() => (hub.reverseConnectManager.isConnected(id) ? undefined : true));
    rawWorker(token, { version: "0.3.60", capabilities: [] });
    await pollUntil(async () => ((await storage.remoteServers.getById(id))?.worker_version === "0.3.60" ? true : undefined));
    const row = (await storage.remoteServers.getById(id))!;
    expect(row.worker_install_mode).toBeUndefined();
    expect(row.worker_upgrade_state).toBeUndefined();
  }, 15_000);

  it("a silent legacy worker replacing a self-upgrading one under the same id gets no policy", async () => {
    const { id, token } = await newWorkerRecord("replaced-by-legacy");
    const first = rawWorker(token, {
      version: "0.3.65", capabilities: [SELF_UPGRADE_CAPABILITY], installMode: "native-service", upgrade: { state: "idle" },
    });
    await pollUntil(() => first.frames.find((f) => f.type === "upgrade_policy"));
    first.ws.close();
    await pollUntil(() => (hub.reverseConnectManager.isConnected(id) ? undefined : true));

    // Answers the challenge but reports nothing: a pre-reporting release.
    const legacy = rawWorker(token, {});
    await pollUntil(() => (hub.reverseConnectManager.isConnected(id) ? true : undefined));
    await pollUntil(async () => ((await storage.remoteServers.getById(id))?.worker_install_mode === undefined ? true : undefined));
    expect((await storage.remoteServers.getById(id))!.worker_upgrade_state).toBeUndefined();

    await hub.workerUpgrades.recomputeAndDispatch();
    expect(await hub.workerUpgrades.sendPolicy(id, { force: true })).toBe("ineligible");
    await new Promise((r) => setTimeout(r, 100));
    expect(legacy.frames.some((f) => f.type === "upgrade_policy")).toBe(false);
  }, 15_000);

  it("the real client reports its state on the handshake, re-sends changes, and hands policies over", async () => {
    const { id, token } = await newWorkerRecord("real-client");
    const workerStorage = await createSqliteStorage(path.join(dir, "worker.sqlite"));
    const worker = await createServer({ storage: workerStorage, acceptRemote: true, uiRoot: null });
    const { instance, port } = await worker.startLocal(0);
    const state = new WorkerUpgradeState("native-service", { state: "rolled-back", targetVersion: "0.3.66", badVersions: ["0.3.66"] });
    const client = new ReverseConnectClient(instance, hubUrl, token, port, {}, state);
    cleanups.push(async () => {
      client.shutdown();
      await worker.close();
      await workerStorage.close();
    });
    client.connect();

    const reported = await pollUntil(async () => (await storage.remoteServers.getById(id))?.worker_upgrade_state);
    expect(reported).toEqual({ state: "rolled-back", targetVersion: "0.3.66", badVersions: ["0.3.66"] });
    expect((await storage.remoteServers.getById(id))!.worker_install_mode).toBe("native-service");

    // After the handshake a change rides a re-sent status frame.
    state.set({ state: "waiting-idle", targetVersion: "0.3.69" });
    await pollUntil(async () =>
      (await storage.remoteServers.getById(id))?.worker_upgrade_state?.state === "waiting-idle" ? true : undefined,
    );

    // The client hands a policy frame to the state holder (the task-5 reconcile loop's input).
    const received = new Promise((resolve) => state.onPolicy(resolve));
    expect(hub.reverseConnectManager.sendControlFrame(id, { type: "upgrade_policy", targetVersion: "0.3.69", allowed: true })).toBe(true);
    expect(await received).toEqual({ type: "upgrade_policy", targetVersion: "0.3.69", allowed: true });
    expect(state.lastPolicy()?.targetVersion).toBe("0.3.69");
  }, 20_000);
});

describe("initialUpgradeReport", () => {
  let dataDir: string;
  beforeAll(() => {
    dataDir = mkdtempSync(path.join(tmpdir(), "vdx-wup-init-"));
  });
  afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

  it("is idle with nothing on disk", () => {
    expect(initialUpgradeReport(dataDir, "0.3.65")).toEqual({ state: "idle" });
  });

  it("reports the rollback while running the build it rolled back to, and the bad versions always", () => {
    mkdirSync(runtimeRoot(dataDir), { recursive: true });
    writeFileSync(path.join(runtimeRoot(dataDir), BAD_VERSIONS_NAME), "0.3.66+abcdef012345\n");
    writeFileSync(path.join(runtimeRoot(dataDir), ROLLBACK_RECORD_NAME), "0.3.66+abcdef012345 0.3.65+0123456789ab 1766200000 1\n");
    expect(initialUpgradeReport(dataDir, "0.3.65")).toEqual({ state: "rolled-back", targetVersion: "0.3.66", rolledBackAt: 1766200000, badVersions: ["0.3.66"] });
    // Later on a newer build the old rollback is history, not the current state.
    expect(initialUpgradeReport(dataDir, "0.3.67")).toEqual({ state: "idle", badVersions: ["0.3.66"] });
  });
});

/**
 * The rollout flow (§3.6) through a real hub, its admin API and real tunnels:
 * publish → canary only → admin confirms → stable; a canary rollback halts.
 * The workers here only speak the protocol; what a real one does with a
 * policy is worker-upgrade-reconciler's own test.
 */
describe("worker rollout", () => {
  it("canary first, stable once confirmed, and nobody after a rollback", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "vdx-wro-"));
    const storage = await createSqliteStorage(path.join(dir, "hub.sqlite"));
    const server = await createServer({ storage, uiRoot: null });
    const { url } = await server.startLocal(0);
    const realFetch = globalThis.fetch;
    // The registry has every version asked for; the hub itself is reached for real.
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) =>
      String(input).startsWith("https://registry.npmjs.org/")
        ? Response.json({ version: String(input).split("/").at(-1) })
        : realFetch(input, init));
    const sockets: WebSocket[] = [];

    const connect = async (id: string, version: string, upgrade: Record<string, unknown>) => {
      const token = (await storage.remoteServers.generateToken(id))!;
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const ws = new WebSocket(`${url.replace(/^http/, "ws")}/api/reverse-connect?token=${encodeURIComponent(token)}`);
      sockets.push(ws);
      const targets: Array<string | undefined> = [];
      ws.on("message", (data) => {
        const frame = JSON.parse(data.toString()) as { type: string; nonce: string; targetVersion?: string };
        if (frame.type === "upgrade_policy") targets.push(frame.targetVersion);
        if (frame.type !== "machine_challenge") return;
        ws.send(JSON.stringify({
          type: "machine_auth",
          publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
          signature: cryptoSign(null, Buffer.from(frame.nonce, "base64"), privateKey).toString("base64"),
          version, capabilities: [SELF_UPGRADE_CAPABILITY], installMode: "native-service", upgrade,
        }));
      });
      await vi.waitFor(() => expect(targets.length).toBeGreaterThan(0), 5000);
      return { ws, targets };
    };
    const admin = async (method: string, route: string, body?: unknown) => {
      const res = await fetch(`${url}/api/admin/${route}`, {
        method, body: body && JSON.stringify(body), headers: body ? { "content-type": "application/json" } : {},
      });
      expect(res.status, `${method} ${route}`).toBe(200);
      return await res.json() as { events: Array<{ kind: string }>; halted_versions: string[]; next_since: number };
    };
    const publish = async (version: string) => {
      setLatestVersionFetcherForTests(async () => version);
      await refreshLatestWorkerVersion();
    };

    try {
      await publish("0.3.70");
      const canaryId = (await storage.remoteServers.create({ name: "canary" })).id;
      const stableId = (await storage.remoteServers.create({ name: "stable" })).id;
      await admin("PUT", `remote-servers/${canaryId}/upgrade-channel`, { channel: "canary" });
      const canary = await connect(canaryId, "0.3.70", { state: "idle" });
      const stable = await connect(stableId, "0.3.70", { state: "idle" });

      await publish("0.3.71");
      await vi.waitFor(() => expect(canary.targets.at(-1)).toBe("0.3.71"), 5000);
      expect(stable.targets).toEqual([undefined]);

      const { next_since } = await admin("PUT", "worker-rollout", { stable_version: "0.3.71" }).then(() => admin("GET", "worker-rollout"));
      await vi.waitFor(() => expect(stable.targets.at(-1)).toBe("0.3.71"), 5000);

      // The canary restarts into the old build: the rollback arrives with its handshake.
      canary.ws.close();
      await connect(canaryId, "0.3.70", { state: "rolled-back", targetVersion: "0.3.71", badVersions: ["0.3.71"] });
      await vi.waitFor(() => expect(stable.targets.at(-1)).toBeUndefined(), 5000);
      const after = await admin("GET", `worker-rollout?since=${next_since}`);
      expect(after.halted_versions).toEqual(["0.3.71"]);
      expect(after.events.map((e) => e.kind)).toEqual(["rollback", "auto-halt"]);
    } finally {
      for (const ws of sockets) ws.close();
      await server.close();
      await storage.close();
      setLatestVersionFetcherForTests(undefined);
      vi.unstubAllGlobals();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
