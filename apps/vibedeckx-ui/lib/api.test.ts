import { afterEach, describe, expect, it, vi } from "vitest";
import {
  api,
  createNewAgentSession,
  getAuthToken,
  getFreshToken,
  hasUsableStreamToken,
  isStreamAuthError,
  parseProjectChatOperationMessage,
  responseErrorMessage,
  errorBody,
  workerOfflineErrorFrom,
  WorkerOfflineError,
  setAuthToken,
  setTokenGetter,
  startAgentSession,
  LIFECYCLE_RETRY_DELAYS_MS,
  SERVER_UNREACHABLE_MESSAGE,
  TaskBatchRejectedError,
} from "@/lib/api";

// Build a JWT whose `exp` is `secondsFromNow` away (negative = already expired).
function makeJwt(secondsFromNow: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + secondsFromNow;
  const payload = Buffer.from(JSON.stringify({ sub: "u", exp })).toString("base64url");
  return `${header}.${payload}.sig`;
}

afterEach(() => {
  setTokenGetter(null);
  setAuthToken(null);
});

describe("getFreshToken", () => {
  it("forces a network mint (skipCache) when the warm cache is expired", async () => {
    // Regression: after a server restart the warm cache held an already-expired
    // Clerk JWT; reconnects re-sent it and the server rejected with "Invalid
    // token". getFreshToken must force a refresh instead of trusting the cache.
    setAuthToken(makeJwt(-15)); // expired 15s ago
    // Minted once and compared to itself: makeJwt stamps `exp` from Date.now(),
    // so calling it again for the assertion fails whenever the two calls land on
    // either side of a second boundary.
    const minted = makeJwt(60);
    const getter = vi.fn().mockResolvedValue(minted);
    setTokenGetter(getter);

    const token = await getFreshToken();

    expect(getter).toHaveBeenCalledWith({ skipCache: true });
    expect(token).toBe(minted);
  });

  it("forces a refresh when the cached token is near expiry", async () => {
    setAuthToken(makeJwt(5)); // 5s of life left — under the 10s threshold
    const getter = vi.fn().mockResolvedValue(makeJwt(60));
    setTokenGetter(getter);

    await getFreshToken();

    expect(getter).toHaveBeenCalledWith({ skipCache: true });
  });

  it("uses the cache (no forced mint) when the token is comfortably valid", async () => {
    setAuthToken(makeJwt(60)); // full life
    const getter = vi.fn().mockResolvedValue(makeJwt(60));
    setTokenGetter(getter);

    await getFreshToken();

    expect(getter).toHaveBeenCalledWith({ skipCache: false });
  });

  it("honors an explicit skipCache override", async () => {
    setAuthToken(makeJwt(60));
    const getter = vi.fn().mockResolvedValue(makeJwt(60));
    setTokenGetter(getter);

    await getFreshToken({ skipCache: true });

    expect(getter).toHaveBeenCalledWith({ skipCache: true });
  });

  it("single-flights concurrent cold-start mints (one network call, not one per caller)", async () => {
    // Regression: on page load the warm cache is empty, so every concurrent
    // caller chose skipCache and minted its own token — 22 POSTs to Clerk per
    // refresh. Callers arriving during an in-flight mint must share it.
    setAuthToken(null);
    const minted = makeJwt(60);
    let resolveMint!: (t: string) => void;
    const getter = vi
      .fn()
      .mockImplementationOnce(() => new Promise<string>((resolve) => { resolveMint = resolve; }))
      .mockResolvedValue(minted);
    setTokenGetter(getter);

    const calls = Promise.all([getFreshToken(), getFreshToken(), getFreshToken()]);
    expect(getter).toHaveBeenCalledTimes(1);
    expect(getter).toHaveBeenCalledWith({ skipCache: true });
    resolveMint(minted);

    expect(await calls).toEqual([minted, minted, minted]);

    // Once the mint has landed the cache is warm: the next call is a cache hit,
    // not another join on a finished promise.
    await getFreshToken();
    expect(getter).toHaveBeenCalledTimes(2);
    expect(getter).toHaveBeenLastCalledWith({ skipCache: false });
  });

  it("warms the cache before releasing the guard (no second mint in the microtask gap)", async () => {
    // Interleaving: getter resolves → guard cleared → (gap) → waiters resume and
    // write the cache. A caller in that gap must find either a warm cache or
    // an in-flight mint, never neither.
    setAuthToken(null);
    const minted = makeJwt(60);
    let resolveMint!: (t: string) => void;
    const getter = vi
      .fn()
      .mockImplementationOnce(() => new Promise<string>((resolve) => { resolveMint = resolve; }))
      .mockResolvedValue(minted);
    setTokenGetter(getter);

    const first = getFreshToken();
    resolveMint(minted);
    // Drain microtasks one at a time and fire a new cold-ish caller after each
    // tick; none of them may trigger a skipCache mint.
    const stragglers: Promise<string | null>[] = [];
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
      stragglers.push(getFreshToken());
    }
    await Promise.all([first, ...stragglers]);

    const forced = getter.mock.calls.filter((c) => c[0]?.skipCache === true);
    expect(forced).toHaveLength(1);
  });

  it("does not write a mint from a previous getter generation back into the cache", async () => {
    // Sign-out / account switch: setTokenGetter(null) then setAuthToken(null).
    // A mint that started under the old getter and lands afterwards must not
    // resurrect the old user's token.
    setAuthToken(null);
    let resolveOld!: (t: string) => void;
    const oldGetter = vi.fn().mockImplementationOnce(
      () => new Promise<string>((resolve) => { resolveOld = resolve; }),
    );
    setTokenGetter(oldGetter);
    const pending = getFreshToken();

    setTokenGetter(null);
    setAuthToken(null);
    resolveOld(makeJwt(60));
    await pending;

    expect(getAuthToken()).toBeNull();
  });

  it("lets a new mint start after a failed one (no stuck in-flight promise)", async () => {
    setAuthToken(null);
    const getter = vi
      .fn()
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(makeJwt(60));
    setTokenGetter(getter);

    expect(await getFreshToken()).toBeNull();
    expect(await getFreshToken()).not.toBeNull();
    expect(getter).toHaveBeenCalledTimes(2);
  });

  it("drops an expired cached token when getToken() throws (no doomed reuse)", async () => {
    setAuthToken(makeJwt(-15)); // expired
    setTokenGetter(vi.fn().mockRejectedValue(new Error("network")));

    expect(await getFreshToken()).toBeNull();
  });

  it("falls back to the cached token on a transient getToken() failure while it is still valid", async () => {
    const valid = makeJwt(40); // still has real life left
    setAuthToken(valid);
    setTokenGetter(vi.fn().mockRejectedValue(new Error("network")));

    expect(await getFreshToken()).toBe(valid);
  });
});

