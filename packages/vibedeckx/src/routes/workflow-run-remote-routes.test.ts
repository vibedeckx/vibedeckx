import { describe, it, expect, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import type { RemoteSessionActivityUpdateResult } from "../storage/types.js";

const { proxyMock, ensureStreamMock, reviewerCreateMock } = vi.hoisted(() => ({
  proxyMock: vi.fn(),
  ensureStreamMock: vi.fn(),
  reviewerCreateMock: vi.fn(async (_deps: unknown, params: Record<string, unknown>) => {
    const result = await proxyMock(
      params.agentMode,
      "POST",
      "/api/path/workflow-runs",
      {
        sourceSessionId: params.sourceRemoteSessionId,
        reviewFocus: params.reviewFocus,
        sourceTurnEndIndex: params.sourceTurnEndIndex,
        reviewSpan: params.reviewSpan,
        reviewerAgentType: params.reviewerAgentType,
        intentBrief: params.intentBrief,
        runId: "run1",
        newReviewerSessionId: "rev1",
      },
    );
    if (!result.ok) return result;
    const remoteRun = (result.data as { run: Record<string, unknown> }).run;
    return {
      ok: true,
      localReviewerSessionId: "remote-srv1-p1-rev1",
      remoteReviewerSessionId: "rev1",
      remoteRun,
    };
  }),
}));
vi.mock("../utils/remote-proxy.js", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, proxyToRemoteAuto: proxyMock };
});
vi.mock("../remote-agent-sessions.js", async (importOriginal) => ({
  ...(await importOriginal()) as Record<string, unknown>,
  ensureRemoteAgentStream: ensureStreamMock,
  createRemoteWorkflowReviewer: reviewerCreateMock,
}));
vi.mock("../utils/review-brief.js", () => ({
  generateIntentBrief: vi.fn(async () => "distilled brief"),
}));

import workflowRunRoutes from "./workflow-run-routes.js";

const SRC = "remote-srv1-p1-src1";
// Production-shaped ids, for the tests that exercise resolveRemoteRun's parse
// fallback — it only splits `remote-{serverId}-{projectId}-{runId}` when both
// leading segments are UUIDs, which is the only unambiguous read of the id.
const UUID_SERVER = "5a967959-f5b4-4f9f-bab7-22f1997e69ef";
const UUID_PROJECT = "82192b68-707f-4882-bafe-b24c1bb97f0f";
const UUID_RUN = "cc7037f0-12a0-4d15-b99a-dfbd54ac596a";
const UUID_RUN_ID = `remote-${UUID_SERVER}-${UUID_PROJECT}-${UUID_RUN}`;
const bareRun = {
  id: "run1", project_id: "wp1", branch: "dev",
  source_session_id: "src1", source_turn_end_index: 4,
  reviewer_session_id: "rev1", review_focus: null, review_target: null,
  feedback_snapshot: null, status: "waiting_reviewer", error: null,
  created_at: "", updated_at: "",
};

let app: FastifyInstance;
afterEach(async () => { if (app) await app.close(); vi.clearAllMocks(); });

function makeApp(opts: { workerCapabilities?: string[]; projectId?: string; serverId?: string } = {}) {
  // Default: a worker that predates the two-phase review routes, so existing
  // tests exercise the single-shot fallback unchanged.
  const workerCapabilities = opts.workerCapabilities ?? null;
  // Short ids keep the other tests readable; the run-id parse fallback only
  // fires on the real UUID shape, so those tests override these.
  const PROJECT = opts.projectId ?? "p1";
  const SERVER = opts.serverId ?? "srv1";
  const remoteSessionMap = new Map<string, unknown>();
  remoteSessionMap.set(SRC, {
    remoteServerId: "srv1",
    remoteSessionId: "src1", branch: "dev",
  });
  const upsert = vi.fn(async () => undefined);
  const markTitleResolvedDb = vi.fn(async () => undefined);
  const updateRemoteSessionActivity = vi.fn(async (): Promise<RemoteSessionActivityUpdateResult> => true);
  const confirmIntent = vi.fn(async () => {});
  const markTitleResolvedMem = vi.fn(() => true);
  const emitBranchActivityIfChanged = vi.fn();
  const emit = vi.fn();
  // Notification sync seam: prepareForNewTurn gates a reused reviewer's new
  // turn, and the reviewer registration asks for an immediate sweep.
  const prepareForNewTurn = vi.fn(async () => true);
  const extendWatch = vi.fn(async () => undefined);
  const syncServer = vi.fn(async () => undefined);
  const enqueue = vi.fn((work: () => Promise<void>) => { void work(); });
  const extendNotificationWatch = vi.fn(async () => undefined);
  // maxParamLength mirrors createServer's: a real `remote-…` id is ~117 chars
  // and find-my-way's default of 100 would 404 it before any handler runs.
  app = Fastify({ maxParamLength: 500 });
  app.decorate("authEnabled", false);
  app.decorate("storage", {
    projects: { getById: async (id: string) => (id === PROJECT ? { id: PROJECT, name: "p", path: null, agent_mode: SERVER } : undefined) },
    projectRemotes: {
      getByProjectAndServer: async (pid: string, sid: string) =>
        pid === PROJECT && sid === SERVER
          ? { remote_path: "/w/repo", remote_server_id: SERVER }
          : undefined,
    },
    remoteSessionMappings: {
      upsert,
      getByLocal: async () => undefined,
      upsertBound: async (opts: { localSessionId: string; projectId: string; remoteServerId: string; remoteSessionId: string; branch: string | null; notificationSyncStart?: string }) =>
        upsert(opts.localSessionId, opts.projectId, opts.remoteServerId, opts.remoteSessionId, opts.branch, opts.notificationSyncStart),
      markTitleResolved: markTitleResolvedDb,
      extendNotificationWatch,
    },
    workspaceRegistry: {
      getByProjectBranch: async (_projectId: string, branch: string, targetId: string) => ({
        workspace: { id: `w-${branch}`, project_id: "p1", branch, status: "ready", error: null },
        checkout: { id: `c-${targetId}-${branch}`, workspace_id: `w-${branch}`, target_id: targetId,
          worktree_path: branch ? `/w/repo-worktrees/${branch}` : "/w/repo", path_source: "reported",
          expected_branch: branch, status: "ready", error: null, deleted_at: null },
      }),
    },
    searchCache: { updateRemoteSessionActivity },
    remoteReviewerCreationIntents: { confirm: confirmIntent },
    remoteServers: {
      getById: async (id: string) =>
        id === SERVER ? { id: SERVER, worker_capabilities: workerCapabilities } : undefined,
    },
    workflowRuns: { getActive: async () => [], getById: async () => undefined },
    agentSessions: { getById: async () => undefined },
  } as never);
  app.decorate("workflowEngine", {} as never);
  app.decorate("remoteSessionMap", remoteSessionMap as never);
  app.decorate("remotePatchCache", {} as never);
  app.decorate("reverseConnectManager", null);
  app.decorate("eventBus", { emit } as never);
  app.decorate("agentSessionManager", {
    markTitleResolved: markTitleResolvedMem,
    emitBranchActivityIfChanged,
  } as never);
  app.decorate("remoteNotificationSync", {
    prepareForNewTurn, extendWatch, syncServer, enqueue,
  } as never);
  return {
    remoteSessionMap, upsert, updateRemoteSessionActivity, emit, markTitleResolvedDb, markTitleResolvedMem, confirmIntent,
    emitBranchActivityIfChanged,
    prepareForNewTurn, extendWatch, syncServer, enqueue, extendNotificationWatch,
  };
}

