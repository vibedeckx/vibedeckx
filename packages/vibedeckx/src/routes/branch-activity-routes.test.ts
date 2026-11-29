import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

const proxyToRemoteAuto = vi.hoisted(() => vi.fn());
vi.mock("../utils/remote-proxy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/remote-proxy.js")>()),
  proxyToRemoteAuto,
}));

import branchActivityRoutes from "./branch-activity-routes.js";

/**
 * A project created before its machine was linked keeps agent_mode "local".
 * The session list resolves that to the primary machine, so the sidebar's
 * activity dots must too — otherwise the list shows a running session while
 * its dot stays dark.
 */
describe("GET /api/projects/:id/branches/activity", () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app?.close();
    proxyToRemoteAuto.mockReset();
  });

  async function makeApp(agentMode: string) {
    app = Fastify({ logger: false });
    app.decorate("authEnabled", false);
    app.decorate("storage", {
      projects: { getById: async () => ({ id: "p1", path: null, agent_mode: agentMode }) },
      projectRemotes: {
        getByProject: async () => [{ remote_server_id: "srv", remote_path: "/srv/p1" }],
        getByProjectAndServer: async (_p: string, id: string) =>
          id === "srv" ? { remote_server_id: "srv", remote_path: "/srv/p1" } : undefined,
      },
    } as never);
    app.decorate("agentSessionManager", { getProjectBranchStates: () => new Map() } as never);
    app.decorate("reverseConnectManager", null as never);
    await app.register(branchActivityRoutes);
    await app.ready();
  }

  it.each(["local", "remote", "srv"])("asks the primary machine when agent_mode is %s", async (agentMode) => {
    proxyToRemoteAuto.mockResolvedValue({
      ok: true, status: 200, data: { branches: [{ branch: "dev", activity: "working", since: 1 }] },
    });
    await makeApp(agentMode);
    const res = await app.inject({ method: "GET", url: "/api/projects/p1/branches/activity" });
    expect(res.statusCode).toBe(200);
    expect(res.json().branches).toContainEqual({ branch: "dev", activity: "working", since: 1 });
    expect(proxyToRemoteAuto).toHaveBeenCalledWith(
      "srv", "GET", "/api/path/branches/activity?path=%2Fsrv%2Fp1", undefined, expect.anything(),
    );
  });
});