describe("createNewAgentSession", () => {
  // The only seam the model crosses that neither side covers: the hook test
  // mocks this function out, the route test injects a payload directly.
  // Deleting `model` from the JSON.stringify below would leave every other
  // test green and typecheck clean while the whole feature went inert.
  it("puts the chosen model in the request body", async () => {
    const originalFetch = global.fetch;
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ session: { id: "s1" }, messages: [] }),
    } as Response);
    global.fetch = fetchMock;

    await createNewAgentSession("p1", "dev1", "edit", "claude-code", false, "opus");

    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body).toMatchObject({
      branch: "dev1",
      permissionMode: "edit",
      agentType: "claude-code",
      model: "opus",
    });

    global.fetch = originalFetch;
  });

  it("sends an unvalidated model string verbatim", async () => {
    // No whitelist anywhere: a name the CLI will reject must still reach it.
    const originalFetch = global.fetch;
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ session: { id: "s1" }, messages: [] }),
    } as Response);
    global.fetch = fetchMock;

    await createNewAgentSession("p1", null, "edit", "codex", false, "totally-made-up");

    expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).model).toBe(
      "totally-made-up",
    );

    global.fetch = originalFetch;
  });

  it("throws ResidentLimitError with running session details when backend returns resident_limit_reached", async () => {
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue({
      status: 409,
      ok: false,
      json: async () => ({
        errorCode: "resident_limit_reached",
        error: "Resident agent process limit reached",
        maxResidentAgentProcesses: 3,
        runningSessions: [{ id: "s1", title: "Still running", projectId: "p1", branch: null }],
      }),
    } as Response);

    await expect(createNewAgentSession("p1", null, "edit", "claude-code")).rejects.toMatchObject({
      name: "ResidentLimitError",
      maxResidentAgentProcesses: 3,
      runningSessions: [{ id: "s1", title: "Still running", projectId: "p1", branch: null }],
    });

    global.fetch = originalFetch;
  });
});

