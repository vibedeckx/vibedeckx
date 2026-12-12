import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyWebsocket from "@fastify/websocket";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { createSqliteStorage } from "../storage/sqlite.js";
import type { Storage } from "../storage/types.js";
import { AGENT_AUTH_CAPABILITY } from "../reverse-connect-capabilities.js";
import agentAuthRoutes from "./agent-auth-routes.js";

describe("agent-auth hub routes", () => {
  let app: FastifyInstance;
  let storage: Storage;
  let dir: string;
  let mine: string;
  let old: string;
  let theirs: string;
  const sendHttpRequest = vi.fn();

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-agent-auth-routes-"));
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    mine = (await storage.remoteServers.create({ name: "box" }, "local")).id;
    await storage.remoteServers.updateWorkerVersion(mine, "0.3.63", ["http:POST /api/agent-auth/:param/flows", AGENT_AUTH_CAPABILITY]);
    old = (await storage.remoteServers.create({ name: "old" }, "local")).id;
    await storage.remoteServers.updateWorkerVersion(old, "0.3.62", ["http:GET /api/path/agent-sessions"]);
    theirs = (await storage.remoteServers.create({ name: "theirs" }, "someone-else")).id;
    await storage.remoteServers.updateWorkerVersion(theirs, "0.3.63", [AGENT_AUTH_CAPABILITY]);
    sendHttpRequest.mockReset();
    sendHttpRequest.mockResolvedValue({ ok: true, status: 201, data: { flowId: "flow-1" } });

    app = Fastify({ logger: false });
    app.decorate("authEnabled", false);
    app.decorate("isReverseConnectWorker", false);
    app.decorate("storage", storage);
    app.decorate("reverseConnectManager", { isConnected: () => true, sendHttpRequest } as never);
    await app.register(fastifyWebsocket);
    await app.register(agentAuthRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const start = (serverId: string, methodId = "codex.device", agent = "codex") =>
    app.inject({ method: "POST", url: `/api/remote-servers/${serverId}/agent-auth/${agent}/flows`, payload: { methodId } });

  it("lists an agent's methods without argv", async () => {
    const res = await app.inject({ method: "GET", url: "/api/agent-auth/fx/methods" });
    expect(res.json().manualCommand).toBe("fx login");
    expect(res.json().methods).toEqual([
      { id: "fx.vercel-device", label: expect.any(String), available: true },
      { id: "fx.grok", label: expect.any(String), available: true },
      { id: "fx.codex", label: expect.any(String), available: true },
      { id: "fx.google", label: expect.any(String), available: true },
      { id: "fx.vercel-key", label: expect.any(String), available: true, secretInput: { label: "AI Gateway API key" } },
      { id: "fx.google-key", label: expect.any(String), available: true, secretInput: { label: "Gemini API key" } },
    ]);
  });

  it("starts a flow on the owner's machine over the tunnel", async () => {
    const res = await start(mine);
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toEqual({ flowId: "flow-1" });
    expect(sendHttpRequest).toHaveBeenCalledWith(mine, "POST", "/api/agent-auth/codex/flows", { methodId: "codex.device" }, undefined, expect.anything());
  });

  it("another tenant's machine is not found", async () => {
    expect((await start(theirs)).statusCode).toBe(404);
    expect(sendHttpRequest).not.toHaveBeenCalled();
  });

  it("forwards skipIfSignedIn and passes an already-signed-in answer through", async () => {
    sendHttpRequest.mockResolvedValueOnce({ ok: true, status: 200, data: { alreadySignedIn: true, status: { state: "ok", method: "chatgpt" } } });
    const res = await app.inject({ method: "POST", url: `/api/remote-servers/${mine}/agent-auth/codex/flows`, payload: { methodId: "codex.device", skipIfSignedIn: true } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ alreadySignedIn: true, status: { state: "ok", method: "chatgpt" } });
    expect(sendHttpRequest).toHaveBeenCalledWith(mine, "POST", "/api/agent-auth/codex/flows", { methodId: "codex.device", skipIfSignedIn: true }, undefined, expect.anything());
  });

  it("an old worker gets worker_unsupported, never a request", async () => {
    const res = await start(old);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("worker_unsupported");
    expect(sendHttpRequest).not.toHaveBeenCalled();
  });

  it("rejects a method of another agent", async () => {
    expect((await start(mine, "fx.vercel-device", "codex")).statusCode).toBe(400);
  });

  it("passes the worker's 409 through", async () => {
    sendHttpRequest.mockResolvedValueOnce({ ok: false, status: 409, data: { error: "busy", code: "flow_in_progress" } });
    const res = await start(mine);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("flow_in_progress");
  });

  it("cancel only reaches a flow this hub started", async () => {
    expect((await app.inject({ method: "DELETE", url: "/api/agent-auth/flows/unknown" })).statusCode).toBe(404);
    await start(mine);
    sendHttpRequest.mockResolvedValueOnce({ ok: true, status: 200, data: { ok: true } });
    const res = await app.inject({ method: "DELETE", url: "/api/agent-auth/flows/flow-1" });
    expect(res.statusCode).toBe(200);
    expect(sendHttpRequest).toHaveBeenLastCalledWith(mine, "DELETE", "/api/agent-auth/flows/flow-1", undefined, undefined, expect.anything());
  });

  it("the worker-side routes are not served by a hub", async () => {
    const res = await app.inject({ method: "POST", url: "/api/agent-auth/codex/flows", payload: { methodId: "codex.device" } });
    expect(res.statusCode).toBe(404);
  });

  it("a 409 from the worker hands back the running flow so the owner can re-attach or cancel", async () => {
    sendHttpRequest.mockResolvedValueOnce({ ok: false, status: 409, data: { error: "busy", code: "flow_in_progress", flowId: "flow-running" } });
    const res = await start(mine);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "flow_in_progress", flowId: "flow-running" });
    sendHttpRequest.mockResolvedValueOnce({ ok: true, status: 200, data: { ok: true } });
    expect((await app.inject({ method: "DELETE", url: "/api/agent-auth/flows/flow-running" })).statusCode).toBe(200);
  });

  it("re-checks machine ownership on every operation, not only at creation", async () => {
    await start(mine);
    await storage.remoteServers.delete(mine, "local");
    expect((await app.inject({ method: "DELETE", url: "/api/agent-auth/flows/flow-1" })).statusCode).toBe(404);
    expect(sendHttpRequest).toHaveBeenCalledTimes(1);
  });

  it("relays structured input to the worker without logging it", async () => {
    await start(mine);
    const log = vi.spyOn(console, "log");
    sendHttpRequest.mockResolvedValueOnce({ ok: false, status: 409, data: { code: "no_input_step" } });
    const res = await app.inject({ method: "POST", url: "/api/agent-auth/flows/flow-1/input", payload: { stepId: "s", value: "SECRET-VALUE" } });
    expect(res.statusCode).toBe(409);
    expect(sendHttpRequest).toHaveBeenLastCalledWith(mine, "POST", "/api/agent-auth/flows/flow-1/input", { stepId: "s", value: "SECRET-VALUE" }, 45_000, expect.anything());
    // Only the worker's own answer fields come back — even a worker echoing the value is not passed through.
    sendHttpRequest.mockResolvedValueOnce({ ok: true, status: 200, data: { ok: true, httpStatus: 302, value: "SECRET-VALUE" } });
    const ok = await app.inject({ method: "POST", url: "/api/agent-auth/flows/flow-1/input", payload: { stepId: "s", value: "SECRET-VALUE" } });
    expect(ok.json()).toEqual({ ok: true, httpStatus: 302 });
    expect(JSON.stringify(log.mock.calls)).not.toContain("SECRET-VALUE");
    expect(JSON.stringify(log.mock.calls)).toContain("event=input");
    log.mockRestore();
  });

  it("relays an API key to the worker for a key method only, never logging it", async () => {
    const log = vi.spyOn(console, "log");
    const post = (payload: object) => app.inject({ method: "POST", url: `/api/remote-servers/${mine}/agent-auth/codex/flows`, payload });
    expect((await post({ methodId: "codex.api-key" })).statusCode).toBe(400);
    expect(sendHttpRequest).not.toHaveBeenCalled();
    expect((await post({ methodId: "codex.api-key", secret: "sk-SECRET-KEY" })).statusCode).toBe(201);
    expect(sendHttpRequest).toHaveBeenLastCalledWith(mine, "POST", "/api/agent-auth/codex/flows", { methodId: "codex.api-key", secret: "sk-SECRET-KEY" }, undefined, expect.anything());
    // A stray `secret` on another method is not forwarded.
    await post({ methodId: "codex.device", secret: "sk-SECRET-KEY" });
    expect(sendHttpRequest).toHaveBeenLastCalledWith(mine, "POST", "/api/agent-auth/codex/flows", { methodId: "codex.device" }, undefined, expect.anything());
    expect(JSON.stringify(log.mock.calls)).not.toContain("SECRET-KEY");
    log.mockRestore();
  });
});

