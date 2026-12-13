import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";

const auth = vi.hoisted(() => ({ userId: "user-a" as string | null }));
vi.mock("@clerk/fastify", () => ({
  getAuth: () => ({ userId: auth.userId }),
  clerkClient: {},
}));
const proxyMock = vi.hoisted(() => vi.fn());
vi.mock("../utils/remote-proxy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/remote-proxy.js")>()),
  proxyToRemoteAuto: proxyMock,
}));

import { createSqliteStorage } from "../storage/sqlite.js";
import type { Storage } from "../storage/types.js";
import searchRoutes from "./search-routes.js";

type ProxyBody = { path: string; query: string; maxSessions: number };

describe("POST /api/search/content", () => {
  let app: FastifyInstance;
  let storage: Storage;
  let dir: string;
  let serverA: string;
  let serverB: string;
  let remoteSessionMap: Map<string, unknown>;

  beforeEach(async () => {
    auth.userId = "user-a";
    proxyMock.mockReset();
    dir = mkdtempSync(path.join(tmpdir(), "vdx-search-content-"));
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    await storage.projects.create({ id: "pa", name: "Alpha", path: null }, "user-a");
    await storage.projects.create({ id: "pa2", name: "Alpha Two", path: null }, "user-a");
    await storage.projects.create({ id: "pb", name: "Bravo", path: null }, "user-b");
    serverA = (await storage.remoteServers.create({ name: "worker-a" }, "user-a")).id;
    serverB = (await storage.remoteServers.create({ name: "worker-b" }, "user-b")).id;
    await storage.projectRemotes.add({ project_id: "pa", remote_server_id: serverA, remote_path: "/srv/pa" });
    await storage.projectRemotes.add({ project_id: "pa2", remote_server_id: serverA, remote_path: "/srv/pa2" });
    await storage.projectRemotes.add({ project_id: "pb", remote_server_id: serverB, remote_path: "/srv/pb" });

    remoteSessionMap = new Map();
    app = Fastify();
    app.decorate("authEnabled", true);
    app.decorate("storage", storage);
    app.decorate("agentSessionManager", { getSessionProcessAlive: () => false } as never);
    app.decorate("reverseConnectManager", undefined as never);
    app.decorate("remoteSessionMap", remoteSessionMap as never);
    await app.register(searchRoutes);
    await app.ready();
  });
  afterEach(async () => {
    vi.useRealTimers();
    await app.close();
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const workerReply = (body: ProxyBody, count = 1) => ({
    ok: true, status: 200,
    data: {
      sessions: Array.from({ length: Math.min(count, body.maxSessions) }, (_, index) => ({
        id: `${path.basename(body.path)}-${index}`, branch: "dev", title: `t ${index}`, status: "stopped",
        agentType: "claude-code", lastActiveAt: index, hitCount: count - index,
        matches: [{ entryIndex: 7, kind: "Bash", excerpt: `${body.query} here` }],
      })),
    },
  });

  const CONTENT_PATH = "/api/path/session-content-search";
  // The hub's background activity refresh also proxies (catalog reads).
  const mockContent = (handler: (body: ProxyBody) => Promise<unknown>) => {
    proxyMock.mockImplementation(async (_server: string, _method: string, apiPath: string, body: ProxyBody) =>
      apiPath === CONTENT_PATH ? handler(body) : { ok: false, status: 503, data: null, errorCode: "network_error" });
  };
  const contentCalls = () => proxyMock.mock.calls.filter((call) => call[2] === CONTENT_PATH);

  const search = (payload: Record<string, unknown>) =>
    app.inject({ method: "POST", url: "/api/search/content", payload });

  it("searches the current project, wraps ids, registers hits and returns targetId", async () => {
    mockContent(async (body: ProxyBody) => workerReply(body));
    const res = await search({ query: "YL_410_1", scope: "project", projectId: "pa" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = res.json();
    expect(contentCalls()).toHaveLength(1);
    expect(contentCalls()[0][3]).toMatchObject({ path: "/srv/pa", query: "YL_410_1", maxSessions: 21 });
    expect(body.sessions).toEqual([expect.objectContaining({
      id: `remote-${serverA}-pa-pa-0`, projectId: "pa", projectName: "Alpha", targetId: serverA, branch: "dev",
      matches: [{ entryIndex: 7, kind: "Bash", excerpt: "YL_410_1 here" }],
    })]);
    expect(body.truncated).toBe(false);
    expect(body.incomplete).toEqual([]);
    expect(remoteSessionMap.has(`remote-${serverA}-pa-pa-0`)).toBe(true);
    expect(await storage.remoteSessionMappings.getByLocal(`remote-${serverA}-pa-pa-0`)).toBeTruthy();
  });

  it("never reaches another user's projects", async () => {
    mockContent(async (body: ProxyBody) => workerReply(body));
    expect((await search({ query: "x", scope: "project", projectId: "pb" })).statusCode).toBe(404);
    expect((await search({ query: "x", scope: "project" })).statusCode).toBe(404);
    const all = (await search({ query: "x", scope: "all" })).json();
    expect(contentCalls().map((call) => call[3].path).sort()).toEqual(["/srv/pa", "/srv/pa2"]);
    expect(all.sessions.map((session: { projectId: string }) => session.projectId).sort()).toEqual(["pa", "pa2"]);

    proxyMock.mockClear();
    auth.userId = "user-b";
    const other = (await search({ query: "x", scope: "all" })).json();
    expect(contentCalls().map((call) => call[3].path)).toEqual(["/srv/pb"]);
    expect(other.sessions.map((session: { projectName: string }) => session.projectName)).toEqual(["Bravo"]);
  });

  it("rejects bad input and unauthenticated calls", async () => {
    expect((await search({ query: "  ", scope: "all" })).statusCode).toBe(400);
    expect((await search({ query: "x".repeat(300), scope: "all" })).statusCode).toBe(400);
    expect((await search({ query: "x", scope: "everything" })).statusCode).toBe(400);
    auth.userId = null;
    expect((await search({ query: "x", scope: "all" })).statusCode).toBe(401);
    expect(contentCalls()).toHaveLength(0);
  });

  it("reports truncation exactly, including at maxSessions = 50", async () => {
    mockContent(async (body: ProxyBody) => workerReply(body, 60));
    const capped = (await search({ query: "x", scope: "project", projectId: "pa", maxSessions: 50 })).json();
    expect(contentCalls()[0][3].maxSessions).toBe(51);
    expect(capped.sessions).toHaveLength(50);
    expect(capped.truncated).toBe(true);

    mockContent(async (body: ProxyBody) => workerReply(body, 50));
    const exact = (await search({ query: "x", scope: "project", projectId: "pa", maxSessions: 50 })).json();
    expect(exact.sessions).toHaveLength(50);
    expect(exact.truncated).toBe(false);

    // Over the cap clamps to 50.
    proxyMock.mockClear();
    await search({ query: "x", scope: "project", projectId: "pa", maxSessions: 500 });
    expect(contentCalls()[0][3].maxSessions).toBe(51);
  });

  it("gives the current project 10 s and all projects 5 s", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    mockContent(async (body: ProxyBody) => {
      await new Promise((resolve) => setTimeout(resolve, 7_000));
      return workerReply(body);
    });

    // inject resolves through real setImmediate ticks; advance only once the
    // request has reached the worker call.
    const untilSent = async (count: number) => {
      while (contentCalls().length < count) await new Promise((resolve) => setImmediate(resolve));
    };
    const projectRun = search({ query: "x", scope: "project", projectId: "pa" });
    await untilSent(1);
    await vi.advanceTimersByTimeAsync(7_100);
    const project = (await projectRun).json();
    expect(project.sessions).toHaveLength(1);
    expect(project.incomplete).toEqual([]);

    proxyMock.mockClear();
    const allRun = search({ query: "x", scope: "all" });
    await untilSent(1);
    await vi.advanceTimersByTimeAsync(5_100);
    const all = (await allRun).json();
    expect(all.sessions).toEqual([]);
    // Same machine: the second project was never sent.
    expect(contentCalls()).toHaveLength(1);
    expect(all.incomplete.map((entry: { projectName: string; machineName: string; reason: string }) =>
      [entry.projectName, entry.machineName, entry.reason])).toEqual(expect.arrayContaining([
      ["Alpha", "worker-a", "timed out"],
      ["Alpha Two", "worker-a", "not searched"],
    ]));
    expect(all.incomplete).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5_000);
  });
});
