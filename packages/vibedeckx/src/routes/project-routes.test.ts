import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventBus, type GlobalEvent } from "../event-bus.js";
import { createSqliteStorage } from "../storage/sqlite.js";
import type { Storage } from "../storage/types.js";
import type { RemoteExecutorInfo } from "../server-types.js";
import projectRoutes from "./project-routes.js";

// The hub never runs a project itself: a project lives on machines
// (project_remotes), so no route may give it a hub-local path.
describe("project routes refuse hub-local paths", () => {
  let app: FastifyInstance;
  let storage: Storage;
  let dir: string;
  let events: GlobalEvent[];

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-project-routes-"));
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    app = Fastify({ logger: false });
    app.decorate("authEnabled", false);
    app.decorate("storage", storage);
    const eventBus = new EventBus();
    events = [];
    eventBus.subscribe((event) => events.push(event));
    app.decorate("eventBus", eventBus);
    await app.register(projectRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates a project without a path and refuses one with a path", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "p" } });
    expect(created.statusCode).toBe(201);
    expect(created.json().project.path).toBeNull();

    const local = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "q", path: dir } });
    expect(local.statusCode).toBe(400);
    expect((await storage.projects.getAll()).map((p) => p.name)).toEqual(["p"]);
  });

  // Other tabs/machines of the same user learn about list changes from this
  // event; the owner rides along because a deleted project can't be looked up.
  it("announces project create, update and delete to the owner", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "p" } });
    const id = created.json().project.id as string;
    const remote = await storage.remoteServers.create({ name: "This machine" });
    await storage.projectRemotes.add({ project_id: id, remote_server_id: remote.id, remote_path: dir });
    await app.inject({ method: "PUT", url: `/api/projects/${id}`, payload: { name: "renamed" } });
    await app.inject({ method: "DELETE", url: `/api/projects/${id}` });

    expect(events.filter((e) => e.type === "project:changed")).toEqual([
      { type: "project:changed", projectId: id, change: "created", ownerId: "local" },
      { type: "project:changed", projectId: id, change: "updated", ownerId: "local" },
      { type: "project:changed", projectId: id, change: "deleted", ownerId: "local" },
    ]);
  });

  it("refuses setting a path and leaves the legacy column inert", async () => {
    await storage.projects.create({ id: "legacy", name: "legacy", path: dir });
    const remote = await storage.remoteServers.create({ name: "This machine" });
    await storage.projectRemotes.add({ project_id: "legacy", remote_server_id: remote.id, remote_path: dir });

    const set = await app.inject({ method: "PUT", url: "/api/projects/legacy", payload: { path: "/elsewhere" } });
    expect(set.statusCode).toBe(400);

    // Old clients clearing it still succeed; the hub neither reads nor writes it.
    const cleared = await app.inject({ method: "PUT", url: "/api/projects/legacy", payload: { path: null, name: "renamed" } });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().project.name).toBe("renamed");
    expect(cleared.json().project.path).toBe(dir);
  });

  it("no longer serves the hub's folder picker or its directory listing", async () => {
    await storage.projects.create({ id: "p1", name: "p1", path: null });
    expect((await app.inject({ method: "POST", url: "/api/dialog/select-folder" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/projects/p1/files" })).statusCode).toBe(404);
  });

  it("locates the user's other projects relative to the machine this project's sessions run on", async () => {
    const here = await storage.remoteServers.create({ name: "here" });
    const away = await storage.remoteServers.create({ name: "away" });
    await storage.remoteServers.update(away.id, { cross_remote_access: "read" });
    await storage.projects.create({ id: "cur", name: "cur", agent_mode: here.id });
    await storage.projectRemotes.add({ project_id: "cur", remote_server_id: here.id, remote_path: "/src/cur" });
    await storage.projects.create({ id: "near", name: "near" });
    await storage.projectRemotes.add({ project_id: "near", remote_server_id: here.id, remote_path: "/src/near" });
    await storage.projects.create({ id: "far", name: "far" });
    await storage.projectRemotes.add({ project_id: "far", remote_server_id: away.id, remote_path: "/srv/far" });

    const res = await app.inject({ method: "GET", url: "/api/projects/cur/project-references" });
    expect(res.statusCode).toBe(200);
    expect(res.json().references).toEqual([
      expect.objectContaining({ id: "far", path: "/srv/far", machine: "away", same_machine: false, access: "needs_grant" }),
      expect.objectContaining({ id: "near", path: "/src/near", machine: "here", same_machine: true, access: "local" }),
    ]);

    // The composer's grant chips ride along as a query parameter.
    const granted = await app.inject({ method: "GET", url: `/api/projects/cur/project-references?granted=${away.id}` });
    expect(granted.json().references[0]).toMatchObject({ id: "far", access: "cross_remote" });

    expect((await app.inject({ method: "GET", url: "/api/projects/nope/project-references" })).statusCode).toBe(404);

    // A conversation still running on `away` after the project's default moved
    // back to `here` is located from `away`: `near` is no longer a local path.
    await storage.projectRemotes.add({ project_id: "cur", remote_server_id: away.id, remote_path: "/srv/cur" });
    const sessionId = `remote-${away.id}-cur-abc`;
    await storage.remoteSessionMappings.upsert(sessionId, "cur", away.id, "abc", null);
    const fromSession = await app.inject({
      method: "GET", url: `/api/projects/cur/project-references?sessionId=${encodeURIComponent(sessionId)}`,
    });
    expect(fromSession.json().references).toEqual([
      expect.objectContaining({ id: "far", same_machine: true, access: "local" }),
      expect.objectContaining({ id: "near", same_machine: false, machine: "here" }),
    ]);

    // A session of another project says nothing about this one's machine.
    await storage.projects.create({ id: "elsewhere", name: "elsewhere" });
    await storage.projectRemotes.add({ project_id: "elsewhere", remote_server_id: away.id, remote_path: "/srv/elsewhere" });
    const foreign = `remote-${away.id}-elsewhere-abc`;
    await storage.remoteSessionMappings.upsert(foreign, "elsewhere", away.id, "abc", null);
    const viaForeign = await app.inject({
      method: "GET", url: `/api/projects/cur/project-references?sessionId=${encodeURIComponent(foreign)}`,
    });
    expect(viaForeign.json().references.find((r: { id: string }) => r.id === "near")).toMatchObject({ access: "local" });
  });
});

// Deleting drops only the hub's records, so it must refuse while anything of
// the project runs, and leave nothing behind that would start it again.
describe("project delete guard", () => {
  let app: FastifyInstance;
  let storage: Storage;
  let dir: string;
  let serverId: string;
  let connected: boolean;
  let remoteExecutorMap: Map<string, RemoteExecutorInfo>;
  /** Answer of the worker's alive probe; may run side effects mid-probe. */
  let onProbe: () => Promise<unknown>;
  const starts = { dropProject: vi.fn() };
  const scheduler = { unschedule: vi.fn(), isRunning: vi.fn(() => false) };

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-project-delete-"));
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    connected = true;
    remoteExecutorMap = new Map();
    onProbe = async () => ({ sessions: [] });
    starts.dropProject.mockReset();
    scheduler.unschedule.mockReset();
    scheduler.isRunning.mockReset().mockReturnValue(false);

    await storage.projects.create({ id: "p1", name: "p1", path: null });
    serverId = (await storage.remoteServers.create({ name: "box" })).id;
    await storage.projectRemotes.add({ project_id: "p1", remote_server_id: serverId, remote_path: dir });

    app = Fastify({ logger: false });
    app.decorate("authEnabled", false);
    app.decorate("storage", storage);
    app.decorate("eventBus", new EventBus());
    app.decorate("remoteExecutorMap", remoteExecutorMap);
    app.decorate("remoteExecutorStarts", starts as never);
    app.decorate("scheduler", scheduler as never);
    app.decorate("reverseConnectManager", {
      isConnected: () => connected,
      sendHttpRequest: async () => ({ ok: true, status: 200, data: await onProbe() }),
    } as never);
    await app.register(projectRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const del = () => app.inject({ method: "DELETE", url: "/api/projects/p1" });
  const schedule = (id: string, name: string) => storage.scheduledTasks.create({
    id, project_id: "p1", name, cron_expr: "0 3 * * *", timezone: "UTC",
    run_type: "command", content: "true", cwd_mode: "branch", target: serverId,
  });

  it("refuses while a turn runs, naming it", async () => {
    onProbe = async () => ({ sessions: [{ id: "s", branch: "dev", title: "Fix login", status: "running" }] });
    const res = await del();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ errorCode: "project-busy", sessions: [{ machine: "box", branch: "dev", title: "Fix login" }] });
    expect(await storage.projects.getById("p1")).toBeTruthy();
  });

  it("sees an executor registered while the machines were being asked", async () => {
    const registered = await storage.workspaceRegistry.registerReadyCheckout({
      projectId: "p1", branch: "feat", targetId: serverId, worktreePath: `${dir}-feat`, expectedBranch: "feat",
    });
    await storage.executors.create({ id: "e1", project_id: "p1", workspace_id: registered.workspace.id, name: "dev server", command: "./dev.sh" });
    onProbe = async () => {
      remoteExecutorMap.set("remote-e1-1", { remoteServerId: serverId, remoteProcessId: "1", executorId: "e1", projectId: "p1" });
      return { sessions: [] };
    };
    const res = await del();
    expect(res.statusCode).toBe(409);
    expect(res.json().executors).toEqual([{ machine: "box", kind: "executor", id: "e1", name: "dev server", branch: null }]);
    expect(starts.dropProject).not.toHaveBeenCalled();
  });

  it("names each scheduled run, including one the scheduler is starting", async () => {
    await schedule("s1", "nightly build");
    await schedule("s2", "hourly sync");
    remoteExecutorMap.set("remote-schedule-s1-1", { remoteServerId: serverId, remoteProcessId: "1", executorId: "schedule-s1", projectId: "p1" });
    scheduler.isRunning.mockImplementation((id: string) => id === "s2");
    const res = await del();
    expect(res.statusCode).toBe(409);
    expect(res.json().executors.map((e: { name: string }) => e.name)).toEqual(["nightly build", "hourly sync"]);
  });

  it("unschedules a schedule created while the machines were being asked", async () => {
    await schedule("s1", "a");
    onProbe = async () => {
      await schedule("s2", "b");
      return { sessions: [] };
    };
    expect((await del()).statusCode).toBe(200);
    expect(scheduler.unschedule.mock.calls.map(([id]) => id).sort()).toEqual(["s1", "s2"]);
  });

  it("does not block on a scheduled run of an offline machine", async () => {
    await schedule("s1", "nightly");
    scheduler.isRunning.mockReturnValue(true);
    connected = false;
    expect((await del()).statusCode).toBe(200);
  });

  it("does not block on an executor record of an offline machine", async () => {
    connected = false;
    remoteExecutorMap.set("remote-e1-1", { remoteServerId: serverId, remoteProcessId: "1", executorId: "e1", projectId: "p1" });
    expect((await del()).statusCode).toBe(200);
  });

  it("deletes when idle, dropping queued starts and every cron job", async () => {
    await schedule("s1", "nightly");
    const res = await del();
    expect(res.statusCode).toBe(200);
    expect(await storage.projects.getById("p1")).toBeFalsy();
    expect(starts.dropProject).toHaveBeenCalledWith("p1");
    expect(scheduler.unschedule).toHaveBeenCalledWith("s1");
  });

  it("summarizes what a delete removes", async () => {
    await schedule("s1", "nightly");
    await storage.tasks.create({ id: "t1", project_id: "p1", title: "t" });
    const res = await app.inject({ method: "GET", url: "/api/projects/p1/delete-summary" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ sessions: 0, tasks: 1, schedules: 1 });
  });
});

// The directory browser shows the worker's message verbatim, so a listing
// failure must say why instead of a bare "Failed to read directory".
describe("worker directory listing errors", () => {
  let app: FastifyInstance;
  let dir: string;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-browse-"));
    app = Fastify({ logger: false });
    app.decorate("authEnabled", false);
    await app.register(projectRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  });

  const browse = (p: string) => app.inject({ method: "GET", url: `/api/browse?path=${encodeURIComponent(p)}` });

  it("reports a missing directory as 404", async () => {
    const res = await browse(path.join(dir, "nope"));
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toContain("Directory not found");
  });

  it.skipIf(process.getuid?.() === 0)("reports an unreadable directory as 403 permission denied", async () => {
    const locked = path.join(dir, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      const res = await browse(locked);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: `Permission denied: ${locked}`, code: "EACCES" });
    } finally {
      chmodSync(locked, 0o755);
    }
  });
});