describe("removeProjectRemote", () => {
  const withFetch = async (response: Partial<Response>, run: (fetchMock: ReturnType<typeof vi.fn>) => Promise<void>) => {
    const originalFetch = global.fetch;
    const fetchMock = vi.fn().mockResolvedValue(response as Response);
    global.fetch = fetchMock;
    try {
      await run(fetchMock);
    } finally {
      global.fetch = originalFetch;
    }
  };

  it("throws the whole in-use refusal, not just its message", async () => {
    const body = {
      errorCode: "remote-in-use",
      error: "worker3 still has 1 workspace in this project.",
      serverId: "srv-1",
      name: "worker3",
      usage: { workspaces: ["dev3"], schedules: [] },
    };
    await withFetch({ ok: false, status: 409, json: async () => body }, async () => {
      await expect(api.removeProjectRemote("p1", "link-1")).rejects.toMatchObject({
        name: "ProjectRemoteUnlinkError",
        message: body.error,
        body,
      });
    });
  });

  it("throws the unreachable refusal and sends force only when asked", async () => {
    const body = {
      errorCode: "remote-unreachable",
      error: "worker3 is offline; its workspaces cannot be confirmed.",
      serverId: "srv-1",
      name: "worker3",
      reason: "offline",
      lastConnectedAt: null,
      lastSyncedAt: null,
      tokenRevoked: false,
      lastKnownUsage: null,
    };
    await withFetch({ ok: false, status: 409, json: async () => body }, async (fetchMock) => {
      await expect(api.removeProjectRemote("p1", "link-1")).rejects.toMatchObject({ body });
      expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/api\/projects\/p1\/remotes\/link-1$/);
    });
    await withFetch({ ok: true, status: 200, json: async () => ({ success: true }) }, async (fetchMock) => {
      await api.removeProjectRemote("p1", "link-1", { force: true });
      expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/api\/projects\/p1\/remotes\/link-1\?force=1$/);
    });
  });

  it("still throws a plain error for other failures", async () => {
    await withFetch({ ok: false, status: 404, json: async () => ({ error: "Project remote not found" }) }, async () => {
      await expect(api.removeProjectRemote("p1", "link-1")).rejects.toMatchObject({
        name: "Error",
        message: "Project remote not found",
      });
    });
  });
});

describe("createTasks", () => {
  const failWith = async (status: number, body: unknown) => {
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status,
      json: async () => {
        if (body === undefined) throw new SyntaxError("Unexpected token <");
        return body;
      },
    } as unknown as Response);
    try {
      return await api.createTasks("p1", [{ description: "x" }]).catch((err: unknown) => err);
    } finally {
      global.fetch = originalFetch;
    }
  };

  it("reports a 4xx refusal as rejected: nothing was inserted", async () => {
    const err = await failWith(400, { error: "Task 2: Parent task not found" });
    expect(err).toBeInstanceOf(TaskBatchRejectedError);
    expect((err as Error).message).toBe("Task 2: Parent task not found");
  });

  it("never reports a 5xx as rejected, even with a JSON error body — a gateway may answer after the commit", async () => {
    for (const [status, body] of [[504, { error: "Gateway timeout" }], [502, { error: "x" }], [502, undefined]] as const) {
      const err = await failWith(status, body);
      expect(err, String(status)).toBeInstanceOf(Error);
      expect(err, String(status)).not.toBeInstanceOf(TaskBatchRejectedError);
    }
  });
});

