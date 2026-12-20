import fastifyWebsocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import websocketRoutes from "./websocket-routes.js";
import { WORKER_DRAINING_CODE, WorkerDrainGate } from "../worker-drain.js";

/**
 * A worker draining for an upgrade refuses new turns on agent sockets opened
 * before the drain: those never pass the onRequest gate again.
 */
describe("agent stream while the worker drains", () => {
  let app: FastifyInstance | undefined;
  let socket: WebSocket | undefined;

  afterEach(async () => {
    socket?.close();
    await app?.close();
  });

  it("refuses user_message with a retryable error, and accepts it once the drain ends", async () => {
    const gate = new WorkerDrainGate();
    const sendUserMessage = vi.fn(async () => true);
    app = Fastify({ logger: false });
    app.decorate("authEnabled", false);
    app.decorate("workerDrain", gate);
    app.decorate("storage", {
      projects: { getById: async () => ({ id: "project-1" }) },
      agentSessions: { getById: async () => ({ id: "s1", project_id: "project-1" }) },
    } as never);
    app.decorate("agentSessionManager", { subscribe: async () => () => {}, sendUserMessage } as never);
    app.decorate("reverseConnectManager", { setStatusChangeHandler: vi.fn() } as never);
    app.decorate("remoteSessionMap", new Map());
    app.decorate("remotePatchCache", {} as never);
    app.decorate("remoteExecutorMap", new Map());
    await app.register(fastifyWebsocket);
    await app.register(websocketRoutes);
    await app.listen({ host: "127.0.0.1", port: 0 });

    const ws = new WebSocket(`${app.listeningOrigin.replace("http", "ws")}/api/agent-sessions/s1/stream`);
    socket = ws;
    const frames: Array<Record<string, unknown>> = [];
    ws.on("message", (data) => frames.push(JSON.parse(data.toString())));
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    gate.begin();
    ws.send(JSON.stringify({ type: "user_message", content: "hi" }));
    await vi.waitFor(() => expect(frames.some((f) => f.code === WORKER_DRAINING_CODE)).toBe(true));
    expect(frames.find((f) => f.code === WORKER_DRAINING_CODE)).toMatchObject({ retryable: true });
    expect(sendUserMessage).not.toHaveBeenCalled();

    gate.end();
    ws.send(JSON.stringify({ type: "user_message", content: "hi" }));
    await vi.waitFor(() => expect(sendUserMessage).toHaveBeenCalledWith("s1", "hi"));
  });
});
