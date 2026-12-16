import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import agentSessionRoutes from "./agent-session-routes.js";
import { getLogger } from "../logger.js";

let app: FastifyInstance;

async function makeApp(active: boolean) {
  const switchMode = vi.fn(async () => true);
  const acceptPlanAndRestart = vi.fn(async () => true);
  const sendHttpRequest = vi.fn(async () => ({ status: 200, ok: true, data: { success: true } }));
  app = Fastify();
  app.decorate("storage", {
    projects: { getById: async () => ({ id: "p1", path: "/tmp/p" }) },
    agentSessions: { getById: async () => ({ id: "s1", project_id: "p1", branch: "dev" }) },
    remoteSessionMappings: { getByLocal: async () => undefined },
  } as never);
  app.decorate("agentSessionManager", {
    getSession: () => ({ id: "s1", projectId: "p1" }),
    switchMode,
    acceptPlanAndRestart,
  } as never);
  app.decorate("workflowEngine", { isSessionInActiveRun: () => active } as never);
  app.decorate("remoteSessionMap", new Map([
    ["remote-srv-p1-s1", { remoteServerId: "srv", remoteSessionId: "s1" }],
  ]) as never);
  app.decorate("reverseConnectManager", { isConnected: () => true, sendHttpRequest } as never);
  await app.register(agentSessionRoutes);
  return { switchMode, acceptPlanAndRestart, sendHttpRequest };
}

afterEach(async () => { vi.restoreAllMocks(); if (app) await app.close(); });

describe("mode switch diagnostics", () => {
  const interaction = {
    source: "keyboard-or-assistive", sequence: 7, eventTimeMs: 1750000000678,
    pageStartedAtMs: 1750000000000, isTrusted: true,
  };

  it("logs only allowed fields at the hub and worker and forwards the same event", async () => {
    const { sendHttpRequest } = await makeApp(false);
    const log = vi.spyOn(getLogger(), "info");
    const payload = { mode: "plan", interaction: { ...interaction, extra: "never log" } };
    for (const sessionId of ["remote-srv-p1-s1", "s1"]) {
      const result = await app.inject({ method: "POST", url: `/api/agent-sessions/${sessionId}/switch-mode`, payload });
      expect(result.statusCode).toBe(200);
      expect(log).toHaveBeenCalledWith({ sessionId, mode: "plan", interaction }, "[AgentSession] switch-mode requested");
    }
    expect(sendHttpRequest).toHaveBeenCalledWith(
      "srv", "POST", "/api/agent-sessions/s1/switch-mode", { mode: "plan", interaction }, undefined, expect.any(Object),
    );
  });

  it("keeps the old request shape when metadata is missing or malformed", async () => {
    const { sendHttpRequest } = await makeApp(false);
    for (const value of [undefined, { ...interaction, source: "arbitrary text" }, { ...interaction, sequence: -1 }]) {
      const result = await app.inject({
        method: "POST", url: "/api/agent-sessions/remote-srv-p1-s1/switch-mode",
        payload: { mode: "plan", interaction: value },
      });
      expect(result.statusCode).toBe(200);
      expect(sendHttpRequest).toHaveBeenLastCalledWith(
        "srv", "POST", "/api/agent-sessions/s1/switch-mode", { mode: "plan" }, undefined, expect.any(Object),
      );
    }
  });
});

describe("agent session workflow permission guards", () => {
  it("rejects switch-mode and accept-plan while the session is in an active review", async () => {
    const { switchMode, acceptPlanAndRestart } = await makeApp(true);

    const switched = await app.inject({
      method: "POST", url: "/api/agent-sessions/s1/switch-mode", payload: { mode: "edit" },
    });
    const accepted = await app.inject({
      method: "POST", url: "/api/agent-sessions/s1/accept-plan", payload: { planContent: "do it" },
    });

    expect(switched.statusCode).toBe(409);
    expect(accepted.statusCode).toBe(409);
    expect(switchMode).not.toHaveBeenCalled();
    expect(acceptPlanAndRestart).not.toHaveBeenCalled();
  });

  it("keeps both permission routes available outside an active review", async () => {
    const { switchMode, acceptPlanAndRestart } = await makeApp(false);

    const switched = await app.inject({
      method: "POST", url: "/api/agent-sessions/s1/switch-mode", payload: { mode: "plan" },
    });
    const accepted = await app.inject({
      method: "POST", url: "/api/agent-sessions/s1/accept-plan", payload: { planContent: "do it" },
    });

    expect(switched.statusCode).toBe(200);
    expect(accepted.statusCode).toBe(200);
    expect(switchMode).toHaveBeenCalledWith("s1", "/tmp/p", "plan");
    expect(acceptPlanAndRestart).toHaveBeenCalledWith("s1", "/tmp/p", "do it");
  });
});