describe("updateTasks", () => {
  const respond = async (res: Partial<Response>) => {
    const originalFetch = global.fetch;
    const fetchMock = vi.fn().mockResolvedValue(res as Response);
    global.fetch = fetchMock;
    try {
      const result = await api.updateTasks("p1", [{ id: "t1", status: "done" }]).catch((err: unknown) => err);
      return { result, fetchMock };
    } finally {
      global.fetch = originalFetch;
    }
  };

  it("sends every patch in one PUT and returns the tasks", async () => {
    const { result, fetchMock } = await respond({ ok: true, status: 200, json: async () => ({ tasks: [{ id: "t1" }] }) });
    expect(result).toEqual([{ id: "t1" }]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain("/api/projects/p1/tasks/batch");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body)).toEqual({ updates: [{ id: "t1", status: "done" }] });
  });

  it("reports a 4xx as rejected and a 5xx as unknown", async () => {
    const rejected = await respond({ ok: false, status: 400, json: async () => ({ error: "Update 2: Invalid status" }) });
    expect(rejected.result).toBeInstanceOf(TaskBatchRejectedError);
    expect((rejected.result as Error).message).toBe("Update 2: Invalid status");
    const unknown = await respond({ ok: false, status: 502, json: async () => ({ error: "x" }) });
    expect(unknown.result).toBeInstanceOf(Error);
    expect(unknown.result).not.toBeInstanceOf(TaskBatchRejectedError);
  });
});

describe("Project Chat create", () => {
  it("sends the caller's explicit create request id", async () => {
    const originalFetch = global.fetch;
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true, status: 201,
      json: async () => ({ thread: { id: "thread" } }),
    } as Response);
    global.fetch = fetchMock;
    try {
      await api.createProjectChatThread("p1", "hello", "stable-create-key");
      expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)).toEqual({
        message: "hello", createRequestId: "stable-create-key",
      });
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("preserves the HTTP status on create conflicts", async () => {
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue({
      ok: false, status: 409,
      json: async () => ({ error: "payload mismatch" }),
    } as Response);
    try {
      await expect(api.createProjectChatThread("p1", "hello", "stable-create-key"))
        .rejects.toMatchObject({ message: "payload mismatch", status: 409 });
    } finally {
      global.fetch = originalFetch;
    }
  });
});

describe("Project Chat stop", () => {
  it("sends the active turn identity observed over the stream", async () => {
    const originalFetch = global.fetch;
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true, status: 200, json: async () => ({ stopped: true }),
    } as Response);
    global.fetch = fetchMock;
    try {
      await expect(api.stopProjectChatTurn("thread-1", "turn-7")).resolves.toBe(true);
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/project-chat/threads/thread-1/stop",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ expectedActiveTurnId: "turn-7" }),
        }),
      );
      expect(new Headers((fetchMock.mock.calls[0][1] as RequestInit).headers).get("Content-Type"))
        .toBe("application/json");
    } finally {
      global.fetch = originalFetch;
    }
  });
});

describe("single task read", () => {
  it("uses the bounded project-scoped task endpoint", async () => {
    const originalFetch = global.fetch;
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ task: { id: "task-1", project_id: "project-1" } }),
    } as Response);
    global.fetch = fetchMock;
    try {
      await expect(api.getTask("project-1", "task-1")).resolves.toMatchObject({ id: "task-1" });
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/projects/project-1/tasks/task-1",
        expect.objectContaining({ headers: expect.any(Headers) }),
      );
    } finally {
      global.fetch = originalFetch;
    }
  });
});

