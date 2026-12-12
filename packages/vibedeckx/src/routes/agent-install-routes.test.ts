import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { createSqliteStorage } from "../storage/sqlite.js";
import type { Storage } from "../storage/types.js";
import { AGENT_INSTALL_CAPABILITY } from "../reverse-connect-capabilities.js";
import agentInstallRoutes, { readInstallStatus, type InstallStatusDeps } from "./agent-install-routes.js";

const deps = (over: Partial<InstallStatusDeps> = {}): InstallStatusDeps => ({
  findAgentBinary: () => null,
  hasCommand: () => true,
  runVersion: async () => ({ stdout: "", stderr: "", exitCode: 1 }),
  platform: "linux",
  ...over,
});

describe("readInstallStatus", () => {
  it("not installed: the machine's methods and no binary", async () => {
    const runVersion = vi.fn();
    expect(await readInstallStatus("fx", deps({ runVersion, hasCommand: (n) => n !== "curl" }))).toEqual({
      installed: false,
      methods: [{ id: "fx.setup-sh", label: "Official installer", display: "curl -fsSL https://fx.sh/setup.sh | bash", available: false, missing: ["curl"] }],
      docsUrl: "https://fx.sh/docs/getting-started/installation",
    });
    expect(runVersion).not.toHaveBeenCalled();
  });

  it("installed: the path and the version the CLI prints", async () => {
    const runVersion = vi.fn(async () => ({ stdout: "codex-cli 0.177.3\n", stderr: "", exitCode: 0 }));
    const status = await readInstallStatus("codex", deps({ findAgentBinary: () => "/root/.local/bin/codex", runVersion }));
    expect(status).toMatchObject({ installed: true, binary: { path: "/root/.local/bin/codex", version: "0.177.3" } });
    expect(runVersion).toHaveBeenCalledWith("/root/.local/bin/codex", ["--version"]);
  });

  it("a CLI that is there but does not report a version is not installed", async () => {
    const status = await readInstallStatus("claude-code", deps({ findAgentBinary: () => "C:\\a\\claude.exe\r\nC:\\b\\claude.cmd", platform: "win32" }));
    expect(status).toMatchObject({ installed: false, binary: { path: "C:\\a\\claude.exe", version: null }, methods: [] });
    // Exit 0 without a version is no proof either.
    const silent = await readInstallStatus("fx", deps({ findAgentBinary: () => "/usr/bin/true", runVersion: async () => ({ stdout: "", stderr: "", exitCode: 0 }) }));
    expect(silent).toMatchObject({ installed: false, binary: { path: "/usr/bin/true", version: null } });
  });
});

describe("agent-install worker route", () => {
  it("answers for this machine and refuses an unknown agent", async () => {
    const app = Fastify({ logger: false });
    app.decorate("isReverseConnectWorker", true);
    await app.register(agentInstallRoutes, { statusDeps: deps() });
    await app.ready();
    try {
      const res = await app.inject({ method: "GET", url: "/api/agent-install/claude-code" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ installed: false, methods: [{ id: "claude.native-sh", available: true }] });
      expect((await app.inject({ method: "GET", url: "/api/agent-install/nope" })).statusCode).toBe(400);
      // The browser-facing route is the hub's.
      expect((await app.inject({ method: "GET", url: "/api/remote-servers/x/agent-install/fx" })).statusCode).toBe(404);
    } finally { await app.close(); }
  });
});

describe("agent-install hub route", () => {
  let app: FastifyInstance;
  let storage: Storage;
  let dir: string;
  let mine: string;
  let old: string;
  let theirs: string;
  const sendHttpRequest = vi.fn();

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-agent-install-routes-"));
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    mine = (await storage.remoteServers.create({ name: "box" }, "local")).id;
    await storage.remoteServers.updateWorkerVersion(mine, "0.3.63", [AGENT_INSTALL_CAPABILITY]);
    old = (await storage.remoteServers.create({ name: "old" }, "local")).id;
    await storage.remoteServers.updateWorkerVersion(old, "0.3.62", ["http:GET /api/path/agent-sessions"]);
    theirs = (await storage.remoteServers.create({ name: "theirs" }, "someone-else")).id;
    await storage.remoteServers.updateWorkerVersion(theirs, "0.3.63", [AGENT_INSTALL_CAPABILITY]);
    sendHttpRequest.mockReset();
    app = Fastify({ logger: false });
    app.decorate("authEnabled", false);
    app.decorate("isReverseConnectWorker", false);
    app.decorate("storage", storage);
    app.decorate("reverseConnectManager", { isConnected: () => true, sendHttpRequest } as never);
    await app.register(agentInstallRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const get = (serverId: string, agent = "fx") => app.inject({ method: "GET", url: `/api/remote-servers/${serverId}/agent-install/${agent}` });

  it("relays the machine's answer, contract fields only", async () => {
    sendHttpRequest.mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        installed: true,
        binary: { path: "/root/.local/bin/fx", version: "0.0.20", extra: 1 },
        methods: [{ id: "fx.setup-sh", label: "Official installer", display: "curl …", available: true, missing: [], run: { file: "bash" } }, { id: 7 }],
        docsUrl: "https://fx.sh/docs",
        secret: "x",
      },
    });
    const res = await get(mine);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      installed: true,
      binary: { path: "/root/.local/bin/fx", version: "0.0.20" },
      methods: [{ id: "fx.setup-sh", label: "Official installer", display: "curl …", available: true, missing: [] }],
      docsUrl: "https://fx.sh/docs",
    });
    expect(sendHttpRequest.mock.calls[0]).toEqual(expect.arrayContaining([mine, "GET", "/api/agent-install/fx"]));
  });

  it("another user's machine is not found, and nothing is sent", async () => {
    expect((await get(theirs)).statusCode).toBe(404);
    expect(sendHttpRequest).not.toHaveBeenCalled();
  });

  it("an old worker is refused without asking it", async () => {
    const res = await get(old);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("worker_unsupported");
    expect(sendHttpRequest).not.toHaveBeenCalled();
  });

  it("rejects an unknown agent and reports a failing machine", async () => {
    expect((await get(mine, "nope")).statusCode).toBe(400);
    sendHttpRequest.mockResolvedValue({ ok: false, status: 500, data: {} });
    expect((await get(mine)).statusCode).toBe(502);
  });
});
