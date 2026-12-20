import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { createSqliteStorage } from "../storage/sqlite.js";
import type { Storage } from "../storage/types.js";
import remoteServerRoutes, { primeNpmLatestCacheForTests } from "./remote-server-routes.js";
import { WorkerUpgradeDispatcher } from "../worker-upgrade-dispatcher.js";
import { SELF_UPGRADE_CAPABILITY } from "../reverse-connect-capabilities.js";
import { updateWorkerRollout } from "../worker-upgrade-target.js";
import type { UpgradePolicyFrame } from "../reverse-connect-types.js";

describe("PUT /api/remote-servers/:id cross-remote access", () => {
  let app: FastifyInstance;
  let storage: Storage;
  let dir: string;
  let serverId: string;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-rsr-"));
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    const created = await storage.remoteServers.create({ name: "b" });
    serverId = created.id;

    app = Fastify();
    app.decorate("storage", storage);
    app.decorate("reverseConnectManager", { isConnected: () => false } as never);
    await app.register(remoteServerRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const put = (payload: unknown) =>
    app.inject({ method: "PUT", url: `/api/remote-servers/${serverId}`, payload: payload as object });

  it("persists a tier change and echoes it back", async () => {
    const res = await put({ crossRemoteAccess: "read" });
    expect(res.statusCode).toBe(200);
    expect(res.json().cross_remote_access).toBe("read");

    const stored = await storage.remoteServers.getById(serverId);
    expect(stored?.cross_remote_access).toBe("read");
  });

  it("rejects an invalid tier value", async () => {
    const res = await put({ crossRemoteAccess: "root" });
    expect(res.statusCode).toBe(400);

    const stored = await storage.remoteServers.getById(serverId);
    expect(stored?.cross_remote_access).toBe("off");
  });

  it("leaves the tier alone when the field is omitted", async () => {
    await put({ crossRemoteAccess: "exec" });
    const res = await put({ name: "renamed" });
    expect(res.json().cross_remote_access).toBe("exec");
  });

  it("never returns the api key", async () => {
    const res = await put({ crossRemoteAccess: "read" });
    expect(res.json().api_key).toBeUndefined();
  });
});

describe("inbound server lifecycle (create → id → connect token)", () => {
  let app: FastifyInstance;
  let storage: Storage;
  let dir: string;
  const connected = new Set<string>();

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-rsr-"));
    connected.clear();
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    app = Fastify();
    app.decorate("storage", storage);
    app.decorate("reverseConnectManager", {
      isConnected: (id: string) => connected.has(id),
      unregisterConnection: (id: string) => { connected.delete(id); },
    } as never);
    await app.register(remoteServerRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates a server from a bare name and returns the server object directly", async () => {
    const res = await app.inject({ method: "POST", url: "/api/remote-servers", payload: { name: "worker-1" } });
    expect(res.statusCode).toBe(201);
    const server = res.json();
    // Contract: the handler replies with the sanitized server itself, not { server } —
    // the UI reads .id off this response to drive the token flow.
    expect(server.id).toBeTypeOf("string");
    expect(server.name).toBe("worker-1");
    expect(server.api_key).toBeUndefined();
    expect(server.connect_token).toBeUndefined();
  });

  it("rejects a missing name", async () => {
    const res = await app.inject({ method: "POST", url: "/api/remote-servers", payload: {} });
    expect(res.statusCode).toBe(400);
  });

  it("generates a connect token + command for the created server", async () => {
    const created = await app.inject({ method: "POST", url: "/api/remote-servers", payload: { name: "worker-2" } });
    const id = created.json().id as string;

    const res = await app.inject({ method: "POST", url: `/api/remote-servers/${id}/connect-token` });
    expect(res.statusCode).toBe(200);
    const { token, connectCommand, installCommand } = res.json();
    expect(token).toBeTypeOf("string");
    expect(token.length).toBeGreaterThan(0);
    expect(connectCommand).toContain("connect --connect-to");
    // The service install takes the same arguments, behind `connect install`.
    expect(installCommand).toBe(connectCommand.replace(" connect --", " connect install --"));
    expect(connectCommand).toContain(`--token ${token}`);

    // Token is persisted and resolvable — the worker will authenticate with it.
    const byToken = await storage.remoteServers.getByToken(token);
    expect(byToken?.id).toBe(id);
  });

  it("returns the same token on repeat connect-token reads", async () => {
    const created = await app.inject({ method: "POST", url: "/api/remote-servers", payload: { name: "worker-4" } });
    const id = created.json().id as string;

    const first = await app.inject({ method: "POST", url: `/api/remote-servers/${id}/connect-token` });
    const second = await app.inject({ method: "POST", url: `/api/remote-servers/${id}/connect-token` });
    expect(second.statusCode).toBe(200);
    // The connect command handed out to a worker must stay stable — re-opening
    // the token dialog is a read, not a rotation.
    expect(second.json().token).toBe(first.json().token);
    expect(second.json().connectCommand).toBe(first.json().connectCommand);
  });

  it("connect-token/rotate issues a new token and invalidates the old one", async () => {
    const created = await app.inject({ method: "POST", url: "/api/remote-servers", payload: { name: "worker-5" } });
    const id = created.json().id as string;

    const old = (await app.inject({ method: "POST", url: `/api/remote-servers/${id}/connect-token` })).json().token;
    const res = await app.inject({ method: "POST", url: `/api/remote-servers/${id}/connect-token/rotate` });
    expect(res.statusCode).toBe(200);
    const { token, connectCommand } = res.json();
    expect(token).not.toBe(old);
    expect(connectCommand).toContain(`--token ${token}`);

    expect(await storage.remoteServers.getByToken(old)).toBeUndefined();
    expect((await storage.remoteServers.getByToken(token))?.id).toBe(id);

    // Subsequent reads return the rotated token, not another new one.
    const after = await app.inject({ method: "POST", url: `/api/remote-servers/${id}/connect-token` });
    expect(after.json().token).toBe(token);
  });

  it("404s on connect-token read/rotate for an unknown server", async () => {
    for (const route of ["connect-token", "connect-token/rotate"]) {
      const res = await app.inject({ method: "POST", url: `/api/remote-servers/nope/${route}` });
      expect(res.statusCode).toBe(404);
    }
  });

  it("revokes the connect token via DELETE", async () => {
    const created = await app.inject({ method: "POST", url: "/api/remote-servers", payload: { name: "worker-6" } });
    const id = created.json().id as string;

    const token = (await app.inject({ method: "POST", url: `/api/remote-servers/${id}/connect-token` })).json().token;
    const res = await app.inject({ method: "DELETE", url: `/api/remote-servers/${id}/connect-token` });
    expect(res.statusCode).toBe(200);
    expect(res.json().success).toBe(true);
    expect(await storage.remoteServers.getByToken(token)).toBeUndefined();

    // DELETE /:id must still delete the server itself, not be shadowed by the above.
    const del = await app.inject({ method: "DELETE", url: `/api/remote-servers/${id}` });
    expect(del.statusCode).toBe(200);
  });

  it("refuses to delete a server that projects still link, instead of tripping the foreign key", async () => {
    const created = await app.inject({ method: "POST", url: "/api/remote-servers", payload: { name: "worker-7" } });
    const id = created.json().id as string;
    await storage.projects.create({ id: "p1", name: "Alpha", path: null });
    await storage.projects.create({ id: "p2", name: "Beta", path: null });
    await storage.projectRemotes.add({ project_id: "p1", remote_server_id: id, remote_path: "/srv/a" });
    await storage.projectRemotes.add({ project_id: "p2", remote_server_id: id, remote_path: "/srv/b" });

    const refused = await app.inject({ method: "DELETE", url: `/api/remote-servers/${id}` });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toEqual({
      error: "worker-7 is still attached to 2 projects: Alpha, Beta. Unlink it from each project first.",
      errorCode: "remote-server-in-use",
      projects: expect.arrayContaining([{ id: "p1", name: "Alpha" }, { id: "p2", name: "Beta" }]),
    });
    expect(await storage.remoteServers.getById(id)).toBeTruthy();

    await storage.projectRemotes.remove((await storage.projectRemotes.getByProjectAndServer("p1", id))!.id);
    await storage.projectRemotes.remove((await storage.projectRemotes.getByProjectAndServer("p2", id))!.id);
    const deleted = await app.inject({ method: "DELETE", url: `/api/remote-servers/${id}` });
    expect(deleted.statusCode).toBe(200);
    expect(await storage.remoteServers.getById(id)).toBeUndefined();
  });

  it("refuses to delete a connected server until its worker goes offline", async () => {
    const created = await app.inject({ method: "POST", url: "/api/remote-servers", payload: { name: "worker-8" } });
    const id = created.json().id as string;
    connected.add(id);

    const refused = await app.inject({ method: "DELETE", url: `/api/remote-servers/${id}` });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().errorCode).toBe("remote-server-online");
    expect(await storage.remoteServers.getById(id)).toBeTruthy();

    connected.delete(id);
    const deleted = await app.inject({ method: "DELETE", url: `/api/remote-servers/${id}` });
    expect(deleted.statusCode).toBe(200);
    expect(await storage.remoteServers.getById(id)).toBeUndefined();
  });

  it("lets a token revoke disconnect a worker so the server can then be deleted", async () => {
    const created = await app.inject({ method: "POST", url: "/api/remote-servers", payload: { name: "worker-9" } });
    const id = created.json().id as string;
    await app.inject({ method: "POST", url: `/api/remote-servers/${id}/connect-token` });
    connected.add(id);

    await app.inject({ method: "DELETE", url: `/api/remote-servers/${id}/connect-token` });
    expect(connected.has(id)).toBe(false);
    const deleted = await app.inject({ method: "DELETE", url: `/api/remote-servers/${id}` });
    expect(deleted.statusCode).toBe(200);
  });

  it("reports reverse-connect status on /test", async () => {
    const created = await app.inject({ method: "POST", url: "/api/remote-servers", payload: { name: "worker-3" } });
    const id = created.json().id as string;

    const res = await app.inject({ method: "POST", url: `/api/remote-servers/${id}/test` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: false, status: "offline" });
  });
});