describe("manual schedule run", () => {
  it("sends the stable request, run, and source identities", async () => {
    const originalFetch = global.fetch;
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true, status: 200, json: async () => ({ runId: "run-1" }),
    } as Response);
    global.fetch = fetchMock;
    try {
      await api.runScheduleNow("schedule-1", {
        requestId: "request-1", runId: "run-1", sourceRunId: "source-1",
      });
      expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)).toEqual({
        requestId: "request-1", runId: "run-1", sourceRunId: "source-1",
      });
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("preserves a conflict status so the retry identity can be rotated", async () => {
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "payload mismatch" }), { status: 409 }),
    );
    try {
      await expect(api.runScheduleNow("schedule-1", { requestId: "request-1", runId: "run-1" }))
        .rejects.toMatchObject({ message: "payload mismatch", status: 409 });
    } finally {
      global.fetch = originalFetch;
    }
  });
});

describe("Project Chat workspace confirmation", () => {
  it("posts the exact request and candidate identity", async () => {
    const originalFetch = global.fetch;
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true, status: 200, json: async () => ({ status: "resolving" }),
    } as Response);
    global.fetch = fetchMock;
    try {
      await api.selectProjectChatWorkspace("thread-1", "request-1", '["remote-1","dev"]');
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/project-chat/threads/thread-1/workspace-selection",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ requestId: "request-1", workspaceId: '["remote-1","dev"]' }),
        }),
      );
    } finally {
      global.fetch = originalFetch;
    }
  });
});

describe("Project Chat public operation parsing", () => {
  it("accepts only the structured versioned union and never infers state from prose", () => {
    expect(parseProjectChatOperationMessage(
      'Schedule says {"kind":"schedule_run","status":"completed"} in its prose',
    )).toBeNull();
    expect(parseProjectChatOperationMessage(JSON.stringify({
      version: 1, operationId: "operation-1", kind: "schedule_run", status: "completed",
      scheduleId: "schedule-1", runId: "run-1", runAvailable: true,
    }))).toMatchObject({ kind: "schedule_run", status: "completed", runId: "run-1" });
  });

  it.each([
    { version: 1, operationId: "task", kind: "task_create", status: "completed", taskId: "task-1", title: "Task", description: "private" },
    { version: 1, operationId: "update", kind: "task_update", status: "completed", taskId: "task-1", patch: { status: "done" } },
    { version: 1, operationId: "session", kind: "agent_session_create", status: "running", sessionId: "front-1", sessionAvailable: true, workerSessionId: "private-worker" },
    { version: 1, operationId: "instruction", kind: "agent_instruction", status: "completed", sessionId: "front-1", target: { remoteServerId: "private", remoteSessionId: "private" } },
    { version: 1, operationId: "run", kind: "schedule_run", status: "running", scheduleId: "schedule-1", runId: "run-1", runAvailable: true, contextConfirmed: true },
    { version: 1, operationId: "selection", kind: "workspace_selection", status: "pending", requestId: "request-1", candidates: [], claimToken: "private" },
  ])("rejects non-allowlisted fields for every public operation kind", (operation) => {
    expect(parseProjectChatOperationMessage(JSON.stringify(operation))).toBeNull();
  });

  it("accepts only bounded public failures and explicit action availability", () => {
    expect(parseProjectChatOperationMessage(JSON.stringify({
      version: 1, operationId: "run", kind: "schedule_run", status: "failed",
      scheduleId: "schedule-1", runId: "run-1", runAvailable: true,
      failure: { code: "timeout", message: "Timed out on the selected runner" },
    }))).toMatchObject({ kind: "schedule_run", runAvailable: true, failure: { code: "timeout" } });
    expect(parseProjectChatOperationMessage(JSON.stringify({
      version: 1, operationId: "run", kind: "schedule_run", status: "failed",
      scheduleId: "schedule-1", runId: "run-1", runAvailable: true,
      failure: { code: "timeout", message: "x".repeat(513) },
    }))).toBeNull();
    expect(parseProjectChatOperationMessage(JSON.stringify({
      version: 1, operationId: "run", kind: "schedule_run", status: "running",
      scheduleId: "schedule-1", runId: "run-1", runAvailable: true,
      failure: { code: "failed", message: "Contradictory" },
    }))).toBeNull();
    expect(parseProjectChatOperationMessage(JSON.stringify({
      version: 1, operationId: "run", kind: "schedule_run", status: "failed",
      scheduleId: "schedule-1", runId: "run-1", runAvailable: false,
    }))).toBeNull();
    expect(parseProjectChatOperationMessage(JSON.stringify({
      version: 1, operationId: "run", kind: "schedule_run", status: "failed",
      scheduleId: "schedule-1", runId: "run-1", runAvailable: false,
      failure: { code: "failed" },
    }))).toBeNull();
  });
});

