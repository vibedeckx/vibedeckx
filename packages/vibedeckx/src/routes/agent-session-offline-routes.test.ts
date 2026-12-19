import { describe, it, expect, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

// The real tunnel-down result: proxyToRemoteAuto resolves (never throws) with
// status 0 when the worker holds no reverse connection.
const { proxyToRemoteAuto } = vi.hoisted(() => ({
  proxyToRemoteAuto: vi.fn(async () => ({
    ok: false,
    status: 0,
    data: { error: "Remote server is not connected" },
    errorCode: "network_error",
    notSent: true,
  })),
}));
vi.mock("../utils/remote-proxy.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, proxyToRemoteAuto };
});

import agentSessionRoutes from "./agent-session-routes.js";

const SESSION_ID = "remote-srv-1-p1-abc";

function makeApp(connected: boolean) {
  const app = Fastify();
  app.decorate("authEnabled", false);
  app.decorate("storage", {
    projects: { getById: async () => ({ id: "p1", path: null, agent_mode: "srv-1" }) },
    projectRemotes: {
      getByProjectAndServer: async () => ({ remote_server_id: "srv-1", remote_path: "/srv/p1" }),
    },
    remoteServers: { getById: async (id: string) => (id === "srv-1" ? { id, name: "mac-mini" } : undefined) },
  } as never);
  app.decorate("agentSessionManager", {} as never);
  app.decorate("remoteSessionMap", new Map([[SESSION_ID, { remoteServerId: "srv-1", remoteSessionId: "abc", branch: null }]]));
  app.decorate("remotePatchCache", {} as never);
  app.decorate("reverseConnectManager", { isConnected: () => connected } as never);
  return app;
}

describe("session load while the worker is offline", () => {
  let app: FastifyInstance;
  afterEach(async () => { await app?.close(); });

  it("find-existing names the offline machine instead of a generic proxy error", async () => {
    app = makeApp(false);
    await app.register(agentSessionRoutes);
    const res = await app.inject({ method: "POST", url: "/api/projects/p1/agent-sessions", payload: { branch: null } });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      errorCode: "worker_offline",
      remoteServerId: "srv-1",
      machineName: "mac-mini",
    });
    expect(res.json().error).toContain('"mac-mini" is offline');
  });

  it("history-window reports the same offline error for an explicit session", async () => {
    app = makeApp(false);
    await app.register(agentSessionRoutes);
    const res = await app.inject({ method: "GET", url: `/api/agent-sessions/${SESSION_ID}/history-window` });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ errorCode: "worker_offline", remoteServerId: "srv-1" });
  });

  it("a timeout while the worker is connected keeps the original error", async () => {
    proxyToRemoteAuto.mockResolvedValueOnce({
      ok: false,
      status: 0,
      data: { error: "Request timed out after 30000ms" },
      errorCode: "timeout",
    } as never);
    app = makeApp(true);
    await app.register(agentSessionRoutes);
    const res = await app.inject({ method: "POST", url: "/api/projects/p1/agent-sessions", payload: { branch: null } });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "Request timed out after 30000ms" });
  });
});
