import { describe, it, expect, vi, beforeEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

vi.mock("../server.js", () => ({ requireAuth: () => "u1" }));

const { proxySpy } = vi.hoisted(() => ({ proxySpy: vi.fn() }));
vi.mock("../utils/remote-proxy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/remote-proxy.js")>()),
  proxyToRemoteAuto: (...args: unknown[]) => proxySpy(...args),
}));

import diffRoutes from "./diff-routes.js";

const PRIMARY = "11111111-2222-3333-4444-555555555555";
const SECOND = "5a967959-f5b4-4f9f-bab7-22f1997e69ef";

function makeApp(): FastifyInstance {
  const app = Fastify();
  app.decorate("authEnabled", false);
  app.decorate("storage", {
    projects: { getById: async (id: string) => ({ id, path: null }) },
    projectRemotes: {
      getByProject: async () => [
        { remote_server_id: PRIMARY, remote_path: "/srv/primary" },
        { remote_server_id: SECOND, remote_path: "/srv/second" },
      ],
    },
  } as never);
  app.decorate("reverseConnectManager", {} as never);
  app.register(diffRoutes);
  return app;
}

describe("diff and commits pick the machine named by target", () => {
  beforeEach(() => {
    proxySpy.mockReset();
    proxySpy.mockResolvedValue({ ok: true, status: 200, data: { files: [], commits: [] } });
  });

  it.each(["diff", "commits"])("%s reads the named machine", async (route) => {
    const app = makeApp();
    const res = await app.inject({ method: "GET", url: `/api/projects/p/${route}?target=${SECOND}` });
    expect(res.statusCode).toBe(200);
    expect(proxySpy.mock.calls[0][0]).toBe(SECOND);
    expect(proxySpy.mock.calls[0][2]).toContain(encodeURIComponent("/srv/second"));
  });

  it.each([undefined, "local", "remote", "not-a-machine"])("target=%s reads the primary machine", async (target) => {
    const app = makeApp();
    const qs = target ? `?target=${target}` : "";
    await app.inject({ method: "GET", url: `/api/projects/p/diff${qs}` });
    expect(proxySpy.mock.calls[0][0]).toBe(PRIMARY);
  });
});
