import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyWebsocket from "@fastify/websocket";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { createSqliteStorage } from "../storage/sqlite.js";
import type { Storage } from "../storage/types.js";
import { AGENT_INSTALL_CAPABILITY, AGENT_INSTALL_NPX_CAPABILITY, AGENT_INSTALL_RUN_CAPABILITY } from "../reverse-connect-capabilities.js";
import { isNpxChosen } from "../agent-install/npx-choice.js";
import agentInstallRoutes, { readInstallStatus, type InstallStatusDeps } from "./agent-install-routes.js";
import agentAuthRoutes from "./agent-auth-routes.js";
import type { PtyLike } from "../agent-auth/pty-flow-core.js";

// Cancel and shutdown must never signal a real process group (FakePty's pid is made up).
vi.mock("../utils/process-tree.js", () => ({ killProcessTree: vi.fn(() => false), treeSpawnOptions: () => ({}) }));

const deps = (over: Partial<InstallStatusDeps> = {}): InstallStatusDeps => ({
  findAgentBinary: () => null,
  hasCommand: () => true,
  runVersion: async () => ({ stdout: "", stderr: "", exitCode: 1 }),
  readAuth: async () => ({ state: "missing" }),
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

  it("withAuth: the login status once installed, never before", async () => {
    const readAuth = vi.fn(async () => ({ state: "ok" as const, account: "me@example.com" }));
    const installed = deps({ findAgentBinary: () => "/h/.local/bin/fx", runVersion: async () => ({ stdout: "0.0.20\n", stderr: "", exitCode: 0 }), readAuth });
    expect(await readInstallStatus("fx", installed, { withAuth: true })).toMatchObject({ installed: true, auth: { state: "ok", account: "me@example.com" } });
    expect(readAuth).toHaveBeenCalledWith("fx", "/h/.local/bin/fx");
    expect(await readInstallStatus("fx", installed)).not.toHaveProperty("auth");
    readAuth.mockClear();
    expect(await readInstallStatus("fx", deps({ readAuth }), { withAuth: true })).not.toHaveProperty("auth");
    expect(readAuth).not.toHaveBeenCalled();
    // A status command that throws is reported, not fatal.
    const broken = deps({ ...installed, readAuth: async () => { throw new Error("boom"); } });
    expect(await readInstallStatus("fx", broken, { withAuth: true })).toMatchObject({ installed: true, auth: { state: "unknown", detail: "boom" } });
  });

  it("below the agent's minimum version: installed, and out of date", async () => {
    const at = (v: string) => deps({ findAgentBinary: () => "/h/.local/bin/fx", runVersion: async () => ({ stdout: `${v}\n`, stderr: "", exitCode: 0 }) });
    expect(await readInstallStatus("fx", at("0.0.16"))).toMatchObject({ installed: true, outdated: { minVersion: "0.0.17" } });
    expect(await readInstallStatus("fx", at("0.0.17"))).not.toHaveProperty("outdated");
    // No minimum declared: never out of date.
    expect(await readInstallStatus("codex", deps({ findAgentBinary: () => "/c", runVersion: async () => ({ stdout: "codex-cli 0.0.1", stderr: "", exitCode: 0 }) }))).not.toHaveProperty("outdated");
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
      // An agent with an npm fallback reports it; nothing chosen without storage.
      expect(res.json().npx).toEqual({ available: true, chosen: false });
      expect((await app.inject({ method: "GET", url: "/api/agent-install/fx" })).json()).not.toHaveProperty("npx");
      expect((await app.inject({ method: "GET", url: "/api/agent-install/nope" })).statusCode).toBe(400);
      // The browser-facing route is the hub's.
      expect((await app.inject({ method: "GET", url: "/api/remote-servers/x/agent-install/fx" })).statusCode).toBe(404);
    } finally { await app.close(); }
  });
});