describe("GET /api/remote-servers worker upgrade annotation", () => {
  let app: FastifyInstance;
  let storage: Storage;
  let dir: string;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-rsr-"));
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    app = Fastify();
    app.decorate("storage", storage);
    const manager = { isConnected: () => false, connectedServerIds: () => [], sendControlFrame: () => false };
    app.decorate("reverseConnectManager", manager as never);
    app.decorate("workerUpgrades", new WorkerUpgradeDispatcher({ storage, manager, env: {} }));
    await app.register(remoteServerRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("annotates each server with its update status against the cached npm latest", async () => {
    primeNpmLatestCacheForTests("0.3.3");
    const behind = await storage.remoteServers.create({ name: "behind" });
    const current = await storage.remoteServers.create({ name: "current" });
    await storage.remoteServers.create({ name: "silent" });
    await storage.remoteServers.updateWorkerVersion(behind.id, "0.3.1", []);
    await storage.remoteServers.updateWorkerVersion(current.id, "0.3.3", ["http:GET /x"]);

    const res = await app.inject({ method: "GET", url: "/api/remote-servers" });
    expect(res.statusCode).toBe(200);
    const byName = Object.fromEntries(
      (res.json() as Array<{ name: string; worker_version?: string; worker_update_status: string; latest_worker_version?: string; connect_token?: string }>)
        .map((s) => [s.name, s]),
    );
    expect(byName.behind.worker_update_status).toBe("behind-latest");
    expect(byName.behind.worker_version).toBe("0.3.1");
    expect(byName.behind.latest_worker_version).toBe("0.3.3");
    expect(byName.current.worker_update_status).toBe("current");
    expect(byName.silent.worker_update_status).toBe("unreported");
    expect(byName.silent.connect_token).toBeUndefined();
  });
});

describe("worker auto-upgrade user API", () => {
  let app: FastifyInstance;
  let storage: Storage;
  let dir: string;
  let box: string;
  let theirs: string;
  let connected: Set<string>;
  let sent: Array<{ id: string; frame: UpgradePolicyFrame }>;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-rsr-upg-"));
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    connected = new Set();
    sent = [];
    box = (await storage.remoteServers.create({ name: "box" }, "local")).id;
    theirs = (await storage.remoteServers.create({ name: "theirs" }, "someone-else")).id;
    for (const id of [box, theirs]) {
      await storage.remoteServers.updateWorkerVersion(id, "0.3.65", [SELF_UPGRADE_CAPABILITY]);
      await storage.remoteServers.updateWorkerUpgradeReport(id, { installMode: "native-service", upgrade: { state: "idle" } });
      connected.add(id);
    }
    await updateWorkerRollout(storage, (r) => ({ ...r, stableVersion: "0.3.69" }));

    const manager = {
      isConnected: (id: string) => connected.has(id),
      connectedServerIds: () => [...connected],
      sendControlFrame: (id: string, frame: UpgradePolicyFrame) => {
        if (!connected.has(id)) return false;
        sent.push({ id, frame });
        return true;
      },
    };
    app = Fastify();
    app.decorate("storage", storage);
    app.decorate("reverseConnectManager", manager as never);
    app.decorate("workerUpgrades", new WorkerUpgradeDispatcher({ storage, manager, env: {}, getLatest: () => "0.3.70" }));
    await app.register(remoteServerRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const upgrade = (id: string, payload: unknown) =>
    app.inject({ method: "POST", url: `/api/remote-servers/${id}/upgrade`, payload: payload as object });

  it("lists the auto-upgrade fields but never the ring or the raw request", async () => {
    await storage.remoteServers.setUpgradeChannel(box, "canary");
    await storage.remoteServers.setUpgradeRequest(box, { targetVersion: "0.3.70", requestedAt: 1 });
    const res = await app.inject({ method: "GET", url: "/api/remote-servers" });
    const [row] = res.json() as Array<Record<string, unknown>>;
    expect(res.json()).toHaveLength(1); // scoped: "theirs" is not listed
    expect(row.auto_upgrade).toBe(true);
    expect(row.worker_install_mode).toBe("native-service");
    expect(row.worker_upgrade_state).toEqual({ state: "idle" });
    expect(row.self_upgrade_supported).toBe(true);
    expect(row.upgrade_target_version).toBe("0.3.70"); // the canary ring's target
    expect(row).not.toHaveProperty("upgrade_channel");
    expect(row).not.toHaveProperty("upgrade_request");
  });

  it("omits the target when the stable ring has nothing confirmed", async () => {
    await updateWorkerRollout(storage, (r) => ({ haltedVersions: r.haltedVersions }));
    const [row] = (await app.inject({ method: "GET", url: "/api/remote-servers" })).json() as Array<Record<string, unknown>>;
    expect(row).not.toHaveProperty("upgrade_target_version");
  });

  it("PUT autoUpgrade persists the switch and re-sends the policy", async () => {
    const res = await app.inject({ method: "PUT", url: `/api/remote-servers/${box}`, payload: { autoUpgrade: false } });
    expect(res.statusCode).toBe(200);
    expect(res.json().auto_upgrade).toBe(false);
    expect(res.json()).not.toHaveProperty("upgrade_channel");
    expect((await storage.remoteServers.getById(box))!.auto_upgrade).toBe(false);
    expect(sent).toEqual([{ id: box, frame: { type: "upgrade_policy", targetVersion: "0.3.69", allowed: false } }]);

    // Same value again: nothing to re-send.
    await app.inject({ method: "PUT", url: `/api/remote-servers/${box}`, payload: { autoUpgrade: false } });
    expect(sent).toHaveLength(1);
  });

  it("PUT rejects a non-boolean autoUpgrade and another user's machine", async () => {
    expect((await app.inject({ method: "PUT", url: `/api/remote-servers/${box}`, payload: { autoUpgrade: "no" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "PUT", url: `/api/remote-servers/${theirs}`, payload: { autoUpgrade: false } })).statusCode).toBe(404);
    expect((await storage.remoteServers.getById(theirs))!.auto_upgrade).toBe(true);
    expect(sent).toEqual([]);
  });

  it("update: records the click against the ring's target and sends an allowed policy", async () => {
    await storage.remoteServers.update(box, { auto_upgrade: false });
    const res = await upgrade(box, { action: "update" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ success: true, targetVersion: "0.3.69", delivered: true });
    const frame = sent.at(-1)!.frame;
    expect(frame).toMatchObject({ type: "upgrade_policy", targetVersion: "0.3.69", allowed: true });
    expect(frame.requestedAt).toBeGreaterThan(0);
    expect(frame.retry).toBeUndefined();
  });

  it("update cannot reach past the ring: no confirmed version, or a halted one, is refused", async () => {
    await updateWorkerRollout(storage, () => ({ haltedVersions: [] }));
    let res = await upgrade(box, { action: "update" });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ errorCode: "no-upgrade-target", reason: "no-stable-version" });

    await updateWorkerRollout(storage, () => ({ stableVersion: "0.3.69", haltedVersions: ["0.3.69"] }));
    res = await upgrade(box, { action: "update" });
    expect(res.json()).toMatchObject({ errorCode: "no-upgrade-target", reason: "halted" });
    expect((await storage.remoteServers.getById(box))!.upgrade_request).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it("retry: marks the request as a retry", async () => {
    const res = await upgrade(box, { action: "retry" });
    expect(res.statusCode).toBe(200);
    expect(sent.at(-1)!.frame).toMatchObject({ targetVersion: "0.3.69", allowed: true, retry: true });
  });

  it("restart-now: only for a staged target, and keeps the Update click that allowed it", async () => {
    await storage.remoteServers.update(box, { auto_upgrade: false });
    let res = await upgrade(box, { action: "restart-now" });
    expect(res.statusCode).toBe(409);
    expect(res.json().errorCode).toBe("upgrade-not-staged");

    await upgrade(box, { action: "update" });
    const requestedAt = sent.at(-1)!.frame.requestedAt;
    // Staged, but for some other version: still refused.
    await storage.remoteServers.updateWorkerUpgradeReport(box, { installMode: "native-service", upgrade: { state: "waiting-idle", targetVersion: "0.3.68" } });
    expect((await upgrade(box, { action: "restart-now" })).statusCode).toBe(409);

    await storage.remoteServers.updateWorkerUpgradeReport(box, { installMode: "native-service", upgrade: { state: "waiting-idle", targetVersion: "0.3.69" } });
    res = await upgrade(box, { action: "restart-now" });
    expect(res.statusCode).toBe(200);
    const frame = sent.at(-1)!.frame;
    expect(frame).toMatchObject({ targetVersion: "0.3.69", allowed: true, requestedAt });
    expect(frame.activateRequestedAt).toBeGreaterThan(0);
  });

  it("refuses offline, non-self-upgrading, foreign and malformed requests", async () => {
    expect((await upgrade(box, { action: "explode" })).statusCode).toBe(400);
    expect((await upgrade(box, {})).statusCode).toBe(400);
    expect((await upgrade(theirs, { action: "update" })).statusCode).toBe(404);

    connected.delete(box);
    let res = await upgrade(box, { action: "update" });
    expect(res.statusCode).toBe(409);
    expect(res.json().errorCode).toBe("remote-server-offline");
    connected.add(box);

    await storage.remoteServers.updateWorkerUpgradeReport(box, { installMode: "docker" });
    res = await upgrade(box, { action: "update" });
    expect(res.statusCode).toBe(409);
    expect(res.json().errorCode).toBe("self-upgrade-unsupported");
    expect(sent).toEqual([]);
  });
});
