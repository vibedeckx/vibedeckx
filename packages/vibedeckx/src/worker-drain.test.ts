import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { blockedWhileDraining, registerWorkerDrainGate, WORKER_DRAINING_CODE } from "./worker-drain.js";

describe("worker drain gate", () => {
  it("blocks mutating requests and WebSocket opens, not reads", () => {
    expect(blockedWhileDraining("POST", undefined)).toBe(true);
    expect(blockedWhileDraining("DELETE", undefined)).toBe(true);
    expect(blockedWhileDraining("GET", "websocket")).toBe(true);
    expect(blockedWhileDraining("GET", undefined)).toBe(false);
    expect(blockedWhileDraining("OPTIONS", undefined)).toBe(false);
  });

  it("answers a retryable 503 only while draining", async () => {
    const app = Fastify();
    const gate = registerWorkerDrainGate(app);
    app.post("/api/agent-sessions/new", async () => ({ ok: true }));
    app.get("/api/agent-sessions", async () => ({ ok: true }));

    expect((await app.inject({ method: "POST", url: "/api/agent-sessions/new" })).statusCode).toBe(200);
    gate.begin();
    const blocked = await app.inject({ method: "POST", url: "/api/agent-sessions/new" });
    expect(blocked.statusCode).toBe(503);
    expect(blocked.headers["retry-after"]).toBeDefined();
    expect(blocked.json()).toMatchObject({ code: WORKER_DRAINING_CODE, retryable: true });
    expect((await app.inject({ method: "GET", url: "/api/agent-sessions" })).statusCode).toBe(200);
    gate.end();
    expect((await app.inject({ method: "POST", url: "/api/agent-sessions/new" })).statusCode).toBe(200);
    expect(app.workerDrain).toBe(gate);
    await app.close();
  });
});