describe("agent-install worker npx choice", () => {
  it("stores the choice on the machine and reports it in the status", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "vdx-agent-install-npx-"));
    const storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    const app = Fastify({ logger: false });
    app.decorate("isReverseConnectWorker", true);
    app.decorate("storage", storage);
    await app.register(agentInstallRoutes, { statusDeps: deps({ hasCommand: (n) => n !== "npx" }) });
    await app.ready();
    try {
      const put = (agent: string, payload: object) => app.inject({ method: "PUT", url: `/api/agent-install/${agent}/npx`, payload });
      expect((await put("codex", { chosen: true })).statusCode).toBe(200);
      expect(await isNpxChosen(storage, "codex")).toBe(true);
      expect((await app.inject({ method: "GET", url: "/api/agent-install/codex" })).json().npx).toEqual({ available: false, chosen: true });
      expect((await put("codex", { chosen: false })).statusCode).toBe(200);
      expect(await isNpxChosen(storage, "codex")).toBe(false);
      expect((await put("fx", { chosen: true })).statusCode).toBe(400);
      expect((await put("codex", { chosen: "yes" })).statusCode).toBe(400);
      expect((await put("nope", { chosen: true })).statusCode).toBe(400);
    } finally {
      await app.close();
      await storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("agent-install hub route", () => {
  let app: FastifyInstance;
  let storage: Storage;
  let dir: string;
  let mine: string;
  let old: string;
  let theirs: string;
  let runnable: string;
  const sendHttpRequest = vi.fn();

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-agent-install-routes-"));
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    mine = (await storage.remoteServers.create({ name: "box" }, "local")).id;
    await storage.remoteServers.updateWorkerVersion(mine, "0.3.63", [AGENT_INSTALL_CAPABILITY]);
    old = (await storage.remoteServers.create({ name: "old" }, "local")).id;
    await storage.remoteServers.updateWorkerVersion(old, "0.3.62", ["http:GET /api/path/agent-sessions"]);
    theirs = (await storage.remoteServers.create({ name: "theirs" }, "someone-else")).id;
    await storage.remoteServers.updateWorkerVersion(theirs, "0.3.63", [AGENT_INSTALL_CAPABILITY, AGENT_INSTALL_RUN_CAPABILITY]);
    runnable = (await storage.remoteServers.create({ name: "p2" }, "local")).id;
    await storage.remoteServers.updateWorkerVersion(runnable, "0.3.63", [AGENT_INSTALL_CAPABILITY, AGENT_INSTALL_RUN_CAPABILITY]);
    sendHttpRequest.mockReset();
    app = Fastify({ logger: false });
    app.decorate("authEnabled", false);
    app.decorate("isReverseConnectWorker", false);
    app.decorate("storage", storage);
    app.decorate("reverseConnectManager", { isConnected: () => true, sendHttpRequest } as never);
    await app.register(fastifyWebsocket);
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
        auth: { state: "missing", detail: "run fx login", token: "x" },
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
      auth: { state: "missing", detail: "run fx login" },
      // A worker with the status route only: the card stays manual.
      canRun: false,
    });
    expect(sendHttpRequest.mock.calls[0]).toEqual(expect.arrayContaining([mine, "GET", "/api/agent-install/fx"]));
  });

  it("decides out of date itself, from the reported version and this hub's minimum", async () => {
    const reply = (version: string, extra: object = {}) => sendHttpRequest.mockResolvedValueOnce({
      ok: true, status: 200,
      data: { installed: true, binary: { path: "/h/fx", version }, methods: [], docsUrl: "", ...extra },
    });
    // An older worker knows no minimum: the hub's applies.
    reply("0.0.16");
    expect((await get(mine)).json()).toMatchObject({ installed: true, outdated: { minVersion: "0.0.17" } });
    // A worker's own (possibly stale) verdict is not relayed.
    reply("0.0.20", { outdated: { minVersion: "9.9.9" } });
    expect((await get(mine)).json()).not.toHaveProperty("outdated");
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

  it("canRun follows the worker's run capability", async () => {
    sendHttpRequest.mockResolvedValue({ ok: true, status: 200, data: { installed: false, methods: [], docsUrl: "d" } });
    expect((await get(runnable)).json()).toMatchObject({ installed: false, canRun: true });
  });

  const start = (serverId: string, body: object = { methodId: "fx.setup-sh" }, agent = "fx") =>
    app.inject({ method: "POST", url: `/api/remote-servers/${serverId}/agent-install/${agent}/flows`, payload: body });

  it("starts an install on the owner's machine by method id only", async () => {
    sendHttpRequest.mockResolvedValue({ ok: true, status: 201, data: { flowId: "f-1" } });
    const res = await start(runnable, { methodId: "fx.setup-sh", run: { file: "rm" } });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ flowId: "f-1" });
    expect(sendHttpRequest.mock.calls[0]).toEqual(expect.arrayContaining([runnable, "POST", "/api/agent-install/fx/flows", { methodId: "fx.setup-sh" }]));
    // The hub now knows the flow: cancel reaches the machine.
    sendHttpRequest.mockResolvedValue({ ok: true, status: 200, data: { ok: true } });
    expect((await app.inject({ method: "DELETE", url: "/api/agent-install/flows/f-1" })).statusCode).toBe(200);
    expect(sendHttpRequest.mock.calls[1]).toEqual(expect.arrayContaining([runnable, "DELETE", "/api/agent-install/flows/f-1"]));
  });

  it("refuses unknown methods, other tenants and workers that cannot run installs, without asking", async () => {
    expect((await start(runnable, { methodId: "claude.native-sh" })).statusCode).toBe(400);
    expect((await start(runnable, {})).statusCode).toBe(400);
    expect((await start(theirs)).statusCode).toBe(404);
    const oldRes = await start(mine);
    expect(oldRes.statusCode).toBe(409);
    expect(oldRes.json().code).toBe("worker_unsupported");
    expect(sendHttpRequest).not.toHaveBeenCalled();
    // An unknown flow cannot be cancelled.
    expect((await app.inject({ method: "DELETE", url: "/api/agent-install/flows/nope" })).statusCode).toBe(404);
  });

  it("saves the npx choice on the owner's machine, gated on the worker's capability", async () => {
    const npxCapable = (await storage.remoteServers.create({ name: "npx" }, "local")).id;
    await storage.remoteServers.updateWorkerVersion(npxCapable, "0.3.63", [AGENT_INSTALL_CAPABILITY, AGENT_INSTALL_NPX_CAPABILITY]);
    const put = (serverId: string, agent: string, payload: object) =>
      app.inject({ method: "PUT", url: `/api/remote-servers/${serverId}/agent-install/${agent}/npx`, payload });
    expect((await put(npxCapable, "fx", { chosen: true })).statusCode).toBe(400);
    expect((await put(npxCapable, "codex", {})).statusCode).toBe(400);
    expect((await put(theirs, "codex", { chosen: true })).statusCode).toBe(404);
    const oldRes = await put(runnable, "codex", { chosen: true });
    expect(oldRes.statusCode).toBe(409);
    expect(oldRes.json().code).toBe("worker_unsupported");
    expect(sendHttpRequest).not.toHaveBeenCalled();

    sendHttpRequest.mockResolvedValue({ ok: true, status: 200, data: { ok: true } });
    expect((await put(npxCapable, "codex", { chosen: true })).statusCode).toBe(200);
    expect(sendHttpRequest.mock.calls[0]).toEqual(expect.arrayContaining([npxCapable, "PUT", "/api/agent-install/codex/npx", { chosen: true }]));
    sendHttpRequest.mockResolvedValue({ ok: false, status: 0, data: null });
    expect((await put(npxCapable, "codex", { chosen: true })).statusCode).toBe(503);
  });

  it("relays the npx field, contract fields only", async () => {
    sendHttpRequest.mockResolvedValue({ ok: true, status: 200, data: { installed: false, methods: [], docsUrl: "d", npx: { available: true, chosen: "x", extra: 1 } } });
    expect((await get(mine, "codex")).json().npx).toEqual({ available: true, chosen: false });
  });

  it("re-attaches to an install already running, and relays what the machine lacks", async () => {
    sendHttpRequest.mockResolvedValue({ ok: false, status: 409, data: { code: "install_in_progress", flowId: "f-9", error: "x" } });
    const res = await start(runnable);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "install_in_progress", flowId: "f-9" });
    sendHttpRequest.mockResolvedValue({ ok: true, status: 200, data: { ok: true } });
    expect((await app.inject({ method: "DELETE", url: "/api/agent-install/flows/f-9" })).statusCode).toBe(200);

    sendHttpRequest.mockResolvedValue({ ok: false, status: 409, data: { code: "method_unavailable", error: "needs curl", missing: ["curl", 3] } });
    const missing = await start(runnable);
    expect(missing.statusCode).toBe(409);
    expect(missing.json()).toEqual({ error: "needs curl", code: "method_unavailable", missing: ["curl"] });
    sendHttpRequest.mockResolvedValue({ ok: false, status: 0, data: null });
    expect((await start(runnable)).statusCode).toBe(503);
  });
});

