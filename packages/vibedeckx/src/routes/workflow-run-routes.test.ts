import { describe, it, expect, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

vi.mock("../utils/review-brief.js", () => ({
  generateIntentBrief: vi.fn(async () => "distilled brief"),
}));
import { generateIntentBrief } from "../utils/review-brief.js";
import workflowRunRoutes from "./workflow-run-routes.js";
import { WorkflowError } from "../workflow-engine.js";

const mockGenerateIntentBrief = vi.mocked(generateIntentBrief);

const project = { id: "p1", name: "p", path: "/tmp/p" };
const run = { id: "r1", project_id: "p1", branch: "dev", status: "waiting_feedback" };
const preparingRun = { ...run, status: "preparing" };

let app: FastifyInstance;

function makeApp(overrides: { engine?: Record<string, unknown>; runs?: Record<string, unknown>; sessions?: Record<string, unknown> } = {}) {
  app = Fastify();
  app.decorate("authEnabled", false);
  app.decorate("storage", {
    projects: {
      getById: async (id: string) => (id === "p1" ? project : undefined),
      getByPath: async (p: string) => (p === "/tmp/p" ? project : undefined),
    },
    agentSessions: {
      getById: async (id: string) =>
        id === "s-src" || id === "s" || id === "s-rev"
          ? { id, project_id: "p1", branch: "dev" }
          : undefined,
      ...(overrides.sessions ?? {}),
    },
    // No machine linked: the hub has nowhere to send project-scoped calls.
    projectRemotes: {
      getByProject: async () => [],
      getByProjectAndServer: async () => undefined,
    },
    workflowRuns: {
      getActive: async () => [run],
      getAwaitingDismissal: async () => [],
      getById: async (id: string) => (id === "r1" ? run : undefined),
      listReviewedSourceSessions: async () => ["s-src"],
      getAddressingFeedback: async () => [],
      ...(overrides.runs ?? {}),
    },
    workflowRunSteps: {
      getOpenByRuns: async () => [],
    },
  } as never);
  app.decorate("workflowEngine", {
    startAdhocReview: vi.fn(async () => run),
    prepareAdhocReview: vi.fn(async () => preparingRun),
    activateAdhocReview: vi.fn(async () => run),
    getReviewerCandidate: vi.fn(async () => ({
      available: true,
      sessionId: "s-rev",
      title: "Review - Task",
      agentType: "codex",
      reason: null,
    })),
    approveFeedback: vi.fn(async () => ({ ...run, status: "completed" })),
    cancelRun: vi.fn(async () => ({ ...run, status: "cancelled" })),
    ...(overrides.engine ?? {}),
  } as never);
  // Remote-id branches (workflow-run-remote-routes.test.ts covers proxying
  // itself) — an empty map means every "remote-" id here is an unmapped
  // session/run, exercised by the "unknown project" test below.
  app.decorate("remoteSessionMap", new Map() as never);
  app.decorate("reverseConnectManager", null as never);
  app.decorate("eventBus", { emit: vi.fn() } as never);
  app.decorate("agentSessionManager", { loadMessages: async () => [] } as never);
  return app;
}

afterEach(async () => {
  if (app) await app.close();
  mockGenerateIntentBrief.mockClear();
});

describe("workflow-run-routes", () => {
  it("POST 404s a source session the hub would have to run itself", async () => {
    // Every session runs on a machine (a `remote-` id); the hub reviews
    // nothing in-process. Remote proxying: workflow-run-remote-routes.test.ts.
    const prepareAdhocReview = vi.fn(async () => preparingRun);
    const startAdhocReview = vi.fn(async () => run);
    const app = makeApp({ engine: { prepareAdhocReview, startAdhocReview } });
    await app.register(workflowRunRoutes);
    const res = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", branch: "dev", sourceSessionId: "s-src", reviewFocus: "tests" },
    });
    expect(res.statusCode).toBe(404);
    expect(prepareAdhocReview).not.toHaveBeenCalled();
    expect(startAdhocReview).not.toHaveBeenCalled();
  });

  it("POST rejects competing or blank reviewer selection fields", async () => {
    const app = makeApp();
    await app.register(workflowRunRoutes);
    const both = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: {
        projectId: "p1", sourceSessionId: "s-src",
        reviewerSessionId: "s-rev", reviewerAgentType: "codex",
      },
    });
    expect(both.statusCode).toBe(400);
    const blank = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: "s-src", reviewerSessionId: "  " },
    });
    expect(blank.statusCode).toBe(400);
  });

  // The dialog pre-generates on open and sends "" when that produced nothing.
  // Re-distilling here would repeat two model calls that just failed, on the
  // request the user is actively waiting on — the field's presence, not its
  // content, is what says the client already tried.
  it("POST /intent-brief 404s a non-remote source session", async () => {
    const app = makeApp();
    await app.register(workflowRunRoutes);
    const res = await app.inject({
      method: "POST", url: "/api/workflow-runs/intent-brief",
      payload: { projectId: "p1", sourceSessionId: "s-src" },
    });
    expect(res.statusCode).toBe(404);
    expect(mockGenerateIntentBrief).not.toHaveBeenCalled();
  });

  it("GET reviewer candidate 404s a non-remote source session", async () => {
    const getReviewerCandidate = vi.fn();
    const app = makeApp({ engine: { getReviewerCandidate } });
    await app.register(workflowRunRoutes);
    const res = await app.inject({
      method: "GET",
      url: "/api/workflow-runs/reviewer-candidate?projectId=p1&sourceSessionId=s-src",
    });
    expect(res.statusCode).toBe(404);
    expect(getReviewerCandidate).not.toHaveBeenCalled();
  });

  it("POST 404s an unmapped remote session id and an unknown project", async () => {
    const app = makeApp();
    await app.register(workflowRunRoutes);
    // Remote proxying itself is covered by workflow-run-remote-routes.test.ts;
    // here remoteSessionMap is empty, so this "remote-" id is simply unmapped.
    const remote = await app.inject({ method: "POST", url: "/api/workflow-runs", payload: { projectId: "p1", sourceSessionId: "remote-x" } });
    expect(remote.statusCode).toBe(404);
    const missing = await app.inject({ method: "POST", url: "/api/workflow-runs", payload: { projectId: "nope", sourceSessionId: "s" } });
    expect(missing.statusCode).toBe(404);
  });

  it("POST rejects a sourceSessionId belonging to another project", async () => {
    const app = makeApp({
      sessions: { getById: async (id: string) => (id === "s-other" ? { id, project_id: "p2" } : undefined) },
    });
    await app.register(workflowRunRoutes);
    const wrongProject = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: "s-other" },
    });
    expect(wrongProject.statusCode).toBe(404);
    const missingSession = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: "s-does-not-exist" },
    });
    expect(missingSession.statusCode).toBe(404);
  });

  it("POST /api/path/workflow-runs/prepare creates a stable remote review placeholder", async () => {
    const prepareAdhocReview = vi.fn(async () => preparingRun);
    const app = makeApp({ engine: { prepareAdhocReview } });
    await app.register(workflowRunRoutes);

    const res = await app.inject({
      method: "POST",
      url: "/api/path/workflow-runs/prepare",
      payload: {
        sourceSessionId: "s-src",
        reviewFocus: "compat coverage",
        runId: "r1",
        newReviewerSessionId: "s-rev",
      },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().run.status).toBe("preparing");
    expect(prepareAdhocReview).toHaveBeenCalledWith(expect.objectContaining({
      project: { id: "p1", path: "/tmp/p" },
      branch: "dev",
      sourceSessionId: "s-src",
      runId: "r1",
      newReviewerSessionId: "s-rev",
    }));
  });

  it("POST /api/path/workflow-runs/:id/activate hands the brief to the prepared review", async () => {
    const activateAdhocReview = vi.fn(async () => run);
    const app = makeApp({ engine: { activateAdhocReview } });
    await app.register(workflowRunRoutes);

    const res = await app.inject({
      method: "POST",
      url: "/api/path/workflow-runs/r1/activate",
      payload: { intentBrief: "client brief", reviewContextMode: "briefed" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().run.id).toBe("r1");
    expect(activateAdhocReview).toHaveBeenCalledWith("r1", {
      intentBrief: "client brief",
      blind: false,
    });
  });

  it("GET answers an empty list for a project with no machine to ask", async () => {
    // The worker owns its runs (GET /api/path/workflow-runs below); the hub
    // keeps none of its own.
    const app = makeApp();
    await app.register(workflowRunRoutes);
    const res = await app.inject({ method: "GET", url: "/api/workflow-runs?projectId=p1&branch=dev" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ runs: [], reviewedSessionIds: [], awaitingDismissal: [], addressingFeedback: [] });
  });

  it("dismiss closes a finished loop's card locally (the same route serves the worker side)", async () => {
    const dismissFinishedLoop = vi.fn(async () => ({ ...run, kind: "repeat", status: "completed", awaiting_dismissal: 0 }));
    const app = makeApp({ engine: { dismissFinishedLoop } });
    await app.register(workflowRunRoutes);
    const res = await app.inject({ method: "POST", url: "/api/workflow-runs/r1/dismiss" });
    expect(res.statusCode).toBe(200);
    expect(res.json().run.awaiting_dismissal).toBe(0);
    expect(dismissFinishedLoop).toHaveBeenCalledWith("r1");
    expect((await app.inject({ method: "POST", url: "/api/workflow-runs/nope/dismiss" })).statusCode).toBe(404);
  });

  it("GET /api/path/workflow-runs carries reviewed sessions for the worker side too", async () => {
    const app = makeApp();
    await app.register(workflowRunRoutes);
    const res = await app.inject({
      method: "GET",
      url: `/api/path/workflow-runs?path=${encodeURIComponent("/tmp/p")}&branch=dev`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().reviewedSessionIds).toEqual(["s-src"]);
  });

  it("gate approve calls engine and returns the run", async () => {
    const app = makeApp();
    await app.register(workflowRunRoutes);
    const res = await app.inject({
      method: "POST", url: "/api/workflow-runs/r1/gate",
      payload: { action: "approve", editedPayload: "edited" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().run.status).toBe("completed");
  });

  it("gate maps bad-state to 409", async () => {
    const app = makeApp({
      engine: { approveFeedback: vi.fn(async () => { throw new WorkflowError("bad-state", "no"); }) },
    });
    await app.register(workflowRunRoutes);
    const res = await app.inject({ method: "POST", url: "/api/workflow-runs/r1/gate", payload: { action: "approve" } });
    expect(res.statusCode).toBe(409);
  });

  it("gate accept and rereview reach their engine actions; rereview forwards extend", async () => {
    const acceptResult = vi.fn(async () => ({ ...run, status: "completed" }));
    const approveRereview = vi.fn(async () => ({ ...run, status: "waiting_reviewer" }));
    const app = makeApp({ engine: { acceptResult, approveRereview } });
    await app.register(workflowRunRoutes);

    const accepted = await app.inject({ method: "POST", url: "/api/workflow-runs/r1/gate", payload: { action: "accept" } });
    expect(accepted.statusCode).toBe(200);
    expect(acceptResult).toHaveBeenCalledWith("r1");

    await app.inject({ method: "POST", url: "/api/workflow-runs/r1/gate", payload: { action: "rereview" } });
    expect(approveRereview).toHaveBeenLastCalledWith("r1", { extend: false });
    await app.inject({ method: "POST", url: "/api/workflow-runs/r1/gate", payload: { action: "rereview", extend: true } });
    expect(approveRereview).toHaveBeenLastCalledWith("r1", { extend: true });

    const unknown = await app.inject({ method: "POST", url: "/api/workflow-runs/r1/gate", payload: { action: "nope" } });
    expect(unknown.statusCode).toBe(400);
  });

  it("a busy reviewer at the rereview gate is a 409, not a failure", async () => {
    const app = makeApp({
      engine: { approveRereview: vi.fn(async () => { throw new WorkflowError("session-busy", "reviewer 正在回复中"); }) },
    });
    await app.register(workflowRunRoutes);
    const res = await app.inject({ method: "POST", url: "/api/workflow-runs/r1/gate", payload: { action: "rereview" } });
    expect(res.statusCode).toBe(409);
  });

  it("starts a repeat loop on the worker mirror and drives its pause / resume through the gate", async () => {
    const loop = { ...run, id: "l1", kind: "repeat", status: "running_task" };
    const startRepeatLoop = vi.fn(async () => loop);
    const pauseLoop = vi.fn(async () => loop);
    const resumeLoop = vi.fn(async () => loop);
    const app = makeApp({
      engine: { startRepeatLoop, pauseLoop, resumeLoop },
      runs: { getById: async (id: string) => (id === "l1" ? loop : undefined) },
    });
    await app.register(workflowRunRoutes);

    const started = await app.inject({
      method: "POST", url: "/api/path/workflow-loops",
      payload: { path: "/tmp/p", branch: "dev", name: "Orders", prompt: "next order", maxIterations: 7, checkCommand: "npm test" },
    });
    expect(started.statusCode).toBe(201);
    expect(startRepeatLoop).toHaveBeenCalledWith(expect.objectContaining({
      project: expect.objectContaining({ id: "p1" }), branch: "dev", name: "Orders", prompt: "next order",
      maxIterations: 7, checkCommand: "npm test",
    }));
    expect((await app.inject({ method: "POST", url: "/api/path/workflow-loops", payload: { path: "/tmp/p" } })).statusCode).toBe(400);

    // The dialog's preset rides along untouched (display only) …
    const preset = { kind: "plan", fields: { planFile: "PLAN.md" }, edited: true };
    expect((await app.inject({
      method: "POST", url: "/api/path/workflow-loops", payload: { path: "/tmp/p", prompt: "next step", preset },
    })).statusCode).toBe(201);
    expect(startRepeatLoop).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: "next step", preset }));
    // … and a malformed one is refused, not silently dropped.
    for (const bad of [
      "plan", { kind: "tasks" }, { kind: "plan", fields: { planFile: 3 } }, { kind: "plan", fields: ["x"] },
      { kind: "plan", edited: "yes" }, { kind: "plan", fields: { big: "x".repeat(16 * 1024 + 1) } },
    ]) {
      const res = await app.inject({ method: "POST", url: "/api/path/workflow-loops", payload: { path: "/tmp/p", prompt: "p", preset: bad } });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatch(/^preset/);
    }
    expect(startRepeatLoop).toHaveBeenCalledTimes(2);

    // The handoff switch (loop-presets design §5) is a plain boolean.
    expect((await app.inject({
      method: "POST", url: "/api/path/workflow-loops", payload: { path: "/tmp/p", prompt: "next step", handoff: true },
    })).statusCode).toBe(201);
    expect(startRepeatLoop).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: "next step", handoff: true }));
    const badHandoff = await app.inject({ method: "POST", url: "/api/path/workflow-loops", payload: { path: "/tmp/p", prompt: "p", handoff: "yes" } });
    expect(badHandoff.statusCode).toBe(400);
    expect(badHandoff.json().error).toBe("handoff must be a boolean");
    expect(startRepeatLoop).toHaveBeenCalledTimes(3);

    expect((await app.inject({ method: "POST", url: "/api/workflow-runs/l1/gate", payload: { action: "pause" } })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/workflow-runs/l1/gate", payload: { action: "resume" } })).statusCode).toBe(200);
    expect(pauseLoop).toHaveBeenCalledWith("l1");
    expect(resumeLoop).toHaveBeenCalledWith("l1");
  });

  it("schedule-resume validates `at` on the local route and its path mirror; null cancels", async () => {
    const gate = { ...run, id: "l1", kind: "repeat", status: "waiting_resume" };
    const scheduleLoopResume = vi.fn(async () => gate);
    const app = makeApp({
      engine: { scheduleLoopResume },
      runs: { getById: async (id: string) => (id === "l1" ? gate : undefined) },
    });
    await app.register(workflowRunRoutes);
    const hour = 60 * 60_000;
    for (const url of ["/api/workflow-runs/l1/schedule-resume", "/api/path/workflow-runs/l1/schedule-resume"]) {
      scheduleLoopResume.mockClear();
      const post = (payload: Record<string, unknown>) => app.inject({ method: "POST", url, payload });

      const past = await post({ at: Date.now() - 1_000 });
      expect(past.statusCode).toBe(400);
      expect(past.json().error).toBe("at must be in the future");
      const tooFar = await post({ at: Date.now() + 7 * 24 * hour + hour });
      expect(tooFar.statusCode).toBe(400);
      expect(tooFar.json().error).toBe("at must be at most 7 days ahead");
      expect((await post({})).statusCode).toBe(400);
      expect((await post({ at: "tomorrow" })).statusCode).toBe(400);
      expect(scheduleLoopResume).not.toHaveBeenCalled();

      const at = Date.now() + 5 * hour;
      expect((await post({ at })).statusCode).toBe(200);
      expect(scheduleLoopResume).toHaveBeenLastCalledWith("l1", at);
      expect((await post({ at: null })).statusCode).toBe(200);
      expect(scheduleLoopResume).toHaveBeenLastCalledWith("l1", null);
      expect((await app.inject({ method: "POST", url: url.replace("l1", "nope"), payload: { at: null } })).statusCode).toBe(404);
    }

    scheduleLoopResume.mockRejectedValueOnce(new WorkflowError("bad-state", "The loop is not waiting to continue"));
    expect((await app.inject({ method: "POST", url: "/api/workflow-runs/l1/schedule-resume", payload: { at: null } })).statusCode).toBe(409);
  });

  it("gate finalize calls requestFinalVerdict and returns the run", async () => {
    const requestFinalVerdict = vi.fn(async () => ({ ...run, status: "waiting_reviewer" }));
    const app = makeApp({ engine: { requestFinalVerdict } });
    await app.register(workflowRunRoutes);
    const res = await app.inject({
      method: "POST", url: "/api/workflow-runs/r1/gate",
      payload: { action: "finalize" },
    });
    expect(res.statusCode).toBe(200);
    expect(requestFinalVerdict).toHaveBeenCalledWith("r1");
    expect(res.json().run.status).toBe("waiting_reviewer");
  });

  it("cancel maps bad-state (run mid-send) to 409 with the error message", async () => {
    const app = makeApp({
      engine: { cancelRun: vi.fn(async () => { throw new WorkflowError("bad-state", "反馈正在发送，无法取消"); }) },
    });
    await app.register(workflowRunRoutes);
    const res = await app.inject({ method: "POST", url: "/api/workflow-runs/r1/cancel" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("反馈正在发送，无法取消");
  });

  it("path POST derives project and branch from the source session", async () => {
    const startMock = vi.fn(async () => run);
    const app = makeApp({ engine: { startAdhocReview: startMock } });
    await app.register(workflowRunRoutes);
    const res = await app.inject({
      method: "POST", url: "/api/path/workflow-runs",
      payload: { sourceSessionId: "s-src", reviewFocus: "tests", sourceTurnEndIndex: 4 },
    });
    expect(res.statusCode).toBe(201);
    expect(startMock.mock.calls[0][0]).toMatchObject({
      project: { id: "p1", path: "/tmp/p" },
      branch: "dev",
      sourceSessionId: "s-src",
      reviewFocus: "tests",
      sourceTurnEndIndex: 4,
    });
  });

  it("path POST forwards preallocated workflow and fresh reviewer identities", async () => {
    const startMock = vi.fn(async () => ({ ...run, id: "stable-run", reviewer_session_id: "stable-reviewer" }));
    const app = makeApp({ engine: { startAdhocReview: startMock } });
    await app.register(workflowRunRoutes);
    const res = await app.inject({
      method: "POST", url: "/api/path/workflow-runs",
      payload: {
        sourceSessionId: "s-src",
        runId: "stable-run",
        newReviewerSessionId: "stable-reviewer",
        reviewerAgentType: "codex",
      },
    });

    expect(res.statusCode).toBe(201);
    expect(startMock).toHaveBeenCalledWith(expect.objectContaining({
      runId: "stable-run",
      newReviewerSessionId: "stable-reviewer",
      reviewerAgentType: "codex",
    }));
  });

  it("path routes support reviewer candidate lookup and reuse", async () => {
    const getReviewerCandidate = vi.fn(async () => ({
      available: true, sessionId: "s-rev", title: null, agentType: "codex", reason: null,
    }));
    const startAdhocReview = vi.fn(async () => run);
    const app = makeApp({ engine: { getReviewerCandidate, startAdhocReview } });
    await app.register(workflowRunRoutes);

    const candidate = await app.inject({
      method: "GET",
      url: "/api/path/workflow-runs/reviewer-candidate?sourceSessionId=s-src",
    });
    expect(candidate.statusCode).toBe(200);
    expect(candidate.json().candidate.sessionId).toBe("s-rev");

    const created = await app.inject({
      method: "POST", url: "/api/path/workflow-runs",
      payload: { sourceSessionId: "s-src", reviewerSessionId: "s-rev" },
    });
    expect(created.statusCode).toBe(201);
    expect(startAdhocReview).toHaveBeenCalledWith(
      expect.objectContaining({ reviewerSessionId: "s-rev" }),
    );
  });

  it("path POST 404s an unknown source session and maps engine errors", async () => {
    const app = makeApp({
      engine: { startAdhocReview: vi.fn(async () => { throw new WorkflowError("session-busy", "busy"); }) },
    });
    await app.register(workflowRunRoutes);
    const missing = await app.inject({ method: "POST", url: "/api/path/workflow-runs", payload: { sourceSessionId: "nope" } });
    expect(missing.statusCode).toBe(404);
    const busy = await app.inject({ method: "POST", url: "/api/path/workflow-runs", payload: { sourceSessionId: "s-src" } });
    expect(busy.statusCode).toBe(409);
  });

  it("path GET reports each run's open step, and the runs whose feedback is being applied", async () => {
    const done = { ...run, id: "r2", status: "completed" };
    // r3's fix ended between the two reads: its step is no longer open.
    const justEnded = { ...run, id: "r3", status: "completed" };
    const app = makeApp({ runs: { getAddressingFeedback: async () => [done, justEnded] } });
    (app as unknown as { storage: { workflowRunSteps: unknown } }).storage.workflowRunSteps = {
      getOpenByRuns: async () => [
        { run_id: "r1", kind: "reviewer_prompt", role: "reviewer", session_id: "s-rev" },
        { run_id: "r2", kind: "feedback", role: "source", session_id: "s-src" },
      ],
    };
    await app.register(workflowRunRoutes);
    const res = await app.inject({ method: "GET", url: "/api/path/workflow-runs?path=%2Ftmp%2Fp&branch=dev" });
    expect(res.json().runs[0].current_step).toEqual({ kind: "reviewer_prompt", role: "reviewer", session_id: "s-rev" });
    expect(res.json().addressingFeedback).toEqual([
      { ...done, current_step: { kind: "feedback", role: "source", session_id: "s-src" } },
    ]);
  });

  it("path GET lists active runs for a path-resolved project", async () => {
    const app = makeApp();
    await app.register(workflowRunRoutes);
    const ok = await app.inject({ method: "GET", url: "/api/path/workflow-runs?path=%2Ftmp%2Fp&branch=dev" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().runs).toHaveLength(1);
    const unknown = await app.inject({ method: "GET", url: "/api/path/workflow-runs?path=%2Fnope" });
    expect(unknown.json().runs).toEqual([]);
    const noPath = await app.inject({ method: "GET", url: "/api/path/workflow-runs" });
    expect(noPath.statusCode).toBe(400);
  });
});