describe("agent-auth worker routes", () => {
  let app: FastifyInstance;
  let statusOut = { stdout: "Logged in using ChatGPT\n", stderr: "", exitCode: 0 as number | null };
  let spawned = 0;
  let printed: (data: string) => void = () => {};
  let exited: () => void = () => {};

  beforeEach(async () => {
    app = Fastify({ logger: false });
    app.decorate("authEnabled", false);
    app.decorate("isReverseConnectWorker", true);
    await app.register(fastifyWebsocket);
    await app.register(agentAuthRoutes, {
      flowManagerDeps: {
        resolveCommand: () => ({ file: "/bin/codex", args: [] }),
        spawnPty: () => (spawned++, {
          pid: 1,
          onData: (l: (d: string) => void) => { printed = l; },
          onExit: (l: (e: { exitCode: number }) => void) => { exited = () => l({ exitCode: 0 }); },
          write: () => {},
          resize: () => {},
          kill: () => exited(),
        }),
        runStatus: async () => statusOut,
      },
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
  });

  afterEach(async () => { await app.close(); });

  it("POST /api/agent-auth/:agentType/flows, replay on the flow channel, DELETE /api/agent-auth/flows/:flowId", async () => {
    const created = await app.inject({ method: "POST", url: "/api/agent-auth/codex/flows", payload: { methodId: "codex.device" } });
    expect(created.statusCode).toBe(201);
    const { flowId } = created.json();
    expect((await app.inject({ method: "POST", url: "/api/agent-auth/codex/flows", payload: { methodId: "codex.device" } })).statusCode).toBe(409);
    // The code is printed before anyone subscribes, and only once.
    printed("Enter this one-time code: ABCD-12345\r\n");

    const { port } = app.server.address() as { port: number };
    const { default: WebSocket } = await import("ws");
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/agent-auth/flows/${flowId}`);
    const events: Array<{ type: string; data?: string; result?: string }> = [];
    ws.on("message", (d) => events.push(JSON.parse(String(d))));
    await new Promise((r) => ws.on("open", r));
    await vi.waitFor(() => expect(events.length).toBeGreaterThanOrEqual(2));
    expect(events[0].type).toBe("steps");
    expect(events[1]).toEqual({ type: "output", data: "Enter this one-time code: ABCD-12345\r\n" });

    expect((await app.inject({ method: "DELETE", url: `/api/agent-auth/flows/${flowId}` })).statusCode).toBe(200);
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: "done", result: "succeeded" }));
    expect((await app.inject({ method: "DELETE", url: "/api/agent-auth/flows/nope" })).statusCode).toBe(404);
    // An ended flow takes no more input.
    expect((await app.inject({ method: "POST", url: `/api/agent-auth/flows/${flowId}/input`, payload: { stepId: "x", value: "y" } })).statusCode).toBe(409);
    ws.close();
  });

  it("loopback_paste: delivers a valid callback with ONE real GET and never follows the redirect", async () => {
    const { createServer } = await import("node:http");
    const hits: string[] = [];
    const cli = createServer((req, res) => {
      hits.push(req.url ?? "");
      // What a CLI's callback server does after the exchange — must not be followed.
      res.writeHead(302, { location: `http://127.0.0.1:${(cli.address() as { port: number }).port}/success` });
      res.end();
    });
    await new Promise<void>((r) => cli.listen(0, "127.0.0.1", r));
    const cliPort = (cli.address() as { port: number }).port;
    try {
      const created = await app.inject({ method: "POST", url: "/api/agent-auth/fx/flows", payload: { methodId: "fx.codex" } });
      const { flowId } = created.json();
      const redirect = encodeURIComponent(`http://127.0.0.1:${cliPort}/auth/callback`);
      printed(`Open this URL to sign in with Codex:\r\nhttps://auth.openai.com/oauth/authorize?redirect_uri=${redirect}&state=ST4TE\r\n`);
      const input = (value: string) => app.inject({ method: "POST", url: `/api/agent-auth/flows/${flowId}/input`, payload: { stepId: "loopback", value } });

      const forged = await input(`http://127.0.0.1:${cliPort}/auth/callback?code=c&state=FORGED`);
      expect(forged.statusCode).toBe(400);
      expect(forged.json().code).toBe("invalid_callback");
      expect(hits).toEqual([]);

      const good = await input(`http://localhost:${cliPort}/auth/callback?code=c&state=ST4TE`);
      expect(good.statusCode, good.body).toBe(200);
      expect(good.json()).toEqual({ ok: true, httpStatus: 302 });
      expect(hits).toEqual(["/auth/callback?code=c&state=ST4TE"]);
      expect((await input(`http://localhost:${cliPort}/auth/callback?code=c&state=ST4TE`)).statusCode).toBe(409);
      expect(hits).toHaveLength(1);
      await app.inject({ method: "DELETE", url: `/api/agent-auth/flows/${flowId}` });
    } finally {
      cli.close();
    }
  });

  it("skipIfSignedIn answers alreadySignedIn without running the login, and runs it when signed out", async () => {
    statusOut = { stdout: "Logged in using ChatGPT\n", stderr: "", exitCode: 0 };
    spawned = 0;
    const skipped = await app.inject({ method: "POST", url: "/api/agent-auth/codex/flows", payload: { methodId: "codex.device", skipIfSignedIn: true } });
    expect(skipped.statusCode).toBe(200);
    expect(skipped.json()).toMatchObject({ alreadySignedIn: true, status: { state: "ok" } });
    expect(spawned).toBe(0);

    statusOut = { stdout: "", stderr: "Not logged in\n", exitCode: 1 };
    const started = await app.inject({ method: "POST", url: "/api/agent-auth/codex/flows", payload: { methodId: "codex.device", skipIfSignedIn: true } });
    expect(started.statusCode).toBe(201);
    expect(spawned).toBe(1);
    await app.inject({ method: "DELETE", url: `/api/agent-auth/flows/${started.json().flowId}` });
  });
});