class FakePty implements PtyLike {
  pid = 99;
  written: string[] = [];
  private dataListeners: Array<(d: string) => void> = [];
  private exitListeners: Array<(e: { exitCode: number; signal?: number }) => void> = [];
  constructor(public file: string, public args: string[]) {}
  onData(l: (d: string) => void) { this.dataListeners.push(l); }
  onExit(l: (e: { exitCode: number; signal?: number }) => void) { this.exitListeners.push(l); }
  write(d: string) { this.written.push(d); }
  resize() {}
  kill() { this.exit(143); }
  print(d: string) { for (const l of this.dataListeners) l(d); }
  exit(code = 0) { for (const l of this.exitListeners) l({ exitCode: code }); }
}

describe("agent-install worker flow routes", () => {
  it("runs the spec's command, refuses a login running for the same agent, and cancels", async () => {
    const ptys: FakePty[] = [];
    const app = Fastify({ logger: false });
    app.decorate("isReverseConnectWorker", true);
    await app.register(fastifyWebsocket);
    await app.register(agentAuthRoutes, {
      flowManagerDeps: { resolveCommand: () => ({ file: "/bin/fx", args: [] }), spawnPty: (f, a) => { const p = new FakePty(f, a); ptys.push(p); return p; }, runStatus: async () => ({ stdout: "", stderr: "", exitCode: 1 }) },
    });
    await app.register(agentInstallRoutes, {
      statusDeps: deps(),
      managerDeps: { spawn: (f, a) => { const p = new FakePty(f, a); ptys.push(p); return p; } },
    });
    await app.ready();
    try {
      const res = await app.inject({ method: "POST", url: "/api/agent-install/fx/flows", payload: { methodId: "fx.setup-sh" } });
      expect(res.statusCode).toBe(201);
      const flowId = res.json().flowId as string;
      expect(ptys[0].file).toBe("bash");
      expect(ptys[0].args).toEqual(["-c", "curl -fsSL https://fx.sh/setup.sh | bash"]);
      // One install per agent; a sign-in for that agent waits for it.
      const again = await app.inject({ method: "POST", url: "/api/agent-install/fx/flows", payload: { methodId: "fx.setup-sh" } });
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({ code: "install_in_progress", flowId });
      const login = await app.inject({ method: "POST", url: "/api/agent-auth/fx/flows", payload: { methodId: "fx.vercel-device" } });
      expect(login.statusCode).toBe(409);
      expect(login.json().code).toBe("install_in_progress");
      // Another agent is not blocked.
      expect((await app.inject({ method: "POST", url: "/api/agent-install/codex/flows", payload: { methodId: "codex.standalone-sh" } })).statusCode).toBe(201);
      expect((await app.inject({ method: "POST", url: "/api/agent-install/fx/flows", payload: { methodId: "nope" } })).statusCode).toBe(400);
      expect((await app.inject({ method: "DELETE", url: `/api/agent-install/flows/${flowId}` })).statusCode).toBe(200);
      expect((await app.inject({ method: "DELETE", url: "/api/agent-install/flows/nope" })).statusCode).toBe(404);
      // The hub's routes are not on a worker.
      expect((await app.inject({ method: "POST", url: "/api/remote-servers/x/agent-install/fx/flows", payload: { methodId: "fx.setup-sh" } })).statusCode).toBe(404);
    } finally { await app.close(); }
  });

  it("a running sign-in blocks an install of the same agent; missing tools are named", async () => {
    let hasCurl = false;
    const app = Fastify({ logger: false });
    app.decorate("isReverseConnectWorker", true);
    await app.register(fastifyWebsocket);
    await app.register(agentAuthRoutes, {
      flowManagerDeps: { resolveCommand: () => ({ file: "/bin/fx", args: [] }), spawnPty: (f, a) => new FakePty(f, a), runStatus: async () => ({ stdout: "", stderr: "", exitCode: 1 }) },
    });
    await app.register(agentInstallRoutes, {
      statusDeps: deps(),
      managerDeps: { spawn: (f, a) => new FakePty(f, a), hasCommand: (n) => n !== "curl" || hasCurl },
    });
    await app.ready();
    try {
      const missing = await app.inject({ method: "POST", url: "/api/agent-install/claude-code/flows", payload: { methodId: "claude.native-sh" } });
      expect(missing.statusCode).toBe(409);
      expect(missing.json()).toMatchObject({ code: "method_unavailable", missing: ["curl"] });
      hasCurl = true;
      expect((await app.inject({ method: "POST", url: "/api/agent-auth/fx/flows", payload: { methodId: "fx.vercel-device" } })).statusCode).toBe(201);
      const blocked = await app.inject({ method: "POST", url: "/api/agent-install/fx/flows", payload: { methodId: "fx.setup-sh" } });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().code).toBe("login_in_progress");
    } finally { await app.close(); }
  });

  it("the flow channel replays the output to a late subscriber, takes terminal input and ends with the status-based result", async () => {
    const ptys: FakePty[] = [];
    let installed = false;
    const app = Fastify({ logger: false });
    app.decorate("isReverseConnectWorker", true);
    await app.register(fastifyWebsocket);
    await app.register(agentInstallRoutes, {
      statusDeps: deps({
        findAgentBinary: () => (installed ? "/h/.local/bin/fx" : null),
        runVersion: async () => ({ stdout: "0.0.20\n", stderr: "", exitCode: 0 }),
        readAuth: async () => ({ state: "missing" }),
      }),
      managerDeps: { spawn: (f, a) => { const p = new FakePty(f, a); ptys.push(p); return p; } },
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const created = await app.inject({ method: "POST", url: "/api/agent-install/fx/flows", payload: { methodId: "fx.setup-sh" } });
      const { flowId } = created.json() as { flowId: string };
      ptys[0].print("Installing fx…\r\n");

      const { port } = app.server.address() as { port: number };
      const { default: WebSocket } = await import("ws");
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/agent-install/flows/${flowId}`);
      const events: Array<Record<string, unknown>> = [];
      ws.on("message", (d) => events.push(JSON.parse(String(d))));
      await new Promise((r) => ws.on("open", r));
      await vi.waitFor(() => expect(events[0]).toEqual({ type: "output", data: "Installing fx…\r\n" }));
      ws.send(JSON.stringify({ type: "input", data: "y\r" }));
      await vi.waitFor(() => expect(ptys[0].written).toEqual(["y\r"]));

      installed = true;
      ptys[0].exit(0);
      await vi.waitFor(() => expect(events.at(-1)).toEqual({
        type: "done",
        result: "succeeded",
        binary: { path: "/h/.local/bin/fx", version: "0.0.20" },
        auth: { state: "missing" },
        exitCode: 0,
      }));
      ws.close();
      // An unknown flow answers with a final `done` and closes.
      const gone = new WebSocket(`ws://127.0.0.1:${port}/api/agent-install/flows/nope`);
      const first = await new Promise<Record<string, unknown>>((r) => gone.on("message", (d) => r(JSON.parse(String(d)))));
      expect(first).toMatchObject({ type: "done", result: "failed" });
    } finally { await app.close(); }
  });
});
