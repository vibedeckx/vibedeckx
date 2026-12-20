import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { createSqliteStorage } from "./storage/sqlite.js";
import type { Storage } from "./storage/types.js";
import {
  BUILTIN_WORKER_SUPERVISOR,
  builtinWorkerArgs,
  builtinWorkerEnv,
  builtinWorkerHubUrl,
  ensureBuiltinRemoteServer,
  isBuiltinWorkerEnabled,
  migrateLocalProjectsToBuiltin,
  reportStrandedLocalProjects,
  startBuiltinWorker,
} from "./builtin-worker.js";
import remoteServerRoutes from "./routes/remote-server-routes.js";
import { WorkerUpgradeDispatcher } from "./worker-upgrade-dispatcher.js";
import type { Storage as UpgradeStorage } from "./storage/types.js";

const offlineWorkerUpgrades = (storage: UpgradeStorage) =>
  new WorkerUpgradeDispatcher({
    storage,
    manager: { isConnected: () => false, connectedServerIds: () => [], sendControlFrame: () => false },
    env: {},
  });

describe("built-in worker", () => {
  let storage: Storage;
  let dir: string;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-builtin-"));
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
  });

  afterEach(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates one 'This machine' server and reuses it on later starts", async () => {
    const first = await ensureBuiltinRemoteServer(storage);
    const second = await ensureBuiltinRemoteServer(storage);
    expect(second).toBe(first);
    const servers = await storage.remoteServers.getAll();
    expect(servers.map((s) => s.name)).toEqual(["This machine"]);
  });

  it("recreates the server when the stored id points at nothing", async () => {
    const first = await ensureBuiltinRemoteServer(storage);
    await storage.remoteServers.delete(first);
    const second = await ensureBuiltinRemoteServer(storage);
    expect(second).not.toBe(first);
    expect(await storage.remoteServers.getById(second)).toBeDefined();
  });

  it("moves a hub-local project onto the built-in machine, idempotently", async () => {
    const serverId = await ensureBuiltinRemoteServer(storage);
    const other = await storage.remoteServers.create({ name: "laptop" });
    await storage.projects.create({ id: "p1", name: "p1", path: "/repo/p1" });
    await storage.projectRemotes.add({ project_id: "p1", remote_server_id: other.id, remote_path: "/elsewhere" });
    await storage.projects.create({ id: "p2", name: "p2", path: null });
    await storage.scheduledTasks.create({
      id: "s1", project_id: "p1", name: "n", cron_expr: "0 0 * * *", timezone: "UTC",
      target: "local", content: "echo hi",
    } as never);

    expect(await migrateLocalProjectsToBuiltin(storage, serverId)).toBe(1);
    expect(await migrateLocalProjectsToBuiltin(storage, serverId)).toBe(0);

    const p1 = await storage.projects.getById("p1");
    expect(p1?.path).toBeNull();
    expect(p1?.agent_mode).toBe(serverId);
    expect(p1?.executor_mode).toBe(serverId);
    const remotes = await storage.projectRemotes.getByProject("p1");
    // The directory the project used to run in becomes its primary machine.
    expect(remotes.map((r) => [r.remote_server_id, r.remote_path])).toEqual([
      [serverId, "/repo/p1"],
      [other.id, "/elsewhere"],
    ]);
    expect((await storage.scheduledTasks.getById("s1"))?.target).toBe(serverId);
    expect(await storage.projectRemotes.getByProject("p2")).toEqual([]);
  });

  it("leaves agent/executor modes that already aimed at another machine", async () => {
    const serverId = await ensureBuiltinRemoteServer(storage);
    const other = await storage.remoteServers.create({ name: "laptop" });
    await storage.projects.create({
      id: "h1", name: "h1", path: "/repo/h1", agent_mode: other.id, executor_mode: "local",
    });
    await storage.projectRemotes.add({ project_id: "h1", remote_server_id: other.id, remote_path: "/elsewhere" });

    await migrateLocalProjectsToBuiltin(storage, serverId);

    const h1 = await storage.projects.getById("h1");
    expect(h1?.agent_mode).toBe(other.id);
    expect(h1?.executor_mode).toBe(serverId);
  });

  it("names projects left with a hub-local path and drops hub-local preview links", async () => {
    await storage.projects.create({ id: "p-old", name: "Old", path: "/srv/old" });
    await storage.projects.create({ id: "p-new", name: "New", path: null });
    await storage.previewLinks.upsert({ projectId: "p-old", targetId: "local", port: 3000, userId: "local" });
    const kept = await storage.previewLinks.upsert({ projectId: "p-new", targetId: "box", port: 3000, userId: "local" });
    const lines: string[] = [];
    expect(await reportStrandedLocalProjects(storage, (line) => lines.push(line))).toBe(1);
    expect(lines.join("\n")).toContain('"Old" (/srv/old)');
    expect(lines.join("\n")).not.toContain("New");
    expect((await storage.previewLinks.listByProject("p-old")).length).toBe(0);
    expect((await storage.previewLinks.getBySlug(kept.slug))?.target_id).toBe("box");

    // The operator follows the advice: a machine linked by hand, path left in place.
    const box = await storage.remoteServers.create({ name: "box" });
    await storage.projectRemotes.add({ project_id: "p-old", remote_server_id: box.id, remote_path: "/srv/old" });
    lines.length = 0;
    expect(await reportStrandedLocalProjects(storage, (line) => lines.push(line))).toBe(0);
    expect(lines).toEqual([]);
    expect((await storage.projects.getById("p-old"))?.path).toBe("/srv/old");

    // Or the built-in worker moves it → silent too.
    await storage.projects.create({ id: "p-other", name: "Other", path: "/srv/other" });
    await migrateLocalProjectsToBuiltin(storage, await ensureBuiltinRemoteServer(storage));
    lines.length = 0;
    expect(await reportStrandedLocalProjects(storage, (line) => lines.push(line))).toBe(0);
    expect(lines).toEqual([]);
  });

  it("starts on solo hubs, plain TLS included, but not under --auth, --no-local-projects or mTLS", () => {
    const base = { authEnabled: false, noLocalProjects: false };
    expect(isBuiltinWorkerEnabled(base)).toBe(true);
    expect(isBuiltinWorkerEnabled({ ...base, tls: { cert: "c", key: "k" } })).toBe(true);
    expect(isBuiltinWorkerEnabled({ ...base, tls: { cert: "c", key: "k", clientCA: "ca" } })).toBe(false);
    expect(isBuiltinWorkerEnabled({ ...base, authEnabled: true })).toBe(false);
    expect(isBuiltinWorkerEnabled({ ...base, noLocalProjects: true })).toBe(false);
  });

  it("re-pins the worker's identity, since the hub minted its token", () => {
    const args = builtinWorkerArgs("/bin.js", { serverId: "s", dataDir: "/d", tokenFile: "/d/t" }, "http://127.0.0.1:1");
    expect(args).toContain("--force");
    expect(args.slice(0, 2)).toEqual(["/bin.js", "connect"]);
  });

  it.each([
    ["127.0.0.1", "http://127.0.0.1:5173"],
    ["0.0.0.0", "http://127.0.0.1:5173"],
    ["localhost", "http://127.0.0.1:5173"],
    ["::", "http://[::1]:5173"],
    ["::1", "http://[::1]:5173"],
    ["100.64.1.2", "http://100.64.1.2:5173"],
    ["fd00::5", "http://[fd00::5]:5173"],
  ])("dials the hub bound to %s at %s", (bind, url) => {
    expect(builtinWorkerHubUrl(bind, 5173)).toBe(url);
  });

  it("stops the worker by closing stdin alone", async () => {
    // Stand-in for `vibedeckx connect`: a clean exit on stdin close, a
    // distinguishable one if it is also signalled.
    const entry = path.join(dir, "fake-worker.cjs");
    const signalled = path.join(dir, "signalled");
    writeFileSync(entry, [
      `process.on('SIGTERM', () => { require('fs').writeFileSync(${JSON.stringify(signalled)}, ''); process.exit(3); });`,
      // Like the real worker, cleanup takes a moment — long enough for a
      // stray second signal to land.
      "process.stdin.on('end', () => setTimeout(() => process.exit(0), 200));",
      "process.stdin.resume();",
    ].join("\n"));
    const logs: string[] = [];
    const handle = startBuiltinWorker({
      prepared: { serverId: "s", dataDir: dir, tokenFile: path.join(dir, "t") },
      hubUrl: "http://127.0.0.1:1",
      entry,
      log: (line) => logs.push(line),
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await handle.stop();
    expect(existsSync(signalled)).toBe(false);
    expect(logs.some((line) => line.includes("restarting"))).toBe(false);
  });

  it("strips settings that would point the worker child at another hub or data dir", () => {
    const env = builtinWorkerEnv({
      PATH: "/bin",
      ANTHROPIC_API_KEY: "k",
      VIBEDECKX_CONNECT_TO: "https://elsewhere",
      VIBEDECKX_CONNECT_TOKEN: "t",
      VIBEDECKX_DATA_DIR: "/other",
      VIBEDECKX_SUPERVISOR: "systemd",
    });
    expect(env).toEqual({ PATH: "/bin", ANTHROPIC_API_KEY: "k", VIBEDECKX_SUPERVISOR: BUILTIN_WORKER_SUPERVISOR });
  });

  describe("remote-server routes", () => {
    let app: FastifyInstance;
    let builtinId: string;

    beforeEach(async () => {
      builtinId = await ensureBuiltinRemoteServer(storage);
      await storage.remoteServers.create({ name: "laptop" });
      app = Fastify();
      app.decorate("storage", storage);
      app.decorate("builtinRemoteServerId", builtinId);
      app.decorate("reverseConnectManager", { isConnected: () => false } as never);
      app.decorate("workerUpgrades", offlineWorkerUpgrades(storage));
      await app.register(remoteServerRoutes);
      await app.ready();
    });

    afterEach(async () => {
      await app.close();
    });

    it("flags the built-in machine in the list", async () => {
      const res = await app.inject({ method: "GET", url: "/api/remote-servers" });
      const flags = Object.fromEntries(res.json().map((s: { name: string; builtin: boolean }) => [s.name, s.builtin]));
      expect(flags).toEqual({ "This machine": true, laptop: false });
    });

    it.each([
      ["DELETE", ""],
      ["POST", "/connect-token/rotate"],
      ["DELETE", "/connect-token"],
    ] as const)("refuses %s %s on the built-in machine", async (method, suffix) => {
      const res = await app.inject({ method, url: `/api/remote-servers/${builtinId}${suffix}` });
      expect(res.statusCode).toBe(409);
      expect(await storage.remoteServers.getById(builtinId)).toBeDefined();
    });

    it("answers rotate for an unknown server with 404, not the built-in guard", async () => {
      const res = await app.inject({ method: "POST", url: "/api/remote-servers/nope/connect-token/rotate" });
      expect(res.statusCode).toBe(404);
    });
  });

  it("treats the machine as ordinary when the hub runs no built-in worker", async () => {
    const id = await ensureBuiltinRemoteServer(storage);
    const app = Fastify();
    app.decorate("storage", storage);
    app.decorate("builtinRemoteServerId", null);
    app.decorate("reverseConnectManager", { isConnected: () => false } as never);
    app.decorate("workerUpgrades", offlineWorkerUpgrades(storage));
    await app.register(remoteServerRoutes);
    await app.ready();
    try {
      const list = await app.inject({ method: "GET", url: "/api/remote-servers" });
      expect(list.json()[0].builtin).toBe(false);
      const rotate = await app.inject({ method: "POST", url: `/api/remote-servers/${id}/connect-token/rotate` });
      expect(rotate.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});