describe("setMergeTarget", () => {
  it("PUTs an explicit target and returns true when the response is ok", async () => {
    const originalFetch = global.fetch;
    const fetchMock = vi.fn().mockResolvedValue({ ok: true } as Response);
    global.fetch = fetchMock;

    await expect(api.setMergeTarget("p1", "dev1", "release")).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/projects/p1/branches/merge-target",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ branch: "dev1", target: "release" }),
      }),
    );
    const requestInit = fetchMock.mock.calls[0][1] as RequestInit;
    expect(new Headers(requestInit.headers).get("Content-Type")).toBe("application/json");

    global.fetch = originalFetch;
  });

  it("keeps target null in reset requests", async () => {
    const originalFetch = global.fetch;
    const fetchMock = vi.fn().mockResolvedValue({ ok: true } as Response);
    global.fetch = fetchMock;

    await api.setMergeTarget("p1", "dev1", null);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/projects/p1/branches/merge-target",
      expect.objectContaining({ body: JSON.stringify({ branch: "dev1", target: null }) }),
    );

    global.fetch = originalFetch;
  });

  it("sends ifAbsent only when it is true", async () => {
    const originalFetch = global.fetch;
    const fetchMock = vi.fn().mockResolvedValue({ ok: true } as Response);
    global.fetch = fetchMock;

    await api.setMergeTarget("p1", "dev1", "release", { ifAbsent: true });
    await api.setMergeTarget("p1", "dev2", "main", { ifAbsent: false });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      branch: "dev1",
      target: "release",
      ifAbsent: true,
    });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ branch: "dev2", target: "main" });

    global.fetch = originalFetch;
  });

  it("returns false for non-ok responses and rejected requests", async () => {
    const originalFetch = global.fetch;
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: false } as Response)
      .mockRejectedValueOnce(new Error("network"));

    await expect(api.setMergeTarget("p1", "dev1", "release")).resolves.toBe(false);
    await expect(api.setMergeTarget("p1", "dev1", "release")).resolves.toBe(false);

    global.fetch = originalFetch;
  });
});

describe("cancelWorkflowRun", () => {
  it("resolves null on 404 — ending an already-finished run is a no-op", async () => {
    // The panel is workspace-scoped and 5s-polled, so a second view (or a
    // second click) routinely fires cancel at a run that just ended. Throwing
    // painted "Failed to cancel run: 404" over a review that was already over.
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 404 } as Response);

    await expect(api.cancelWorkflowRun("r1")).resolves.toBeNull();

    global.fetch = originalFetch;
  });

  it("still throws on other failures", async () => {
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 500 } as Response);

    await expect(api.cancelWorkflowRun("r1")).rejects.toThrow("Failed to cancel run: 500");

    global.fetch = originalFetch;
  });

  it("returns the cancelled run on success", async () => {
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue({
      ok: true, status: 200, json: async () => ({ run: { id: "r1", status: "cancelled" } }),
    } as unknown as Response);

    await expect(api.cancelWorkflowRun("r1")).resolves.toMatchObject({ status: "cancelled" });

    global.fetch = originalFetch;
  });
});

