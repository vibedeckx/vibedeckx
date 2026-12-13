import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { execSync } from "child_process";
import path from "path";
import Database from "better-sqlite3";

const proxyMock = vi.hoisted(() => vi.fn());
import { loopbackProxy } from "../__fixtures__/loopback-worker.js";
vi.mock("../utils/remote-proxy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/remote-proxy.js")>()),
  proxyToRemoteAuto: proxyMock,
}));

import { createSqliteStorage } from "../storage/sqlite.js";
import type { Storage } from "../storage/types.js";
import searchRoutes from "./search-routes.js";

describe("GET /api/path/search-catalog", () => {
  let app: FastifyInstance;
  let storage: Storage;
  let dir: string;
  let repoDir: string;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-search-routes-"));
    repoDir = path.join(dir, "repo");
    // Pin the branch name: the root workspace is anchored to whatever branch
    // git reports, and the runner's init.defaultBranch is not ours to assume.
    execSync(`git init -q -b main "${repoDir}"`, { stdio: "ignore" });
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    await storage.projects.create({ id: "p1", name: "proj", path: repoDir });

    app = Fastify();
    app.decorate("storage", storage);
    app.decorate("agentSessionManager", { getSessionProcessAlive: () => false });
    app.decorate("reverseConnectManager", undefined);
    await app.register(searchRoutes);
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns the main workspace and non-empty sessions with API branch convention (null = main)", async () => {
    const s = await storage.agentSessions.create({ id: "s1", project_id: "p1", branch: "" });
    await storage.agentSessions.updateTitle(s.id, "Investigate flaky test");
    await storage.agentSessions.upsertEntry(s.id, 0, "{}");
    await storage.agentSessions.create({ id: "s2", project_id: "p1", branch: "dev" }); // empty → filtered

    const res = await app.inject({ method: "GET", url: `/api/path/search-catalog?path=${encodeURIComponent(repoDir)}` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.snapshotAt).toBeGreaterThan(0);
    // additive worker path protocol; expectedBranch is the root's anchor
    expect(body.workspaces).toEqual([{ branch: null, expectedBranch: "main", worktreePath: repoDir }]);
    expect(body.sessions).toHaveLength(1);
    expect(body.sessions[0]).toMatchObject({
      id: "s1", branch: null, title: "Investigate flaky test", entryCount: 1,
      status: "running", agentType: "claude-code", model: null,
    });
  });

  it("returns an empty catalog for an unknown path", async () => {
    const res = await app.inject({ method: "GET", url: `/api/path/search-catalog?path=${encodeURIComponent("/nope")}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ workspaces: [], sessions: [] });
  });

  it("400s without a path", async () => {
    const res = await app.inject({ method: "GET", url: "/api/path/search-catalog" });
    expect(res.statusCode).toBe(400);
  });
});

describe("GET /api/search and POST /api/search/refresh", () => {
  let app: FastifyInstance;
  let storage: Storage;
  let dir: string;
  let repoDir: string;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-search-routes-"));
    repoDir = path.join(dir, "repo");
    execSync(`git init -q "${repoDir}"`, { stdio: "ignore" });
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    await storage.projects.create({ id: "p1", name: "proj", path: repoDir });

    app = Fastify();
    app.decorate("storage", storage);
    app.decorate("agentSessionManager", { getSessionProcessAlive: () => false });
    app.decorate("reverseConnectManager", undefined);
    app.decorate("remoteSessionMap", new Map());
    await app.register(searchRoutes);
    await app.ready();

    await storage.agentSessions.create({ id: "s1", project_id: "p1", branch: "dev" });
    await storage.agentSessions.updateTitle("s1", "Fix login flow");
    await storage.agentSessions.upsertEntry("s1", 0, "{}");
  });
  afterEach(async () => {
    await app.close();
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("search returns matches from local sessions with cacheState", async () => {
    const res = await app.inject({ method: "GET", url: "/api/search?q=login" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.sessions.map((s: { sessionId: string }) => s.sessionId)).toEqual(["s1"]);
    expect(["cold", "stale", "fresh"]).toContain(body.cacheState);
  });

  it("refresh populates a machine's workspace cache, then search finds the branch", async () => {
    // A hub project on "This machine" at repoDir; the app doubles as that
    // machine's worker (p1, by path, is what the worker resolves).
    await storage.projects.create({ id: "hub-p", name: "hub proj", path: null });
    const machine = await storage.remoteServers.create({ name: "This machine" });
    await storage.projectRemotes.add({ project_id: "hub-p", remote_server_id: machine.id, remote_path: repoDir });
    proxyMock.mockReset();
    proxyMock.mockImplementation(loopbackProxy({ [machine.id]: app }));
    let res = await app.inject({ method: "POST", url: "/api/search/refresh" });
    expect(res.statusCode).toBe(200);
    res = await app.inject({ method: "GET", url: "/api/search?q=main" });
    // repoDir is a git-init repo → its main workspace ('' sentinel, branch null) is cached
    expect(res.json().workspaces.some((w: { branch: string | null; projectId?: string }) => w.branch === null)).toBe(true);
    expect(proxyMock).toHaveBeenCalledWith(machine.id, "GET", expect.stringContaining("/api/path/search-catalog"), undefined, expect.anything());
  });

  it("search caps and clamps limitPerGroup", async () => {
    const res = await app.inject({ method: "GET", url: "/api/search?q=login&limitPerGroup=9999" });
    expect(res.statusCode).toBe(200); // clamped internally to <= 50, must not error
  });
});

/**
 * Search DISCOVERS worker sessions it did not create. Their mappings must be
 * registered `from_now`, or a fresh front database pointed at a long-lived
 * worker would import months of milestones as unread notifications and sound.
 */
describe("POST /api/search/refresh: remote mapping provenance", () => {
  let app: FastifyInstance;
  let storage: Storage;
  let dir: string;

  beforeEach(async () => {
    proxyMock.mockReset();
    dir = mkdtempSync(path.join(tmpdir(), "vdx-search-provenance-"));
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    // Remote-only project (no local path) so refresh has exactly one target.
    await storage.projects.create({ id: "p1", name: "proj", path: null });
    const server = await storage.remoteServers.create({ name: "w1", url: "http://w1", api_key: "k1" });
    await storage.projectRemotes.add({
      project_id: "p1", remote_server_id: server.id, remote_path: "/srv/app",
    });

    app = Fastify();
    app.decorate("storage", storage);
    app.decorate("agentSessionManager", { getSessionProcessAlive: () => false });
    app.decorate("reverseConnectManager", undefined);
    app.decorate("remoteSessionMap", new Map());
    await app.register(searchRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const serverId = async () => (await storage.remoteServers.getAll())[0].id;

  it("registers a discovered worker session as from_now", async () => {
    const srv = await serverId();
    proxyMock.mockResolvedValue({
      ok: true, status: 200,
      data: { workspaces: [{ branch: "dev" }], sessions: [{ id: "r1", branch: "dev", title: "old work", lastActiveAt: 1, favoritedAt: null, entryCount: 3 }] },
    });

    const res = await app.inject({ method: "POST", url: "/api/search/refresh" });
    expect(res.statusCode).toBe(200);

    const mapping = await storage.remoteSessionMappings.getByRemote(srv, "r1");
    expect(mapping?.notification_sync_start).toBe("from_now");
  });

  it("does not downgrade a session this front created (from_start)", async () => {
    const srv = await serverId();
    const localId = `remote-${srv}-p1-r1`;
    await storage.remoteSessionMappings.upsert(localId, "p1", srv, "r1", "dev", "from_start");
    proxyMock.mockResolvedValue({
      ok: true, status: 200,
      data: { workspaces: [{ branch: "dev" }], sessions: [{ id: "r1", branch: "dev", title: "t", lastActiveAt: 1, favoritedAt: null, entryCount: 1 }] },
    });

    await app.inject({ method: "POST", url: "/api/search/refresh" });

    expect((await storage.remoteSessionMappings.getByRemote(srv, "r1"))?.notification_sync_start).toBe("from_start");
  });
});

describe("automatic remote activity repair", () => {
  it("refreshes a stale known-running session after restart without opening the quick switcher", async () => {
    proxyMock.mockReset();
    const dir = mkdtempSync(path.join(tmpdir(), "vdx-search-activity-backfill-"));
    const storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    const app = Fastify();
    try {
      await storage.projects.create({ id: "p1", name: "proj", path: null });
      const server = await storage.remoteServers.create({ name: "w1", url: "http://w1", api_key: "k1" });
      await storage.projectRemotes.add({
        project_id: "p1", remote_server_id: server.id, remote_path: "/srv/app",
      });
      const localId = `remote-${server.id}-p1-r1`;
      await storage.remoteSessionMappings.upsert(localId, "p1", server.id, "r1", "dev", "from_now");
      await storage.searchCache.noteSessionCreated({
        localSessionId: localId, projectId: "p1", targetId: server.id, branch: "dev",
        title: "Stale running", status: "running", lastUserMessageAt: 100,
      });
      proxyMock.mockResolvedValue({
        ok: true, status: 200,
        data: {
          workspaces: [{ branch: "dev" }],
          sessions: [{
            id: "r1", branch: "dev", title: "Stale running", lastActiveAt: 123,
            favoritedAt: null, entryCount: 3, status: "stopped",
            agentType: "codex", model: "gpt-5", lastUserMessageAt: 100, lastCompletedAt: 120,
          }],
        },
      });

      app.decorate("storage", storage);
      app.decorate("agentSessionManager", { getSessionProcessAlive: () => false });
      app.decorate("reverseConnectManager", undefined);
      app.decorate("remoteSessionMap", new Map());
      await app.register(searchRoutes);
      await app.ready();

      await vi.waitFor(async () => {
        const rows = await storage.searchCache.listRemoteSessionActivityByProject("p1", 10);
        expect(rows[0]).toMatchObject({ id: localId, status: "stopped", model: "gpt-5" });
      });
      expect(proxyMock).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
      await storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("POST /api/path/session-content-search", () => {
  let app: FastifyInstance;
  let storage: Storage;
  let dir: string;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-content-search-route-"));
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    await storage.projects.create({ id: "p1", name: "proj", path: "/repo/p1" });
    app = Fastify();
    app.decorate("storage", storage);
    app.decorate("agentSessionManager", { getSessionProcessAlive: () => false } as never);
    app.decorate("reverseConnectManager", undefined as never);
    await app.register(searchRoutes);
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const search = (body: unknown) => app.inject({ method: "POST", url: "/api/path/session-content-search", payload: body as object });

  it("returns matching sessions with metadata and excerpts centred on the newest hits", async () => {
    await storage.agentSessions.create({ id: "s1", project_id: "p1", branch: "dev" });
    await storage.agentSessions.updateTitle("s1", "查看PIC解析中隐式DCS识别");
    await storage.agentSessions.upsertEntry("s1", 0, JSON.stringify({ type: "user", content: "看一下隐式DCS的识别" }));
    const long = `${"前文".repeat(300)}已提交 32f51314cf，修正了 YL_410_1 的隐式 DCS 识别${"后文".repeat(300)}`;
    await storage.agentSessions.upsertEntry("s1", 1, JSON.stringify({ type: "assistant", content: long }));
    await storage.agentSessions.create({ id: "s2", project_id: "p1", branch: "" });
    await storage.agentSessions.upsertEntry("s2", 0, JSON.stringify({ type: "user", content: "unrelated" }));

    const res = await search({ path: "/repo/p1", query: "YL_410_1" });

    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = res.json();
    expect(body.sessions).toHaveLength(1);
    expect(body.sessions[0]).toMatchObject({
      id: "s1", branch: "dev", title: "查看PIC解析中隐式DCS识别", hitCount: 1,
    });
    const [match] = body.sessions[0].matches;
    expect(match).toMatchObject({ entryIndex: 1, kind: "assistant" });
    expect(match.excerpt).toContain("32f51314cf");
    expect(match.excerpt.startsWith("…")).toBe(true);
    expect(match.excerpt.length).toBeLessThan(500);
  });

  it("never returns a session whose checkout belongs to another project", async () => {
    await storage.projects.create({ id: "p2", name: "other", path: "/repo/p2" });
    const registered = await storage.workspaceRegistry.registerReadyCheckout({
      projectId: "p1", branch: "dev", targetId: "local", worktreePath: "/repo/p1-dev", expectedBranch: "dev",
    });
    await storage.agentSessions.createBound({
      id: "bound", project_id: "p1", branch: "dev", target_id: "local", checkout_id: registered.checkout.id,
    });
    await storage.agentSessions.upsertEntry("bound", 0, JSON.stringify({ type: "user", content: "YL_410_1" }));
    // A stale snapshot points the row at p2; the checkout says p1.
    const raw = new Database(path.join(dir, "test.sqlite"));
    try {
      raw.prepare("UPDATE agent_sessions SET project_id = ? WHERE id = ?").run("p2", "bound");
    } finally {
      raw.close();
    }

    expect((await search({ path: "/repo/p2", query: "YL_410_1" })).json()).toEqual({ sessions: [] });
    expect((await search({ path: "/repo/p1", query: "YL_410_1" })).json().sessions.map((hit: { id: string }) => hit.id))
      .toEqual(["bound"]);
  });

  it("answers an unknown project with no sessions and rejects bad input", async () => {
    expect((await search({ path: "/repo/missing", query: "x" })).json()).toEqual({ sessions: [] });
    expect((await search({ query: "x" })).statusCode).toBe(400);
    expect((await search({ path: "/repo/p1", query: "  " })).statusCode).toBe(400);
    expect((await search({ path: "/repo/p1", query: "x".repeat(257) })).statusCode).toBe(400);
  });
});