describe("workflow-run remote proxying (front server)", () => {
  it("fails closed before proxying when the source mapping points at a tombstoned checkout", async () => {
    makeApp();
    const storage = app.storage as any;
    storage.remoteSessionMappings.getByLocal = vi.fn(async () => ({
      local_session_id: SRC,
      project_id: "p1",
      remote_server_id: "srv1",
      remote_session_id: "src1",
      branch: "dev",
      workspace_checkout_id: "checkout-old",
    }));
    storage.workspaceRegistry.getCheckoutById = vi.fn(async () => ({
      workspace: { id: "workspace-dev", project_id: "p1", branch: "dev", status: "archived", error: null },
      checkout: {
        id: "checkout-old", workspace_id: "workspace-dev", target_id: "srv1",
        worktree_path: "/w/old-dev", path_source: "reported", expected_branch: "dev",
        status: "ready", error: null, deleted_at: "2026-08-01 00:00:00",
      },
    }));
    await app.register(workflowRunRoutes);

    const res = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: SRC },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/checkout/i);
    expect(proxyMock).not.toHaveBeenCalled();
  });

  it("GET reviewer candidate proxies to the worker and hydrates the mapped reviewer handle", async () => {
    const { remoteSessionMap, upsert } = makeApp();
    await app.register(workflowRunRoutes);
    proxyMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { candidate: {
        available: true, sessionId: "rev1", title: "Review - Task", agentType: "codex", reason: null,
      } },
    });

    const res = await app.inject({
      method: "GET",
      url: `/api/workflow-runs/reviewer-candidate?projectId=p1&sourceSessionId=${SRC}`,
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().candidate.sessionId).toBe("remote-srv1-p1-rev1");
    expect(proxyMock.mock.calls[0][2]).toBe(
      "/api/path/workflow-runs/reviewer-candidate?sourceSessionId=src1",
    );
    expect(remoteSessionMap.get("remote-srv1-p1-rev1")).toMatchObject({
      remoteSessionId: "rev1", branch: "dev",
    });
    // Candidate lookup DISCOVERS a reviewer from a past run: from_now, so its
    // old reviews aren't replayed as new unread notifications.
    expect(upsert).toHaveBeenCalledWith("remote-srv1-p1-rev1", "p1", "srv1", "rev1", "dev", "from_now");
    expect(ensureStreamMock).not.toHaveBeenCalled();
  });

  it("POST reuse forwards the bare reviewer id and rejects an unmapped reviewer", async () => {
    const { remoteSessionMap } = makeApp();
    remoteSessionMap.set("remote-srv1-p1-rev1", {
      remoteServerId: "srv1",
      remoteSessionId: "rev1", branch: "dev",
    });
    await app.register(workflowRunRoutes);
    proxyMock.mockResolvedValueOnce({ ok: true, status: 201, data: { run: bareRun } });

    const ok = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: SRC, reviewerSessionId: "remote-srv1-p1-rev1" },
    });
    expect(ok.statusCode).toBe(201);
    expect(proxyMock.mock.calls[0][3]).toMatchObject({
      sourceSessionId: "src1", reviewerSessionId: "rev1",
    });

    const missing = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: SRC, reviewerSessionId: "remote-srv1-p1-missing" },
    });
    expect(missing.statusCode).toBe(404);
  });

  it("POST reuse baselines the reused reviewer's notification cursor before dispatching", async () => {
    const { remoteSessionMap, prepareForNewTurn } = makeApp();
    remoteSessionMap.set("remote-srv1-p1-rev1", {
      remoteServerId: "srv1",
      remoteSessionId: "rev1", branch: "dev",
    });
    await app.register(workflowRunRoutes);
    proxyMock.mockResolvedValueOnce({ ok: true, status: 201, data: { run: bareRun } });

    const res = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: SRC, reviewerSessionId: "remote-srv1-p1-rev1" },
    });
    expect(res.statusCode).toBe(201);
    expect(prepareForNewTurn).toHaveBeenCalledWith("remote-srv1-p1-rev1");
    // Baseline first, dispatch second — the other order would let the review we
    // are starting be mistaken for this reviewer's history and be suppressed.
    expect(prepareForNewTurn.mock.invocationCallOrder[0])
      .toBeLessThan(proxyMock.mock.invocationCallOrder[0]);
  });

  it("POST reuse does not start the review when the notification baseline fails", async () => {
    const { remoteSessionMap, prepareForNewTurn } = makeApp();
    remoteSessionMap.set("remote-srv1-p1-rev1", {
      remoteServerId: "srv1",
      remoteSessionId: "rev1", branch: "dev",
    });
    await app.register(workflowRunRoutes);
    prepareForNewTurn.mockResolvedValueOnce(false);

    const res = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: SRC, reviewerSessionId: "remote-srv1-p1-rev1" },
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().errorCode).toBe("notification_baseline_failed");
    expect(proxyMock).not.toHaveBeenCalled();
  });

  it("a fresh review needs no reviewer baseline (the reviewer does not exist yet)", async () => {
    const { prepareForNewTurn } = makeApp();
    await app.register(workflowRunRoutes);
    proxyMock.mockResolvedValueOnce({ ok: true, status: 201, data: { run: { ...bareRun, reviewer_session_id: null } } });

    // intentBrief supplied so no distillation call competes for the single
    // queued proxy response — this test is about the baseline gate.
    const res = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: SRC, intentBrief: "client brief" },
    });
    expect(res.statusCode).toBe(201);
    expect(prepareForNewTurn).not.toHaveBeenCalled();
  });

  it("POST forwards a client pre-generated intentBrief without pulling history", async () => {
    makeApp();
    await app.register(workflowRunRoutes);
    proxyMock.mockResolvedValueOnce({ ok: true, status: 201, data: { run: bareRun } });

    const res = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: SRC, intentBrief: "client brief" },
    });
    expect(res.statusCode).toBe(201);
    expect(proxyMock).toHaveBeenCalledTimes(1); // no history pull, straight to the worker
    const [, method, apiPath, body] = proxyMock.mock.calls[0];
    expect([method, apiPath]).toEqual(["POST", "/api/path/workflow-runs"]);
    expect(body).toMatchObject({ sourceSessionId: "src1", intentBrief: "client brief" });
  });

  // Same contract as the local branch: "" says the client already ran tier-1
  // and got nothing. Re-distilling would pull the whole remote history back
  // over the tunnel and repeat two model calls that just failed.
  it("POST treats an empty client intentBrief as an attempt, without pulling history", async () => {
    makeApp();
    await app.register(workflowRunRoutes);
    proxyMock.mockResolvedValueOnce({ ok: true, status: 201, data: { run: bareRun } });

    const res = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: SRC, intentBrief: "" },
    });
    expect(res.statusCode).toBe(201);
    expect(proxyMock).toHaveBeenCalledTimes(1); // no history pull
    const [, method, apiPath, body] = proxyMock.mock.calls[0];
    expect([method, apiPath]).toEqual(["POST", "/api/path/workflow-runs"]);
    expect((body as { intentBrief?: string }).intentBrief).toBeUndefined();
  });

  it("POST goes two-phase when the worker reports both capabilities: prepare before the 201, distill + activate after it", async () => {
    makeApp({ workerCapabilities: [
      "http:POST /api/path/workflow-runs/prepare",
      "http:POST /api/path/workflow-runs/:param/activate",
    ] });
    await app.register(workflowRunRoutes);
    proxyMock.mockImplementation(async (_srv: string, _method: string, apiPath: string) => {
      if (apiPath.endsWith("/brief-source")) return { ok: true, status: 200, data: { messages: [] } };
      if (apiPath.endsWith("/activate")) return { ok: true, status: 200, data: { run: bareRun } };
      return { ok: true, status: 201, data: { run: { ...bareRun, status: "preparing" } } };
    });

    const res = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: SRC },
    });
    // The 201 carries the preparing run; the creation call went out flagged as
    // phase 1 (no brief travels with it) and nothing distilled before the
    // response — no brief-source pull yet at this point is what makes the
    // submit fast.
    expect(res.statusCode).toBe(201);
    expect(res.json().run.status).toBe("preparing");
    expect(reviewerCreateMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ phase: "prepare" }),
    );
    expect(reviewerCreateMock.mock.calls[0][1]).not.toHaveProperty("intentBrief", "distilled brief");

    // Phase 2, after the response: distill from the projected history, then
    // hand the brief to the worker's activate route.
    await vi.waitFor(() => {
      const activate = proxyMock.mock.calls.find((c) => String(c[2]).endsWith("/activate"));
      expect(activate).toBeTruthy();
      expect(activate![2]).toBe("/api/path/workflow-runs/run1/activate");
      expect(activate![3]).toMatchObject({ intentBrief: "distilled brief", reviewContextMode: "briefed" });
    });
  });

  it("two-phase: the reviewer is published (mapping, activity, stream, sidebar) only after the worker activates it", async () => {
    const { remoteSessionMap, upsert, updateRemoteSessionActivity, emit, confirmIntent } = makeApp({ workerCapabilities: [
      "http:POST /api/path/workflow-runs/prepare",
      "http:POST /api/path/workflow-runs/:param/activate",
    ] });
    await app.register(workflowRunRoutes);
    let releaseActivate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseActivate = resolve; });
    proxyMock.mockImplementation(async (_srv: string, _method: string, apiPath: string) => {
      if (apiPath.endsWith("/brief-source")) return { ok: true, status: 200, data: { messages: [] } };
      if (apiPath.endsWith("/activate")) {
        await gate;
        return { ok: true, status: 200, data: { run: { ...bareRun, status: "waiting_reviewer" } } };
      }
      return { ok: true, status: 201, data: { run: { ...bareRun, status: "preparing" } } };
    });

    const res = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: SRC },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().run.status).toBe("preparing");
    await vi.waitFor(() => expect(proxyMock.mock.calls.some((c) => String(c[2]).endsWith("/activate"))).toBe(true));
    // Pending reviewer: no runtime on the worker, nothing on the front either —
    // no handle, no mapping row, no activity projection, no stream, no
    // sidebar/alive announcement.
    expect(remoteSessionMap.has("remote-srv1-p1-rev1")).toBe(false);
    expect(upsert).not.toHaveBeenCalled();
    expect(updateRemoteSessionActivity).not.toHaveBeenCalled();
    expect(ensureStreamMock).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: "session:process" }));
    expect(confirmIntent).not.toHaveBeenCalled();

    releaseActivate();
    await vi.waitFor(() => expect(ensureStreamMock).toHaveBeenCalledWith("remote-srv1-p1-rev1", expect.anything()));
    expect(remoteSessionMap.get("remote-srv1-p1-rev1")).toMatchObject({ remoteSessionId: "rev1", remoteServerId: "srv1" });
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(updateRemoteSessionActivity).toHaveBeenCalledWith(expect.objectContaining({
      localSessionId: "remote-srv1-p1-rev1", status: "running",
    }));
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      type: "session:process", sessionId: "remote-srv1-p1-rev1", alive: true,
    }));
    // Two-phase still never auto-surfaces the reviewer into the open window.
    expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: "session:status", sessionId: "remote-srv1-p1-rev1" }));
    // The creation intent closes only after the whole publish landed.
    expect(confirmIntent).toHaveBeenCalledWith("remote-srv1-p1-rev1");
    expect(confirmIntent.mock.invocationCallOrder[0]).toBeGreaterThan(upsert.mock.invocationCallOrder[0]);
  });

  it("POST /intent-brief pulls remote history over the session proxy and returns the brief", async () => {
    makeApp();
    await app.register(workflowRunRoutes);
    proxyMock.mockResolvedValueOnce({ ok: true, status: 200, data: { messages: [] } });

    const res = await app.inject({
      method: "POST", url: "/api/workflow-runs/intent-brief",
      payload: { projectId: "p1", sourceSessionId: SRC },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().brief).toBe("distilled brief");
    expect(proxyMock.mock.calls[0][1]).toBe("GET");
    // Projected history, not the raw session — the tool traffic in a real
    // session dwarfs the text distillation reads.
    expect(proxyMock.mock.calls[0][2]).toBe("/api/agent-sessions/src1/brief-source");
  });

  it("POST proxies to the worker path mirror, maps ids, registers the reviewer stream", async () => {
    const {
      remoteSessionMap, upsert, updateRemoteSessionActivity, emit, markTitleResolvedDb, markTitleResolvedMem,
      emitBranchActivityIfChanged, extendWatch, syncServer,
    } = makeApp();
    await app.register(workflowRunRoutes);
    // Fresh review → the front first pulls the source history (intent brief
    // input) over the session proxy, then POSTs to the worker mirror.
    proxyMock.mockResolvedValueOnce({ ok: true, status: 200, data: { session: { id: "src1" }, messages: [] } });
    proxyMock.mockResolvedValueOnce({ ok: true, status: 201, data: { run: bareRun } });

    const res = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: SRC, reviewFocus: "tests", sourceTurnEndIndex: 4, reviewerAgentType: "codex" },
    });
    expect(res.statusCode).toBe(201);
    expect(proxyMock.mock.calls[0][2]).toBe("/api/agent-sessions/src1/brief-source");
    const [serverId, method, apiPath, body] = proxyMock.mock.calls[1];
    expect([serverId, method, apiPath]).toEqual(["srv1", "POST", "/api/path/workflow-runs"]);
    expect(body).toMatchObject({ sourceSessionId: "src1", reviewFocus: "tests", sourceTurnEndIndex: 4, reviewerAgentType: "codex" });

    const run = res.json().run;
    expect(run.id).toBe("remote-srv1-p1-run1");
    expect(run.project_id).toBe("p1");
    expect(run.source_session_id).toBe(SRC);
    expect(run.reviewer_session_id).toBe("remote-srv1-p1-rev1");

    expect(remoteSessionMap.get("remote-srv1-p1-rev1")).toMatchObject({ remoteSessionId: "rev1", remoteServerId: "srv1" });
    // A reviewer this run just created: from_start, because the review can
    // finish before this mapping row lands.
    expect(upsert).toHaveBeenCalledWith("remote-srv1-p1-rev1", "p1", "srv1", "rev1", "dev", "from_start");
    expect(updateRemoteSessionActivity).toHaveBeenCalledWith(expect.objectContaining({
      localSessionId: "remote-srv1-p1-rev1",
      projectId: "p1",
      targetId: "srv1",
      remoteSessionId: "rev1",
      status: "running",
      lastUserMessageAt: expect.any(Number),
    }));
    expect(upsert.mock.invocationCallOrder[0]).toBeLessThan(updateRemoteSessionActivity.mock.invocationCallOrder[0]);
    expect(updateRemoteSessionActivity.mock.invocationCallOrder[0]).toBeLessThan(ensureStreamMock.mock.invocationCallOrder[0]);
    expect(updateRemoteSessionActivity.mock.invocationCallOrder[0]).toBeLessThan(emitBranchActivityIfChanged.mock.invocationCallOrder[0]);
    expect(updateRemoteSessionActivity.mock.invocationCallOrder[0]).toBeLessThan(emit.mock.invocationCallOrder[0]);
    // ...and it is swept immediately rather than waiting for the periodic tick.
    expect(extendWatch).toHaveBeenCalledWith("remote-srv1-p1-rev1");
    expect(syncServer).toHaveBeenCalledWith("srv1", { includeExpired: true });
    expect(ensureStreamMock).toHaveBeenCalledWith("remote-srv1-p1-rev1", expect.anything());
    // The reviewer's `working` dot is still seeded (its worker-side `working`
    // never bridges to the front), but purely for DISPLAY: the reviewer's
    // attention milestone is now a durable review_ready outbox row, so no
    // notification behavior depends on this emit — and nothing marks the
    // reviewer for status-patch reconciliation any more.
    expect(emitBranchActivityIfChanged).toHaveBeenCalledWith("p1", "dev", expect.objectContaining({
      activity: "working", sessionId: "remote-srv1-p1-rev1",
    }));
    // The harness's agentSessionManager stub no longer provides a reconcile
    // marker at all — if the route still called one, this test would have thrown.
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "workflow:run-updated", projectId: "p1" }));
    // Sidebar/window surfacing for the worker-spawned reviewer: the worker's
    // own announcements fire before the front subscribes, so the route must
    // emit them itself.
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      type: "session:process", projectId: "p1", branch: "dev", sessionId: "remote-srv1-p1-rev1", alive: true,
    }));
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      type: "session:status", projectId: "p1", branch: "dev", sessionId: "remote-srv1-p1-rev1", status: "running",
    }));
    // The worker set the final "Review - …" title; the front claims its
    // one-shot slots so a takeover /message can't regenerate over it.
    expect(markTitleResolvedMem).toHaveBeenCalledWith("remote-srv1-p1-rev1");
    expect(markTitleResolvedDb).toHaveBeenCalledWith("remote-srv1-p1-rev1");
  });

  it("creates the reviewer activity projection even when its resident stream is not connected", async () => {
    const { updateRemoteSessionActivity, emit } = makeApp();
    ensureStreamMock.mockImplementationOnce(() => undefined);
    await app.register(workflowRunRoutes);
    proxyMock.mockResolvedValueOnce({ ok: true, status: 201, data: { run: bareRun } });

    const res = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: SRC, intentBrief: "client brief" },
    });

    expect(res.statusCode).toBe(201);
    expect(updateRemoteSessionActivity).toHaveBeenCalledTimes(1);
    expect(ensureStreamMock).toHaveBeenCalledTimes(1);
    expect(updateRemoteSessionActivity.mock.invocationCallOrder[0])
      .toBeLessThan(ensureStreamMock.mock.invocationCallOrder[0]);
    expect(updateRemoteSessionActivity.mock.invocationCallOrder[0])
      .toBeLessThan(emit.mock.invocationCallOrder[0]);
  });

  it("timestamps reviewer running before the outbound request so a completion before ACK wins", async () => {
    const { updateRemoteSessionActivity } = makeApp();
    let clock = 1_000;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    await app.register(workflowRunRoutes);
    proxyMock.mockImplementationOnce(async () => {
      clock = 2_000;
      return { ok: true, status: 201, data: { run: bareRun } };
    });

    const res = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: SRC, intentBrief: "client brief" },
    });

    expect(res.statusCode).toBe(201);
    expect(updateRemoteSessionActivity).toHaveBeenCalledWith(expect.objectContaining({
      status: "running", activityAt: 1_000, lastUserMessageAt: 1_000,
    }));
    now.mockRestore();
  });

  it("keeps a completion that arrives before ACK and suppresses stale running events", async () => {
    const { updateRemoteSessionActivity, emit, emitBranchActivityIfChanged } = makeApp();
    updateRemoteSessionActivity.mockResolvedValueOnce("stale");
    await app.register(workflowRunRoutes);
    proxyMock.mockResolvedValueOnce({ ok: true, status: 201, data: { run: bareRun } });

    const res = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: SRC, intentBrief: "client brief" },
    });

    expect(res.statusCode).toBe(201);
    expect(ensureStreamMock).toHaveBeenCalledTimes(1);
    expect(emitBranchActivityIfChanged).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      type: "workflow:run-updated", projectId: "p1",
    }));
    expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: "session:process" }));
    expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: "session:status" }));
  });

  it("does not attach or emit reviewer activity when the mapped projection is no longer authorized", async () => {
    const { updateRemoteSessionActivity, emit, emitBranchActivityIfChanged } = makeApp();
    updateRemoteSessionActivity.mockResolvedValueOnce(false);
    await app.register(workflowRunRoutes);
    proxyMock.mockResolvedValueOnce({ ok: true, status: 201, data: { run: bareRun } });

    const res = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: SRC, intentBrief: "client brief" },
    });

    expect(res.statusCode).toBe(409);
    expect(ensureStreamMock).not.toHaveBeenCalled();
    expect(emitBranchActivityIfChanged).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it("POST forwards the worker's semantic 4xx body and 404s an unmapped source", async () => {
    makeApp();
    await app.register(workflowRunRoutes);
    proxyMock.mockResolvedValueOnce({ ok: true, status: 200, data: { session: { id: "src1" }, messages: [] } }); // history pull
    proxyMock.mockResolvedValueOnce({ ok: false, status: 409, data: { error: "该 session 已在一个进行中的 review 里" } });
    const busy = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: SRC },
    });
    expect(busy.statusCode).toBe(409);
    expect(busy.json().error).toMatch(/review/);

    const unmapped = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: "remote-srv1-p1-ghost" },
    });
    expect(unmapped.statusCode).toBe(404);
  });

  it("GET list proxies via remote_path and gate reaches the worker through remoteRunMap", async () => {
    makeApp();
    await app.register(workflowRunRoutes);
    proxyMock.mockResolvedValueOnce({ ok: true, status: 200, data: { runs: [bareRun] } });
    const list = await app.inject({ method: "GET", url: "/api/workflow-runs?projectId=p1&branch=dev" });
    expect(list.statusCode).toBe(200);
    expect(list.json().runs[0].id).toBe("remote-srv1-p1-run1");
    // This worker predates reviewedSessionIds. The absence must survive as an
    // absence — an empty array would read as "nothing was ever reviewed" and
    // permanently hide the Continue last reviewer choice.
    expect("reviewedSessionIds" in list.json()).toBe(false);
    const listPath = proxyMock.mock.calls[0][2] as string;
    expect(listPath).toContain("/api/path/workflow-runs?");
    expect(listPath).toContain("branch=dev");

    proxyMock.mockResolvedValueOnce({ ok: true, status: 200, data: { run: { ...bareRun, status: "completed" } } });
    const gate = await app.inject({
      method: "POST", url: "/api/workflow-runs/remote-srv1-p1-run1/gate",
      payload: { action: "approve", editedPayload: "edited" },
    });
    expect(gate.statusCode).toBe(200);
    expect(gate.json().run.status).toBe("completed");
    expect(proxyMock.mock.calls[1][2]).toBe("/api/workflow-runs/run1/gate");
    expect(proxyMock.mock.calls[1][3]).toMatchObject({ action: "approve", editedPayload: "edited" });
  });

  it("GET list maps the runs being fixed and their current step into this server's namespace", async () => {
    makeApp();
    await app.register(workflowRunRoutes);
    proxyMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        runs: [],
        addressingFeedback: [{ ...bareRun, status: "completed", current_step: { kind: "feedback", role: "source", session_id: "src1" } }],
      },
    });
    const list = await app.inject({ method: "GET", url: "/api/workflow-runs?projectId=p1&branch=dev" });
    const [fixing] = list.json().addressingFeedback;
    expect(fixing.id).toBe("remote-srv1-p1-run1");
    expect(fixing.current_step).toEqual({ kind: "feedback", role: "source", session_id: "remote-srv1-p1-src1" });
  });

  it("End on a card whose run is being fixed reaches the worker without a tracked handle", async () => {
    makeApp({ projectId: UUID_PROJECT, serverId: UUID_SERVER });
    await app.register(workflowRunRoutes);
    proxyMock.mockResolvedValueOnce({
      ok: true, status: 200,
      data: { runs: [], addressingFeedback: [{ ...bareRun, id: UUID_RUN, status: "completed" }] },
    });
    await app.inject({ method: "GET", url: `/api/workflow-runs?projectId=${UUID_PROJECT}&branch=dev` });
    proxyMock.mockResolvedValueOnce({ ok: true, status: 200, data: { run: { ...bareRun, id: UUID_RUN, status: "completed" } } });
    const end = await app.inject({ method: "POST", url: `/api/workflow-runs/${UUID_RUN_ID}/gate`, payload: { action: "cancel" } });
    expect(end.statusCode, end.body).toBe(200);
    expect(proxyMock.mock.calls[1][2]).toBe(`/api/workflow-runs/${UUID_RUN}/gate`);
  });

  it("GET list rewrites the worker's reviewed session ids into this server's namespace", async () => {
    makeApp();
    await app.register(workflowRunRoutes);
    proxyMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { runs: [], reviewedSessionIds: ["src1", "src2"] },
    });
    const list = await app.inject({ method: "GET", url: "/api/workflow-runs?projectId=p1&branch=dev" });

    expect(list.statusCode).toBe(200);
    // Same pure-string prefix mapRemoteRun uses for run ids — the dialog
    // compares these against the prefixed session id it already holds.
    expect(list.json().reviewedSessionIds).toEqual([
      "remote-srv1-p1-src1",
      "remote-srv1-p1-src2",
    ]);
  });

  it("gate forwards a finalize action to the worker verbatim", async () => {
    makeApp();
    await app.register(workflowRunRoutes);
    proxyMock.mockResolvedValueOnce({ ok: true, status: 200, data: { runs: [bareRun] } });
    const list = await app.inject({ method: "GET", url: "/api/workflow-runs?projectId=p1&branch=dev" });
    expect(list.statusCode).toBe(200);

    proxyMock.mockResolvedValueOnce({ ok: true, status: 200, data: { run: { ...bareRun, status: "completed" } } });
    const gate = await app.inject({
      method: "POST", url: "/api/workflow-runs/remote-srv1-p1-run1/gate",
      payload: { action: "finalize" },
    });
    expect(gate.statusCode).toBe(200);
    expect(gate.json().run.status).toBe("completed");
    expect(proxyMock.mock.calls[1][2]).toBe("/api/workflow-runs/run1/gate");
    expect(proxyMock.mock.calls[1][3]).toMatchObject({ action: "finalize" });
  });

  it("forwards the review loop cap to the worker on both start paths", async () => {
    const { remoteSessionMap } = makeApp();
    remoteSessionMap.set("remote-srv1-p1-rev1", { remoteServerId: "srv1", remoteSessionId: "rev1", branch: "dev" });
    await app.register(workflowRunRoutes);

    // Reuse: straight to the worker's path mirror.
    proxyMock.mockResolvedValueOnce({ ok: true, status: 201, data: { run: bareRun } });
    const reuse = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: SRC, reviewerSessionId: "remote-srv1-p1-rev1", loop: { maxRounds: 2 } },
    });
    expect(reuse.statusCode).toBe(201);
    expect(proxyMock.mock.calls[0][3]).toMatchObject({ reviewerSessionId: "rev1", loop: { maxRounds: 2 } });

    // Fresh: through the durable reviewer-creation saga.
    const fresh = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: SRC, loop: { maxRounds: 5 } },
    });
    expect(fresh.statusCode).toBe(201);
    expect(reviewerCreateMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ loopMaxRounds: 5 }));

    const bad = await app.inject({
      method: "POST", url: "/api/workflow-runs",
      payload: { projectId: "p1", sourceSessionId: SRC, loop: { maxRounds: 0 } },
    });
    expect(bad.statusCode).toBe(400);
  });

  it("gate forwards a rereview (with extend) to the worker verbatim", async () => {
    makeApp();
    await app.register(workflowRunRoutes);
    proxyMock.mockResolvedValueOnce({ ok: true, status: 200, data: { runs: [{ ...bareRun, status: "waiting_rereview" }] } });
    await app.inject({ method: "GET", url: "/api/workflow-runs?projectId=p1&branch=dev" });

    proxyMock.mockResolvedValueOnce({ ok: true, status: 200, data: { run: { ...bareRun, status: "waiting_reviewer" } } });
    const gate = await app.inject({
      method: "POST", url: "/api/workflow-runs/remote-srv1-p1-run1/gate",
      payload: { action: "rereview", extend: true },
    });
    expect(gate.statusCode).toBe(200);
    expect(gate.json().run.status).toBe("waiting_reviewer");
    expect(proxyMock.mock.calls[1][3]).toEqual({ action: "rereview", extend: true });
  });

  // Repeat-until-done loop: the engine runs on the worker and creates EVERY
  // session itself, so the hub's job is to gate, proxy, and publish on sight.
  describe("repeat loop", () => {
    const LOOP_CAP = ["http:POST /api/path/workflow-loops"];
    const loopRun = (over: Record<string, unknown> = {}) => ({
      ...bareRun, id: UUID_RUN, kind: "repeat", reviewer_session_id: null, source_turn_end_index: -1,
      source_session_id: "it1", status: "running_task", loop_id: UUID_RUN, round: 1, max_rounds: 20,
      params: JSON.stringify({ name: "Orders", prompt: "p", anchorSessionId: "it1", maxMinutes: 60, startedAt: Date.now() }),
      ...over,
    });
    const PREFIX = `remote-${UUID_SERVER}-${UUID_PROJECT}-`;

    it("refuses a worker that lacks the loop route — a 409, never a probe", async () => {
      makeApp({ projectId: UUID_PROJECT, serverId: UUID_SERVER });
      await app.register(workflowRunRoutes);
      const res = await app.inject({ method: "POST", url: "/api/workflow-loops", payload: { projectId: UUID_PROJECT, prompt: "do the next one" } });
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe("worker_unsupported");
      expect(proxyMock).not.toHaveBeenCalled();
    });

    it("proxies the start to the worker's path mirror and publishes the anchor with a watch that outlasts the time cap", async () => {
      const { remoteSessionMap, upsert, extendNotificationWatch, emit } = makeApp({
        projectId: UUID_PROJECT, serverId: UUID_SERVER, workerCapabilities: LOOP_CAP,
      });
      await app.register(workflowRunRoutes);
      proxyMock.mockResolvedValueOnce({ ok: true, status: 201, data: { run: loopRun() } });
      const before = Date.now();
      const res = await app.inject({
        method: "POST", url: "/api/workflow-loops",
        payload: {
          projectId: UUID_PROJECT, branch: "dev", prompt: "do the next one", maxIterations: 5, maxMinutes: 60,
          preset: { kind: "custom" },
        },
      });
      expect(res.statusCode).toBe(201);
      expect(proxyMock.mock.calls[0].slice(1, 3)).toEqual(["POST", "/api/path/workflow-loops"]);
      // `preset` is not capability-gated: an old worker drops it and the card loses one line.
      expect(proxyMock.mock.calls[0][3]).toMatchObject({
        path: "/w/repo", branch: "dev", prompt: "do the next one", maxIterations: 5, maxMinutes: 60, runId: expect.any(String),
        preset: { kind: "custom" },
      });

      const run = res.json().run;
      expect(run.id).toBe(UUID_RUN_ID);
      expect(run.source_session_id).toBe(`${PREFIX}it1`);
      // Session ids inside params are rewritten too: the panel links to them.
      expect(JSON.parse(run.params).anchorSessionId).toBe(`${PREFIX}it1`);

      expect(remoteSessionMap.get(`${PREFIX}it1`)).toMatchObject({ remoteServerId: UUID_SERVER, remoteSessionId: "it1" });
      expect(upsert).toHaveBeenCalledWith(`${PREFIX}it1`, UUID_PROJECT, UUID_SERVER, "it1", "dev", "from_start");
      expect(ensureStreamMock).toHaveBeenCalledWith(`${PREFIX}it1`, expect.anything());
      const [watched, until] = extendNotificationWatch.mock.calls[0] as unknown as [string, number];
      expect(watched).toBe(`${PREFIX}it1`);
      expect(until).toBeGreaterThanOrEqual(before + 60 * 60_000 + 30 * 60_000);
      expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "workflow:run-updated" }));
    });

    it("rejects bad loop parameters before touching the worker", async () => {
      makeApp({ projectId: UUID_PROJECT, serverId: UUID_SERVER, workerCapabilities: LOOP_CAP });
      await app.register(workflowRunRoutes);
      for (const payload of [
        { projectId: UUID_PROJECT },
        { projectId: UUID_PROJECT, prompt: "p", maxIterations: 0 },
        { projectId: UUID_PROJECT, prompt: "p", maxMinutes: 100000 },
        { projectId: UUID_PROJECT, prompt: "p", agentType: "gpt" },
      ]) {
        expect((await app.inject({ method: "POST", url: "/api/workflow-loops", payload })).statusCode).toBe(400);
      }
      expect(proxyMock).not.toHaveBeenCalled();
    });

    it("the run list publishes sessions only the worker knew about — but not a gate's reserved id", async () => {
      const { remoteSessionMap } = makeApp({ projectId: UUID_PROJECT, serverId: UUID_SERVER, workerCapabilities: LOOP_CAP });
      await app.register(workflowRunRoutes);
      const gate = loopRun({
        id: UUID_RUN, status: "waiting_resume", round: 3, source_session_id: "reserved",
        params: JSON.stringify({ name: "Orders", prompt: "p", anchorSessionId: "it1", prevSessionId: "it2", maxMinutes: 60, startedAt: Date.now() }),
      });
      proxyMock.mockResolvedValueOnce({ ok: true, status: 200, data: { runs: [gate] } });
      const res = await app.inject({ method: "GET", url: `/api/workflow-runs?projectId=${UUID_PROJECT}&branch=dev` });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.json().runs[0].params).prevSessionId).toBe(`${PREFIX}it2`);
      expect([...remoteSessionMap.keys()].filter((k) => k.startsWith(PREFIX)).sort()).toEqual([`${PREFIX}it1`, `${PREFIX}it2`]);
    });

    it("pause / resume ride the gate route to the worker verbatim", async () => {
      makeApp({ projectId: UUID_PROJECT, serverId: UUID_SERVER, workerCapabilities: LOOP_CAP });
      await app.register(workflowRunRoutes);
      proxyMock.mockResolvedValueOnce({ ok: true, status: 200, data: { run: loopRun() } });
      const res = await app.inject({ method: "POST", url: `/api/workflow-runs/${UUID_RUN_ID}/gate`, payload: { action: "pause" } });
      expect(res.statusCode).toBe(200);
      expect(proxyMock.mock.calls[0].slice(1, 4)).toEqual(["POST", `/api/workflow-runs/${UUID_RUN}/gate`, { action: "pause" }]);
    });
  });

  // Loop-presets cut two (design §4.3, §6): one capability marks the release.
  describe("loop v2 capability", () => {
    const LOOP_CAP = ["http:POST /api/path/workflow-loops"];
    const V2_CAP = [...LOOP_CAP, "http:POST /api/path/workflow-runs/:param/schedule-resume"];
    const loopRun = { ...bareRun, id: UUID_RUN, kind: "repeat", status: "waiting_resume", loop_id: UUID_RUN, round: 2,
      params: JSON.stringify({ name: "Orders", prompt: "p", anchorSessionId: "it1", maxMinutes: 60, startedAt: Date.now() }) };

    it("an old worker: handoff true is a 409; handoff false starts normally and sends no handoff", async () => {
      makeApp({ projectId: UUID_PROJECT, serverId: UUID_SERVER, workerCapabilities: LOOP_CAP });
      await app.register(workflowRunRoutes);
      const refused = await app.inject({ method: "POST", url: "/api/workflow-loops", payload: { projectId: UUID_PROJECT, prompt: "p", handoff: true } });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().code).toBe("worker_unsupported");
      expect(proxyMock).not.toHaveBeenCalled();

      proxyMock.mockResolvedValueOnce({ ok: true, status: 201, data: { run: { ...loopRun, status: "running_task" } } });
      const started = await app.inject({ method: "POST", url: "/api/workflow-loops", payload: { projectId: UUID_PROJECT, prompt: "p", handoff: false } });
      expect(started.statusCode).toBe(201);
      expect(proxyMock.mock.calls[0][3]).not.toHaveProperty("handoff");
    });

    it("a v2 worker gets handoff true", async () => {
      makeApp({ projectId: UUID_PROJECT, serverId: UUID_SERVER, workerCapabilities: V2_CAP });
      await app.register(workflowRunRoutes);
      proxyMock.mockResolvedValueOnce({ ok: true, status: 201, data: { run: { ...loopRun, status: "running_task" } } });
      const started = await app.inject({ method: "POST", url: "/api/workflow-loops", payload: { projectId: UUID_PROJECT, prompt: "p", handoff: true } });
      expect(started.statusCode).toBe(201);
      expect(proxyMock.mock.calls[0][3]).toMatchObject({ handoff: true });
    });

    it("schedule-resume: 409 on an old worker, else proxied to the worker's path mirror", async () => {
      makeApp({ projectId: UUID_PROJECT, serverId: UUID_SERVER, workerCapabilities: LOOP_CAP });
      await app.register(workflowRunRoutes);
      const at = Date.now() + 60 * 60_000;
      const refused = await app.inject({ method: "POST", url: `/api/workflow-runs/${UUID_RUN_ID}/schedule-resume`, payload: { at } });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().code).toBe("worker_unsupported");
      expect((await app.inject({ method: "POST", url: `/api/workflow-runs/${UUID_RUN_ID}/schedule-resume`, payload: { at: 1 } })).statusCode).toBe(400);
      expect(proxyMock).not.toHaveBeenCalled();
      await app.close();

      const { emit } = makeApp({ projectId: UUID_PROJECT, serverId: UUID_SERVER, workerCapabilities: V2_CAP });
      await app.register(workflowRunRoutes);
      proxyMock.mockResolvedValueOnce({ ok: true, status: 200, data: { run: loopRun } });
      const res = await app.inject({ method: "POST", url: `/api/workflow-runs/${UUID_RUN_ID}/schedule-resume`, payload: { at } });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().run.id).toBe(UUID_RUN_ID);
      expect(proxyMock.mock.calls[0].slice(1, 4)).toEqual(["POST", `/api/path/workflow-runs/${UUID_RUN}/schedule-resume`, { at }]);
      expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "workflow:run-updated" }));
    });
  });

  it("dismiss is proxied to the worker's own dismiss route", async () => {
    const { emit } = makeApp({ projectId: UUID_PROJECT, serverId: UUID_SERVER });
    await app.register(workflowRunRoutes);
    proxyMock.mockResolvedValueOnce({ ok: true, status: 200, data: { run: { ...bareRun, id: UUID_RUN, kind: "repeat", status: "completed", awaiting_dismissal: 0 } } });
    const res = await app.inject({ method: "POST", url: `/api/workflow-runs/${UUID_RUN_ID}/dismiss` });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().run.id).toBe(UUID_RUN_ID);
    expect(proxyMock.mock.calls[0].slice(1, 3)).toEqual(["POST", `/api/workflow-runs/${UUID_RUN}/dismiss`]);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "workflow:run-updated" }));
  });

  it("gate 404s an unknown remote run id (empty remoteRunMap)", async () => {
    makeApp();
    await app.register(workflowRunRoutes);
    const res = await app.inject({
      method: "POST", url: "/api/workflow-runs/remote-srv1-p1-unknown/gate",
      payload: { action: "approve" },
    });
    expect(res.statusCode).toBe(404);
  });

  // Handles are evicted the moment a run goes terminal, and lost outright on a
  // front restart. Ending an already-finished review — a second click, or a
  // second workspace view whose 5s poll hasn't landed — must reach the worker
  // and come back as the no-op it is, not as "Failed to cancel run: 404".
  it("cancel reaches the worker for a run it has no handle for", async () => {
    const { emit } = makeApp({ projectId: UUID_PROJECT, serverId: UUID_SERVER });
    await app.register(workflowRunRoutes);
    proxyMock.mockResolvedValueOnce({
      ok: true, status: 200,
      data: { run: { ...bareRun, id: UUID_RUN, status: "cancelled" } },
    });

    const res = await app.inject({ method: "POST", url: `/api/workflow-runs/${UUID_RUN_ID}/cancel` });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().run.id).toBe(UUID_RUN_ID);
    expect(res.json().run.status).toBe("cancelled");
    expect(proxyMock.mock.calls[0][2]).toBe(`/api/workflow-runs/${UUID_RUN}/cancel`);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "workflow:run-updated" }));
  });

  // The bare id is interpolated into the worker URL, and Fastify decodes route
  // params — so an encoded slash would smuggle dot segments the worker's
  // inject() then collapses, reaching any `/api/path/*` route with a
  // caller-chosen query. The shape check is what keeps the tail from being a
  // URL; these ids must never resolve, let alone proxy.
  it.each([
    ["encoded traversal", "x/../../path/file-content?path=/etc"],
    ["query smuggling", `${UUID_RUN}?path=/etc`],
    ["non-uuid tail", "run1"],
  ])("cancel 404s a run id with a %s tail, without proxying", async (_label, tail) => {
    makeApp({ projectId: UUID_PROJECT, serverId: UUID_SERVER });
    await app.register(workflowRunRoutes);

    const res = await app.inject({
      method: "POST",
      url: `/api/workflow-runs/${encodeURIComponent(`remote-${UUID_SERVER}-${UUID_PROJECT}-${tail}`)}/cancel`,
    });

    expect(res.statusCode).toBe(404);
    expect(proxyMock).not.toHaveBeenCalled();
  });

  it("cancel 404s a parsed run id whose project is not bound to that worker", async () => {
    makeApp({ projectId: UUID_PROJECT, serverId: UUID_SERVER });
    await app.register(workflowRunRoutes);

    const otherServer = "99999999-9999-4999-8999-999999999999";
    const res = await app.inject({
      method: "POST",
      url: `/api/workflow-runs/remote-${otherServer}-${UUID_PROJECT}-${UUID_RUN}/cancel`,
    });

    expect(res.statusCode).toBe(404);
    expect(proxyMock).not.toHaveBeenCalled();
  });
});
