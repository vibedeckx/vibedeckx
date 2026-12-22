import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import workerRolloutRoutes from "./worker-rollout-routes.js";
import { createSqliteStorage } from "../storage/sqlite.js";
import type { Storage } from "../storage/types.js";
import type { UpgradePolicyFrame } from "../reverse-connect-types.js";
import { SELF_UPGRADE_CAPABILITY } from "../reverse-connect-capabilities.js";
import { WorkerUpgradeDispatcher } from "../worker-upgrade-dispatcher.js";
import { readWorkerRollout, updateWorkerRollout } from "../worker-upgrade-target.js";
import { primeNpmLatestCacheForTests, setLatestVersionFetcherForTests } from "../worker-latest-version.js";

const ROLLOUT = "/api/admin/worker-rollout";

describe("/api/admin/worker-rollout", () => {
  let dir: string;
  let storage: Storage;
  let app: FastifyInstance;
  let connected: Set<string>;
  let sent: Array<{ id: string; frame: UpgradePolicyFrame }>;
  let published: "published" | "missing" | "unknown";

  async function build(authEnabled = false) {
    const manager = {
      isConnected: (id: string) => connected.has(id),
      connectedServerIds: () => [...connected],
      sendControlFrame: (id: string, frame: UpgradePolicyFrame) => {
        sent.push({ id, frame });
        return true;
      },
    };
    const instance = Fastify();
    instance.decorate("authEnabled", authEnabled);
    instance.decorate("storage", storage);
    instance.decorate("reverseConnectManager", manager as never);
    instance.decorate("workerUpgrades", new WorkerUpgradeDispatcher({ storage, manager, env: {} }));
    instance.decorate("uiBuildId", "build-1");
    await instance.register(workerRolloutRoutes, { checkPublished: async () => published });
    await instance.ready();
    return instance;
  }

  async function machine(name: string, version = "0.3.65", userId?: string): Promise<string> {
    const { id } = await storage.remoteServers.create({ name }, userId);
    await storage.remoteServers.updateWorkerVersion(id, version, [SELF_UPGRADE_CAPABILITY]);
    await storage.remoteServers.updateWorkerUpgradeReport(id, { installMode: "native-service", upgrade: { state: "idle" } });
    connected.add(id);
    return id;
  }

  const get = async (query = "") => (await app.inject({ method: "GET", url: `${ROLLOUT}${query}` })).json();
  const put = (payload: unknown) => app.inject({ method: "PUT", url: ROLLOUT, payload: payload as object });

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-wroll-"));
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    connected = new Set();
    sent = [];
    published = "published";
    primeNpmLatestCacheForTests("0.3.70");
    app = await build();
  });

  afterEach(async () => {
    await app.close();
    await storage.close();
    setLatestVersionFetcherForTests(undefined);
    rmSync(dir, { recursive: true, force: true });
  });

  it("hides every route from tenants when no operator key is configured", async () => {
    await app.close();
    app = await build(true);
    const id = await machine("m");
    for (const [method, url, payload] of [
      ["GET", ROLLOUT, undefined],
      ["PUT", ROLLOUT, { halt: "0.3.70" }],
      ["GET", "/api/admin/remote-servers?user_id=local", undefined],
      ["PUT", `/api/admin/remote-servers/${id}/upgrade-channel`, { channel: "canary" }],
    ] as const) {
      const res = await app.inject({ method, url, payload, headers: { "x-vibedeckx-api-key": "guess", authorization: "Bearer user-jwt" } });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
    expect((await readWorkerRollout(storage)).haltedVersions).toEqual([]);
    expect((await storage.remoteServers.getById(id))!.upgrade_channel).toBe("stable");
  });

  it("confirms a version and pushes it to the stable ring", async () => {
    const id = await machine("stable-box");
    const res = await put({ stable_version: "v0.3.69" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ stable_version: "0.3.69", policies_sent: 1 });
    expect(sent).toEqual([{ id, frame: { type: "upgrade_policy", targetVersion: "0.3.69", allowed: true } }]);
    // Confirming it again is not another event.
    await put({ stable_version: "0.3.69" });
    expect((await get()).events).toMatchObject([{ kind: "confirm", version: "0.3.69", machine_id: null }]);
  });

  it("rejects a version that is missing from npm, unverifiable, or malformed", async () => {
    published = "missing";
    expect((await put({ stable_version: "0.3.99" })).statusCode).toBe(400);
    published = "unknown";
    expect((await put({ stable_version: "0.3.69" })).statusCode).toBe(502);
    published = "published";
    for (const body of [
      {}, [], { stable_version: "latest" }, { stable_version: "1.0.0+build" }, { stable_version: "" }, { halt: 5 },
      { stableVersion: "0.3.69" }, { halt: "1.0.0", unhalt: "1.0.0" },
    ]) {
      expect((await put(body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    // MIN_WORKER_VERSION is 0.0.0 today; a prerelease of it is the one version below.
    expect((await put({ stable_version: "0.0.0-rc.1" })).json().error).toMatch(/MIN_WORKER_VERSION/);
    expect(await readWorkerRollout(storage)).toEqual({ haltedVersions: [] });
    expect((await get()).events).toEqual([]);
  });

  it("halts and unhalts; a halted version cannot be confirmed", async () => {
    const id = await machine("box");
    await put({ stable_version: "0.3.69" });
    sent = [];
    expect((await put({ halt: "0.3.69" })).json()).toMatchObject({ halted_versions: ["0.3.69"], stable_version: "0.3.69" });
    expect(sent).toEqual([{ id, frame: { type: "upgrade_policy", allowed: false } }]);
    expect((await put({ stable_version: "0.3.69" })).statusCode).toBe(409);
    expect((await put({ unhalt: "0.3.69" })).json().halted_versions).toEqual([]);
    expect(sent.at(-1)!.frame.targetVersion).toBe("0.3.69");
    expect((await put({ stable_version: null })).json().stable_version).toBeNull();
    expect((await get()).events.map((e: { kind: string }) => e.kind)).toEqual(["confirm", "halt", "unhalt", "unconfirm"]);
  });

  it("an admin halt voids the request of an offline machine", async () => {
    const id = await machine("away");
    await put({ stable_version: "0.3.69" });
    connected.delete(id);
    await storage.remoteServers.setUpgradeRequest(id, { targetVersion: "0.3.69", requestedAt: 10 });
    await put({ halt: "0.3.69" });
    await put({ unhalt: "0.3.69" });
    expect((await storage.remoteServers.getById(id))!.upgrade_request).toBeUndefined();
  });

  it("reports version counts, rollbacks and canaries", async () => {
    const canary = await machine("canary-box", "0.3.70");
    await machine("old", "0.3.65");
    connected.delete(canary);
    await storage.remoteServers.setUpgradeChannel(canary, "canary");
    await app.workerUpgrades.handleStatusFrame(canary, {
      type: "status", ready: true, installMode: "native-service",
      upgrade: { state: "rolled-back", targetVersion: "0.3.71", error: "boom", badVersions: ["0.3.71"] },
    });
    const body = await get();
    expect(body).toMatchObject({
      npm_latest: "0.3.70",
      halted_versions: ["0.3.71"],
      versions: [
        { version: "0.3.71", machines: 0, rollbacks: 1, rolled_back_machines: 1 },
        { version: "0.3.70", machines: 1, connected: 0, canary: 1, rollbacks: 0 },
        { version: "0.3.65", machines: 1, connected: 1, canary: 0 },
      ],
      canary_machines: [{
        id: canary, name: "canary-box", version: "0.3.70", connected: false, self_upgrade: true,
        upgrade: { state: "rolled-back", target_version: "0.3.71", error: "boom", bad_versions: ["0.3.71"] },
        pushed_version: null, no_push_reason: "up-to-date",
      }],
    });
    expect(body.events).toMatchObject([
      { kind: "rollback", version: "0.3.71", machine_id: canary, machine_name: "canary-box", detail: "boom" },
      { kind: "auto-halt", version: "0.3.71", machine_id: canary },
    ]);
  });

  it("returns only events after `since`, a page at a time", async () => {
    expect(await get("?since=0")).toMatchObject({ events: [], events_has_more: false, next_since: 0 });
    await put({ halt: "0.3.1" });
    const first = await get();
    await put({ halt: "0.3.2" });
    const second = await get(`?since=${first.next_since}`);
    expect(second.events).toMatchObject([{ kind: "halt", version: "0.3.2" }]);
    expect(await get(`?since=${second.next_since}`)).toMatchObject({ events: [], next_since: second.next_since });

    await updateWorkerRollout(storage, (r, emit) => {
      for (let i = 0; i < 250; i++) emit({ kind: "halt", version: `1.0.${i}` });
      return r;
    });
    const page = await get(`?since=${second.next_since}`);
    expect(page.events).toHaveLength(200);
    expect(page.events_has_more).toBe(true);
    const rest = await get(`?since=${page.next_since}`);
    expect(rest.events).toHaveLength(50);
    expect(rest.events_has_more).toBe(false);
    expect(rest.events.at(-1).version).toBe("1.0.249");

    for (const bad of ["-1", "abc", "2026-12-22"]) {
      expect((await app.inject({ method: "GET", url: `${ROLLOUT}?since=${bad}` })).statusCode).toBe(400);
    }
  });

  it("moves a machine between rings and pushes the ring's version", async () => {
    const id = await machine("mover", "0.3.65", "user-1");
    await machine("other", "0.3.65", "user-2");
    const listed = await app.inject({ method: "GET", url: "/api/admin/remote-servers?user_id=user-1" });
    expect(listed.json().machines).toMatchObject([{ id, name: "mover", channel: "stable" }]);
    expect((await app.inject({ method: "GET", url: "/api/admin/remote-servers" })).statusCode).toBe(400);

    const url = `/api/admin/remote-servers/${id}/upgrade-channel`;
    const res = await app.inject({ method: "PUT", url, payload: { channel: "canary" } });
    expect(res.json().machine).toMatchObject({ id, channel: "canary", pushed_version: "0.3.70" });
    expect(sent.at(-1)).toEqual({ id, frame: { type: "upgrade_policy", targetVersion: "0.3.70", allowed: true } });

    expect((await app.inject({ method: "PUT", url, payload: { channel: "beta" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "PUT", url })).statusCode).toBe(400);
    expect((await app.inject({ method: "PUT", url: "/api/admin/remote-servers/nope/upgrade-channel", payload: { channel: "canary" } })).statusCode).toBe(404);
  });
});
