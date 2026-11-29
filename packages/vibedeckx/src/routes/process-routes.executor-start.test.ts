import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";

const auth = vi.hoisted(() => ({ userId: "user-1" as string | null }));
vi.mock("@clerk/fastify", () => ({
  getAuth: () => ({ userId: auth.userId }),
  clerkClient: {},
}));

const proxyToRemoteAuto = vi.hoisted(() => vi.fn());
vi.mock("../utils/remote-proxy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/remote-proxy.js")>()),
  proxyToRemoteAuto,
}));

import processRoutes from "./process-routes.js";
import { createSqliteStorage } from "../storage/sqlite.js";
import type { Storage } from "../storage/types.js";

/**
 * An executor belongs to exactly one workspace, and completion is attributed
 * through that binding. The working directory therefore has to come from the
 * same place — not from the request, which can name any branch at all.
 */
describe("POST /api/executors/:id/start — workspace-derived working directory", () => {
  let app: FastifyInstance;
  let storage: Storage;
  let dir: string;
  let machineId: string;
  const start = vi.fn(async () => "process-1");

  /** The bodies the hub sent to the machine's /api/path/execute. */
  const executeBodies = () => proxyToRemoteAuto.mock.calls
    .filter(([, method, apiPath]) => method === "POST" && apiPath === "/api/path/execute")
    .map(([, , , body]) => body as { path: string; branch?: string });

  const registerWorkspace = async (branch: string) => {
    const registered = await storage.workspaceRegistry.registerReadyCheckout({
      projectId: "project-1", branch, targetId: machineId,
      worktreePath: `/repo-${branch || "main"}`, expectedBranch: branch,
    });
    return registered.workspace.id;
  };

  beforeEach(async () => {
    auth.userId = "user-1";
    start.mockClear();
    proxyToRemoteAuto.mockReset();
    proxyToRemoteAuto.mockResolvedValue({ ok: true, status: 200, data: { processId: "remote-process-1" } });
    dir = mkdtempSync(path.join(tmpdir(), "vdx-exec-start-"));
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    machineId = (await storage.remoteServers.create({ name: "This machine" }, "user-1")).id;
    await storage.remoteServers.updateWorkerVersion(machineId, "0.3.40", []);
    await storage.projects.create({ id: "project-1", name: "p", path: null }, "user-1");
    await storage.projectRemotes.add({ project_id: "project-1", remote_server_id: machineId, remote_path: "/repo" });
    await storage.projects.update("project-1", { executor_mode: machineId });
    // What the worker side of these routes resolves /api/path/* against.
    await storage.projects.create({ id: "path:/repo", name: "repo", path: "/repo" }, "user-1");

    const featWorkspaceId = await registerWorkspace("feat");
    await storage.executors.create({
      id: "e-feat", project_id: "project-1", workspace_id: featWorkspaceId,
      name: "dev", command: "npm run dev",
    });

    app = Fastify({ logger: false });
    app.decorate("authEnabled", true);
    app.decorate("storage", storage);
    app.decorate("processManager", { start, get: vi.fn(), stop: vi.fn(), getRunningProcessIds: vi.fn(() => []), getProcessProjectId: vi.fn(() => null) });
    app.decorate("reverseConnectManager", { isConnected: () => true, getMachineId: () => null, setStatusChangeHandler: vi.fn() });
    app.decorate("remoteExecutorMap", new Map());
    app.decorate("remoteExecutorMonitor", { watch: vi.fn() });
    app.decorate("eventBus", { emit: vi.fn() });
    await app.register(processRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("/api/path/execute preserves fx at the worker boundary", async () => {
    const response = await app.inject({ method: "POST", url: "/api/path/execute",
      payload: { path: "/repo", command: "hello", executor_type: "prompt", prompt_provider: "fx" } });
    expect(response.statusCode).toBe(200);
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ prompt_provider: "fx", executor_type: "prompt" }), "/repo", true, undefined, undefined);
  });

  it("rejects unknown providers on /api/path/execute", async () => {
    const response = await app.inject({ method: "POST", url: "/api/path/execute",
      payload: { path: "/repo", command: "hello", executor_type: "prompt", prompt_provider: "typo" } });
    expect(response.statusCode).toBe(400);
    expect(start).not.toHaveBeenCalled();
  });

  it("runs in the executor's own workspace on its machine", async () => {
    const response = await app.inject({
      method: "POST", url: "/api/executors/e-feat/start", payload: {},
    });

    expect(response.statusCode).toBe(200);
    expect(executeBodies()).toEqual([expect.objectContaining({ path: "/repo", branch: "feat" })]);
    // The hub runs nothing itself.
    expect(start).not.toHaveBeenCalled();
  });

  it("ignores a branch in the request body naming another workspace", async () => {
    await registerWorkspace("");

    const response = await app.inject({
      method: "POST", url: "/api/executors/e-feat/start", payload: { branch: null },
    });

    expect(response.statusCode).toBe(200);
    // null would mean the main workspace if the body were trusted.
    expect(executeBodies()).toEqual([expect.objectContaining({ branch: "feat" })]);
  });

  it("resolves a legacy 'local' executor_mode to the primary machine", async () => {
    await storage.projects.update("project-1", { executor_mode: "local" });

    const response = await app.inject({
      method: "POST", url: "/api/executors/e-feat/start", payload: {},
    });

    expect(response.statusCode).toBe(200);
    expect(proxyToRemoteAuto.mock.calls[0][0]).toBe(machineId);
    expect((await storage.projects.getById("project-1"))?.executor_mode).toBe(machineId);
    expect(start).not.toHaveBeenCalled();
  });
});