describe("lifecycle requests across a server restart", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const startBody = { operationId: "op-1", branch: null, instruction: "hi" };
  const gateway = (status: number) => new Response("<html>origin down</html>", { status });
  const lifecycle = (status: number, body: object) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  it("retries gateway errors and dropped connections, then returns the real answer", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(gateway(521))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(lifecycle(200, { kind: "activated", session: { id: "s1" } }));
    vi.stubGlobal("fetch", fetchMock);

    const promise = startAgentSession("p1", startBody);
    await vi.runAllTimersAsync();
    const res = await promise;

    expect(res.kind).toBe("activated");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // Same keyed body every time — that is what makes the retry safe.
    for (const call of fetchMock.mock.calls) expect(JSON.parse(call[1].body).operationId).toBe("op-1");
  });

  it("gives up with a readable message once the retries run out", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockImplementation(async () => gateway(521));
    vi.stubGlobal("fetch", fetchMock);

    const promise = startAgentSession("p1", startBody);
    const settled = promise.catch((e: Error) => e);
    await vi.runAllTimersAsync();
    const err = await settled;

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(`${SERVER_UNREACHABLE_MESSAGE} (521)`);
    expect(fetchMock).toHaveBeenCalledTimes(LIFECYCLE_RETRY_DELAYS_MS.length + 1);
  });

  it("does not retry a backend refusal that happens to use 503", async () => {
    const fetchMock = vi.fn().mockResolvedValue(lifecycle(503, { kind: "retryable_failure", error: "busy" }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await startAgentSession("p1", startBody);

    expect(res.kind).toBe("retryable_failure");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("hasUsableStreamToken", () => {
  it("is true when auth is off (no token getter)", () => {
    expect(hasUsableStreamToken()).toBe(true);
  });

  it("is false when the cached token is expired or missing", () => {
    setTokenGetter(vi.fn());
    setAuthToken(makeJwt(-5));
    expect(hasUsableStreamToken()).toBe(false);
    setAuthToken(null);
    expect(hasUsableStreamToken()).toBe(false);
  });

  it("is true when the cached token still has life", () => {
    setTokenGetter(vi.fn());
    setAuthToken(makeJwt(30));
    expect(hasUsableStreamToken()).toBe(true);
  });
});

describe("isStreamAuthError", () => {
  it("matches the server's WS auth rejections only", () => {
    expect(isStreamAuthError("Invalid authentication token")).toBe(true);
    expect(isStreamAuthError("Authentication required")).toBe(true);
    expect(isStreamAuthError("Session not found")).toBe(false);
  });
});

// A JWT as issued by a server whose clock is `skewSeconds` behind ours: `iat`
// and `exp` read that far in the past from this (fast) client's point of view.
function makeSkewedJwt(lifetimeSeconds: number, skewSeconds: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
  const iat = Math.floor(Date.now() / 1000) - skewSeconds;
  const payload = Buffer.from(JSON.stringify({ sub: "u", iat, exp: iat + lifetimeSeconds })).toString("base64url");
  return `${header}.${payload}.sig`;
}

describe("stream token under clock skew and stalled mints", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("trusts a just-minted token even when the device clock runs ahead of the issuer", async () => {
    vi.useFakeTimers();
    // Client 90s fast: by its clock this fresh 60s token expired 30s ago.
    const minted = makeSkewedJwt(60, 90);
    setTokenGetter(vi.fn().mockResolvedValue(minted));

    await getFreshToken({ skipCache: true });
    expect(hasUsableStreamToken()).toBe(true);

    // Held past its issued lifetime: genuinely stale now, whatever the clocks.
    vi.advanceTimersByTime(61_000);
    expect(hasUsableStreamToken()).toBe(false);
  });

  it("stops joining a hung mint and lets the next forced call mint again", async () => {
    vi.useFakeTimers();
    setAuthToken(null);
    const minted = makeJwt(60);
    const getter = vi
      .fn()
      .mockImplementationOnce(() => new Promise<string>(() => {})) // network stall: never settles
      .mockResolvedValue(minted);
    setTokenGetter(getter);

    const first = getFreshToken({ skipCache: true });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await first).toBeNull(); // bounded: falls back to the (empty) cache
    expect(hasUsableStreamToken()).toBe(false);

    // Network back (e.g. the `online` reconnect): a new mint, not the hung one.
    expect(await getFreshToken({ skipCache: true })).toBe(minted);
    expect(getter).toHaveBeenCalledTimes(2);
    expect(hasUsableStreamToken()).toBe(true);
  });

  it("does not let an abandoned mint that lands late overwrite a newer token", async () => {
    vi.useFakeTimers();
    setAuthToken(null);
    const oldToken = makeJwt(60);
    const newToken = makeJwt(61);
    let resolveOld!: (t: string) => void;
    const getter = vi
      .fn()
      .mockImplementationOnce(() => new Promise<string>((resolve) => { resolveOld = resolve; }))
      .mockResolvedValue(newToken);
    setTokenGetter(getter);

    const first = getFreshToken({ skipCache: true });
    await vi.advanceTimersByTimeAsync(5_000);
    await first;
    expect(await getFreshToken({ skipCache: true })).toBe(newToken);

    resolveOld(oldToken);
    await vi.advanceTimersByTimeAsync(0);
    expect(getAuthToken()).toBe(newToken);
  });
});

describe("responseErrorMessage", () => {
  it("uses the JSON error field when there is one", async () => {
    const res = new Response(JSON.stringify({ error: "Permission denied: /root" }), { status: 403 });
    expect(await responseErrorMessage(res, "Failed to browse directory")).toBe("Permission denied: /root");
  });

  it("does not leak a JSON parse error when an edge proxy returns an HTML page", async () => {
    const res = new Response("<!DOCTYPE html><title>Bad gateway</title>", { status: 502 });
    const msg = await responseErrorMessage(res, "Failed to browse directory");
    expect(msg).toBe("Failed to browse directory: the machine did not respond (HTTP 502)");
    expect(msg).not.toContain("Unexpected token");
  });
});

describe("errorBody", () => {
  it("keeps the structured fields of a JSON error body", async () => {
    const res = new Response(JSON.stringify({ error: "boom", results: { a: 1 } }), { status: 500 });
    expect(await errorBody(res, "Failed to create worktree")).toEqual({ error: "boom", results: { a: 1 } });
  });

  it("gives a usable message for a non-JSON body instead of throwing", async () => {
    const res = new Response("<!DOCTYPE html>", { status: 504 });
    expect(await errorBody(res, "Failed to create worktree")).toEqual({
      error: "Failed to create worktree: the machine did not respond (HTTP 504)",
    });
  });
});

describe("workerOfflineErrorFrom", () => {
  const offline = () => new Response(
    JSON.stringify({ error: "Remote server is not connected", errorCode: "worker_offline", remoteServerId: "srv-1" }),
    { status: 503 },
  );

  it("recognises the hub's worker-offline answer and leaves the body readable", async () => {
    const res = offline();
    const err = await workerOfflineErrorFrom(res);
    expect(err).toBeInstanceOf(WorkerOfflineError);
    expect(err?.remoteServerId).toBe("srv-1");
    expect(await responseErrorMessage(res, "x")).toBe("Remote server is not connected");
  });

  it("is null for any other failure, including an HTML 503", async () => {
    expect(await workerOfflineErrorFrom(new Response("<!DOCTYPE html>", { status: 503 }))).toBeNull();
    expect(await workerOfflineErrorFrom(new Response(JSON.stringify({ error: "x" }), { status: 503 }))).toBeNull();
    expect(await workerOfflineErrorFrom(new Response(JSON.stringify({ errorCode: "worker_offline", remoteServerId: "s" }), { status: 502 }))).toBeNull();
  });
});

describe("setProjectRemotePrimary", () => {
  it("does not leak a JSON parse error when an edge proxy returns an HTML page", async () => {
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue(new Response("<!DOCTYPE html>", { status: 502 }));
    try {
      await expect(api.setProjectRemotePrimary("p1", "r1"))
        .rejects.toThrow("Failed to set primary machine: the machine did not respond (HTTP 502)");
    } finally {
      global.fetch = originalFetch;
    }
  });
});
