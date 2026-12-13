import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus, type GlobalEvent } from "../event-bus.js";
import { createSqliteStorage } from "../storage/sqlite.js";
import type { Storage } from "../storage/types.js";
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
