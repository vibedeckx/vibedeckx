import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { createSqliteStorage } from "../storage/sqlite.js";
import type { Storage } from "../storage/types.js";
import { getSessionToolsSecret, signSessionToolsToken } from "../utils/session-tools-token.js";
import { getCrossRemoteSecret, signCrossRemoteToken } from "../utils/cross-remote-token.js";
import {
  CANONICAL_PROPOSE_SCHEDULE_TOOL,
  GET_TASK_TOOL,
  LIST_PROJECTS_TOOL,
  LIST_TASKS_TOOL,
  PROPOSE_SCHEDULE_TOOL,
  PROPOSE_TASK_TOOL,
  PROPOSE_TASK_UPDATE_TOOL,
} from "../session-tools-mcp.js";
import sessionMcpRoutes from "./session-mcp-routes.js";

describe("session tools MCP endpoint", () => {
  let app: FastifyInstance;
  let storage: Storage;
  let dir: string;
  let secret: string;
  let alive: boolean;

  const rpc = (token: string | null, body: unknown) =>
    app.inject({
      method: "POST",
      url: "/api/session-mcp",
      headers: token ? { authorization: `Bearer ${token}` } : {},
      payload: body as object,
    });

  const propose = (token: string, args: Record<string, unknown>) =>
    rpc(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: PROPOSE_SCHEDULE_TOOL, arguments: args } });

  const validArgs = { name: "Watch flakiness", cron_expr: "0 9 * * *", prompt: "Check the nightly build" };

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-sessmcp-"));
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    secret = await getSessionToolsSecret(storage);
    alive = true;
    await storage.projects.create({ id: "p1", name: "Mine", path: "/tmp/mine" }, "user-1");

    app = Fastify();
    app.decorate("storage", storage);
    app.decorate("agentSessionManager", { getSessionProcessAlive: () => alive } as never);
    app.decorate("remoteSessionMap", new Map() as never);
    await app.register(sessionMcpRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const payload = (sessionId = "sess-1") => ({ sessionId, projectId: "p1", userId: "user-1" });
  const tokenFor = (sessionId = "sess-1") => signSessionToolsToken(secret, payload(sessionId), Date.now());

  it("rejects a request with no token", async () => {
    expect((await rpc(null, { jsonrpc: "2.0", id: 1, method: "tools/list" })).statusCode).toBe(401);
  });

  it("rejects a forged token", async () => {
    const forged = signSessionToolsToken("wrong-secret", payload(), Date.now());
    expect((await rpc(forged, { jsonrpc: "2.0", id: 1, method: "tools/list" })).statusCode).toBe(401);
  });

  it("rejects an expired token", async () => {
    const expired = signSessionToolsToken(secret, payload(), Date.now() - 1, 1);
    expect((await rpc(expired, { jsonrpc: "2.0", id: 1, method: "tools/list" })).statusCode).toBe(401);
  });

  it("rejects a cross-remote token — the two audiences never overlap", async () => {
    const crossSecret = await getCrossRemoteSecret(storage);
    const crossToken = signCrossRemoteToken(
      crossSecret, { userId: "u1", sessionId: "sess-1", sourceRemoteServerId: null }, Date.now(),
    );
    expect((await rpc(crossToken, { jsonrpc: "2.0", id: 1, method: "tools/list" })).statusCode).toBe(401);
  });

  it("rejects a token whose session process is gone", async () => {
    alive = false;
    expect((await rpc(tokenFor(), { jsonrpc: "2.0", id: 1, method: "tools/list" })).statusCode).toBe(401);
  });

  it("lists the proposals and the task tools", async () => {
    const res = await rpc(tokenFor(), { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.statusCode).toBe(200);
    const tools = res.json().result.tools as Array<{ name: string; description: string }>;
    expect(tools.map((t) => t.name)).toEqual([
      PROPOSE_SCHEDULE_TOOL, PROPOSE_TASK_TOOL, LIST_TASKS_TOOL, GET_TASK_TOOL, PROPOSE_TASK_UPDATE_TOOL,
      LIST_PROJECTS_TOOL,
    ]);
    // The description is the only place the agent learns it must not claim the
    // schedule was created — a regression there is silent otherwise.
    expect(tools[0].description).toMatch(/SUGGESTED/);
    // Same for tasks, plus the two rules the design hinges on: only on request,
    // and record — don't do — the work.
    expect(tools[1].description).toMatch(/only when the user asks/);
    expect(tools[1].description).toMatch(/Do not do the work/);
  });

  it("acknowledges a valid task proposal without creating anything", async () => {
    const res = await rpc(tokenFor(), {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: PROPOSE_TASK_TOOL, arguments: { tasks: [{ title: "Cover remote path", description: "Add a test" }] } },
    });
    const result = res.json().result;
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toMatch(/Do not start working on it/);
    expect(await storage.tasks.getByProjectId("p1")).toEqual([]);
  });

  it("rejects a malformed task proposal so the agent can fix it", async () => {
    for (const args of [{}, { tasks: [] }, { tasks: [{ title: "No description" }] }]) {
      const res = await rpc(tokenFor(), {
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: PROPOSE_TASK_TOOL, arguments: args },
      });
      expect(res.json().result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it.each(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "unknown"])("negotiates MCP version %s", async version => {
    const res = await rpc(tokenFor(), { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: version } });
    expect(res.json().result.protocolVersion).toBe(version === "unknown" ? "2025-11-25" : version);
  });

  it("answers initialize and ping", async () => {
    const init = await rpc(tokenFor(), { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect(init.json().result.serverInfo.name).toBe("vibedeckx-session-tools");
    // Server instructions reach the system prompt, so the scheduling rule lands
    // even when the model never reads the tool list.
    expect(init.json().result.instructions).toContain("propose_schedule");
    expect(init.json().result.instructions).toContain("propose_task");
    expect((await rpc(tokenFor(), { jsonrpc: "2.0", id: 2, method: "ping" })).json().result).toEqual({});
  });

  it("acknowledges a valid proposal without creating anything", async () => {
    const res = await propose(tokenFor(), validArgs);
    expect(res.statusCode).toBe(200);
    const result = res.json().result;
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toMatch(/Nothing has been created yet/);
    // Fire-and-forget: the tool_use message in the conversation is the only artifact.
    expect(await storage.scheduledTasks.getAllEnabled()).toEqual([]);
  });

  it("acknowledges a command proposal too", async () => {
    const { prompt: _prompt, ...rest } = validArgs;
    const res = await propose(tokenFor(), { ...rest, command: "pnpm test --run flaky" });
    expect(res.json().result.isError).toBeUndefined();
  });

  it("rejects an invalid cron expression so the agent can fix it in the same turn", async () => {
    const res = await propose(tokenFor(), { ...validArgs, cron_expr: "not a cron" });
    expect(res.json().result.isError).toBe(true);
    expect(res.json().result.content[0].text).toMatch(/Invalid cron expression/);
  });

  it("rejects an invalid timezone", async () => {
    const res = await propose(tokenFor(), { ...validArgs, timezone: "Mars/Olympus" });
    expect(res.json().result.isError).toBe(true);
  });

  it("rejects missing required arguments", async () => {
    for (const missing of ["name", "cron_expr", "prompt"]) {
      const args: Record<string, unknown> = { ...validArgs };
      delete args[missing];
      const res = await propose(tokenFor(), args);
      expect(res.json().result.isError, missing).toBe(true);
    }
  });

  it("rejects an unknown tool, including the canonical UI-facing name", async () => {
    for (const name of ["remote_bash", CANONICAL_PROPOSE_SCHEDULE_TOOL]) {
      const res = await rpc(tokenFor(), { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } });
      expect(res.json().result.isError, name).toBe(true);
    }
  });

  it("accepts notifications with no id and rejects malformed envelopes", async () => {
    expect((await rpc(tokenFor(), { jsonrpc: "2.0", method: "notifications/initialized" })).statusCode).toBe(202);
    expect((await rpc(tokenFor(), { hello: "world" })).statusCode).toBe(400);
  });
});
