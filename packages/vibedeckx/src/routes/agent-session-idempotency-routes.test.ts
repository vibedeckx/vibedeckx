import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

const auth = vi.hoisted(() => ({ userId: "user-1" as string | null }));
vi.mock("@clerk/fastify", () => ({
  getAuth: () => ({ userId: auth.userId }),
  clerkClient: {},
}));

import agentSessionRoutes from "./agent-session-routes.js";

describe("path agent session preallocated identity", () => {
  let app: FastifyInstance;
  afterEach(async () => { await app?.close(); });

  function makeApp(authEnabled = false) {
    let row: Record<string, unknown> | undefined;
    let running: Record<string, unknown> | undefined;
    let lifecycleRow: Record<string, unknown> | undefined;
    const messages: Record<string, unknown>[] = [];
    const projects = new Map<string, Record<string, unknown>>();
    const deliveries = new Map<string, { hash: string; status: "pending" | "sent"; token: string | null }>();
    const grants = new Map<string, string[]>();
    const remoteServers = new Map<string, Record<string, unknown>>();
    /** Tasks confirmed from a session's proposals: [id, title, reported?]. */
    const proposedTasks: { id: string; title: string; sessionId: string; reported: boolean }[] = [];
    const sendUserMessage = vi.fn(async () => {
      messages.push({ type: "user", content: "delivered" });
      return true;
    });
    const deleteSession = vi.fn(async (id: string) => {
      if (running?.id !== id) return false;
      running = undefined;
      row = undefined;
      messages.length = 0;
      return true;
    });
    const discardSessionIfEmpty = vi.fn(async (id: string) => {
      if (messages.length > 0) return false;
      return deleteSession(id);
    });
    const createNewSession = vi.fn(async (
      projectId: string, branch: string | null, projectPath: string, _skipDb: boolean,
      permissionMode: string, agentType: string, _announce: boolean, _force: boolean,
      opts: { sessionId?: string; model?: string | null },
    ) => {
      const id = opts.sessionId!;
      row = { id, project_id: projectId, branch: branch ?? "", status: "running", permission_mode: permissionMode, agent_type: agentType, model: opts.model ?? null };
      running = { id, projectId, branch, permissionMode, agentType, model: opts.model ?? null, status: "running", projectPath };
      return id;
    });
    app = Fastify();
    app.decorate("authEnabled", authEnabled);
    app.decorate("storage", {
      projects: {
        getById: async (id: string, userId?: string) => {
          const project = projects.get(id);
          return project && (!userId || project.user_id === userId) ? project : undefined;
        },
        getByPath: async (path: string) => [...projects.values()].find((project) => project.path === path),
        create: async (project: Record<string, unknown>, userId?: string) => {
          const stored = { ...project, user_id: userId ?? "local" };
          projects.set(project.id as string, stored);
          return stored;
        },
      },
      agentSessions: {
        getById: async (id: string) => row?.id === id ? row : undefined,
        getActivityById: async (id: string) => row?.id === id
          ? { projectId: row.project_id, branch: row.branch || null, target: "local", worktreePath: "/repo", checkoutDeletedAt: null }
          : undefined,
        getLifecycleById: async (id: string) => lifecycleRow?.id === id ? lifecycleRow : undefined,
      },
      sessionRemoteGrants: {
        list: async (sessionId: string) => grants.get(sessionId) ?? [],
        replace: async (sessionId: string, _userId: string, ids: string[]) => { grants.set(sessionId, ids); },
      },
      remoteServers: {
        getById: async (id: string) => remoteServers.get(id),
      },
      tasks: {
        listUnreportedBySourceSession: async (sessionId: string) => proposedTasks
          .filter((t) => t.sessionId === sessionId && !t.reported)
          .map((t) => ({ id: t.id, title: t.title, project_id: "path-project", parent_id: null })),
        markSourceReported: async (ids: string[]) => {
          for (const t of proposedTasks) if (ids.includes(t.id)) t.reported = true;
        },
      },
      remoteSessionCreationIntents: { getByLocal: async () => undefined },
      remoteSessionMappings: { getByLocal: async () => undefined },
      agentInstructionDeliveries: {
        claim: async ({ sessionId, idempotencyKey, contentHash, claimToken }: {
          sessionId: string; idempotencyKey: string; contentHash: string; claimToken: string;
        }) => {
          const key = `${sessionId}:${idempotencyKey}`;
          const current = deliveries.get(key);
          if (!current) {
            deliveries.set(key, { hash: contentHash, status: "pending", token: claimToken });
            return "claimed";
          }
          if (current.hash !== contentHash) return "conflict";
          if (current.status === "sent") return "sent";
          if (current.token === claimToken) return "busy";
          current.token = claimToken;
          return "claimed";
        },
        markSent: async ({ sessionId, idempotencyKey, claimToken }: {
          sessionId: string; idempotencyKey: string; claimToken: string;
        }) => {
          const row = deliveries.get(`${sessionId}:${idempotencyKey}`);
          if (!row || row.token !== claimToken) return false;
          row.status = "sent";
          return true;
        },
        renewClaim: async ({ sessionId, idempotencyKey, claimToken }: {
          sessionId: string; idempotencyKey: string; claimToken: string;
        }) => deliveries.get(`${sessionId}:${idempotencyKey}`)?.token === claimToken,
        release: async ({ sessionId, idempotencyKey, claimToken }: {
          sessionId: string; idempotencyKey: string; claimToken: string;
        }) => {
          const row = deliveries.get(`${sessionId}:${idempotencyKey}`);
          if (row?.token === claimToken) row.token = null;
        },
      },
    });
    app.decorate("agentSessionManager", {
      createNewSession,
      getSession: (id: string) => running?.id === id ? running : null,
      getSessionProcessAlive: (id: string) => running?.id === id,
      findExistingSession: async () => running?.id ?? null,
      getHistoryEpoch: () => 0,
      loadMessages: async () => [],
      loadRawMessages: async () => messages,
      loadHistoryWindow: async () => null,
      loadHistoryHead: async () => null,
      sendUserMessage,
      deleteSession,
      discardSessionIfEmpty,
      emitBranchActivityIfChanged: vi.fn(),
    });
    app.decorate("remoteSessionMap", new Map());
    app.decorate("remotePatchCache", {});
    app.decorate("reverseConnectManager", null);
    app.decorate("workflowEngine", { handleExternalUserMessage: vi.fn(async () => undefined) });
    app.decorate("remoteNotificationSync", { prepareForNewTurn: vi.fn(async () => true) });
    return {
      createNewSession,
      sendUserMessage,
      deleteSession,
      grantRemote: (sessionId: string, id: string, name: string, access: "read" | "exec") => {
        remoteServers.set(id, { id, name, cross_remote_access: access });
        grants.set(sessionId, [...(grants.get(sessionId) ?? []), id]);
      },
      grantsOf: async (sessionId: string) => grants.get(sessionId) ?? [],
      proposeTask: (sessionId: string, id: string, title: string) => {
        proposedTasks.push({ id, title, sessionId, reported: false });
      },
      /** A machine the user owns but this session has not been granted. */
      knownRemote: (id: string, name: string, access: "off" | "read" | "exec") => {
        remoteServers.set(id, { id, name, cross_remote_access: access });
      },
      appendMessage: (message: Record<string, unknown> = { type: "user", content: "delivered" }) => {
        messages.push(message);
      },
      projects,
      setStored: (nextRow: Record<string, unknown>, nextRunning?: Record<string, unknown>) => {
        row = nextRow;
        running = nextRunning;
      },
      setLifecycleRow: (nextLifecycleRow: Record<string, unknown> | undefined) => {
        lifecycleRow = nextLifecycleRow;
      },
    };
  }

  it("reuses an exact preallocated worker session after the frontend lost its mapping", async () => {
    const { createNewSession } = makeApp();
    await app.register(agentSessionRoutes);
    const payload = {
      path: "/repo", branch: "dev", permissionMode: "edit", agentType: "claude-code",
      sessionId: "preallocated", model: "opus",
    };

    const first = await app.inject({ method: "POST", url: "/api/path/agent-sessions/new", payload });
    const retry = await app.inject({ method: "POST", url: "/api/path/agent-sessions/new", payload });

    expect(first.statusCode).toBe(200);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ session: { id: "preallocated", projectId: "path:/repo", branch: "dev" }, messages: [] });
    expect(createNewSession).toHaveBeenCalledTimes(1);
  });

  it("find-existing surfaces an uncertain lifecycle state, and stays silent for active rows", async () => {
    // The hub's remote find-existing proxy spreads this session object
    // verbatim, so these two fields are exactly what a browser sees when it
    // reopens a remote activation_uncertain session without an explicit id.
    const { setStored, setLifecycleRow } = makeApp();
    setStored(
      { id: "s-unc", project_id: "path:/repo", branch: "dev", status: "stopped", permission_mode: "edit", agent_type: "claude-code", model: null },
      { id: "s-unc", projectId: "path:/repo", branch: "dev", permissionMode: "edit", agentType: "claude-code", model: null, status: "stopped", projectPath: "/repo" },
    );
    setLifecycleRow({ id: "s-unc", lifecycle_state: "activation_uncertain", activation_error_code: "lease_lost_after_entry" });
    await app.register(agentSessionRoutes);

    const uncertain = await app.inject({
      method: "POST", url: "/api/path/agent-sessions",
      payload: { path: "/repo", branch: "dev" },
    });
    expect(uncertain.statusCode).toBe(200);
    expect(uncertain.json().session).toMatchObject({
      id: "s-unc", lifecycleState: "activation_uncertain", activationErrorCode: "lease_lost_after_entry",
    });

    setLifecycleRow({ id: "s-unc", lifecycle_state: "active", activation_error_code: null });
    const active = await app.inject({
      method: "POST", url: "/api/path/agent-sessions",
      payload: { path: "/repo", branch: "dev" },
    });
    expect(active.statusCode).toBe(200);
    expect(active.json().session.lifecycleState).toBeUndefined();
    expect(active.json().session.activationErrorCode).toBeUndefined();
  });

  it("rejects reuse of a preallocated ID from another path or branch", async () => {
    const { createNewSession, setStored } = makeApp();
    setStored(
      { id: "preallocated", project_id: "path:/other", branch: "main", status: "running", permission_mode: "edit", agent_type: "claude-code", model: null },
      { id: "preallocated", projectId: "path:/other", branch: "main", permissionMode: "edit", agentType: "claude-code", model: null, status: "running", projectPath: "/other" },
    );
    await app.register(agentSessionRoutes);

    const response = await app.inject({
      method: "POST", url: "/api/path/agent-sessions/new",
      payload: { path: "/repo", branch: "dev", sessionId: "preallocated" },
    });

    expect(response.statusCode).toBe(409);
    expect(createNewSession).not.toHaveBeenCalled();
  });

  it("requires authentication before creating a path project or session", async () => {
    auth.userId = null;
    const { createNewSession, projects } = makeApp(true);
    await app.register(agentSessionRoutes);

    const response = await app.inject({
      method: "POST", url: "/api/path/agent-sessions/new",
      payload: { path: "/repo", sessionId: "worker-id" },
    });

    expect(response.statusCode).toBe(401);
    expect(projects.size).toBe(0);
    expect(createNewSession).not.toHaveBeenCalled();
  });

  it("creates path projects for the authenticated owner", async () => {
    auth.userId = "user-1";
    const { projects } = makeApp(true);
    await app.register(agentSessionRoutes);

    const response = await app.inject({
      method: "POST", url: "/api/path/agent-sessions/new",
      payload: { path: "/repo", sessionId: "worker-id" },
    });

    expect(response.statusCode).toBe(200);
    expect(projects.get("path:/repo")).toMatchObject({ user_id: "user-1" });
  });

  it("does not reuse another user's project found by path", async () => {
    auth.userId = "user-1";
    const { createNewSession, projects } = makeApp(true);
    projects.set("foreign", { id: "foreign", path: "/repo", user_id: "user-2" });
    await app.register(agentSessionRoutes);

    const response = await app.inject({
      method: "POST", url: "/api/path/agent-sessions/new",
      payload: { path: "/repo", sessionId: "worker-id" },
    });

    expect(response.statusCode).toBe(404);
    expect(createNewSession).not.toHaveBeenCalled();
  });

  it("does not deliver a local message to another user's stored session", async () => {
    auth.userId = "user-1";
    const { sendUserMessage, projects, setStored } = makeApp(true);
    projects.set("foreign", { id: "foreign", path: "/other", user_id: "user-2" });
    setStored(
      { id: "foreign-session", project_id: "foreign", branch: "main", status: "running" },
      { id: "foreign-session", projectId: "foreign", branch: "main", status: "running" },
    );
    await app.register(agentSessionRoutes);

    const response = await app.inject({
      method: "POST", url: "/api/agent-sessions/foreign-session/message",
      payload: { content: "do not deliver" },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: "Session not found or not running" });
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it("rehydrates a matching stored-only preallocated session", async () => {
    auth.userId = "user-1";
    const { createNewSession, setStored } = makeApp(true);
    setStored({
      id: "worker-id", project_id: "path:/repo", branch: "dev", status: "running",
      permission_mode: "edit", agent_type: "claude-code", model: "opus",
    });
    await app.register(agentSessionRoutes);

    const response = await app.inject({
      method: "POST", url: "/api/path/agent-sessions/new",
      payload: { path: "/repo", branch: "dev", sessionId: "worker-id", model: "opus" },
    });

    expect(response.statusCode).toBe(200);
    expect(createNewSession).toHaveBeenCalledTimes(1);
    expect(createNewSession.mock.calls[0]?.[8]).toMatchObject({ sessionId: "worker-id" });
  });

  it("rehydrates a stopped zero-entry worker session with the same identity", async () => {
    auth.userId = "user-1";
    const { createNewSession, projects, setStored } = makeApp(true);
    projects.set("path:/repo", { id: "path:/repo", path: "/repo", user_id: "user-1" });
    setStored({
      id: "worker-id", project_id: "path:/repo", branch: "dev", status: "stopped",
      permission_mode: "edit", agent_type: "claude-code", model: null,
    });
    await app.register(agentSessionRoutes);
    const response = await app.inject({ method: "POST", url: "/api/path/agent-sessions/new",
      payload: { path: "/repo", branch: "dev", sessionId: "worker-id" } });
    expect(response.statusCode).toBe(200);
    expect(response.json().session.id).toBe("worker-id");
    expect(createNewSession).toHaveBeenCalledTimes(1);
  });

  it("passes the project path for a session awaiting login recovery, so its first Resend can wake it", async () => {
    // sendUserMessage retires the failed process (leaving the session dormant)
    // before it wakes — the route can't wait for dormant to decide.
    const { sendUserMessage, setStored, projects } = makeApp();
    projects.set("p1", { id: "p1", path: "/repo", user_id: "local" });
    setStored(
      { id: "s-auth", project_id: "p1", branch: "dev", status: "stopped" },
      { id: "s-auth", projectId: "p1", branch: "dev", status: "stopped", dormant: false, needsAuthRecovery: true },
    );
    await app.register(agentSessionRoutes);

    const response = await app.inject({
      method: "POST", url: "/api/agent-sessions/s-auth/message", payload: { content: "retry" },
    });

    expect(response.statusCode).toBe(200);
    expect(sendUserMessage).toHaveBeenCalledWith("s-auth", "retry", "/repo", expect.anything());
  });

  it("delivers concurrent requests with the same stable key exactly once", async () => {
    const { sendUserMessage } = makeApp();
    await app.register(agentSessionRoutes);
    await app.inject({
      method: "POST", url: "/api/path/agent-sessions/new",
      payload: { path: "/repo", sessionId: "worker-id" },
    });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    sendUserMessage.mockImplementation(async () => { await blocked; return true; });

    const first = app.inject({
      method: "POST", url: "/api/agent-sessions/worker-id/message",
      payload: { content: "Implement", idempotencyKey: "delivery-1" },
    });
    const second = app.inject({
      method: "POST", url: "/api/agent-sessions/worker-id/message",
      payload: { content: "Implement", idempotencyKey: "delivery-1" },
    });
    await vi.waitFor(() => expect(sendUserMessage).toHaveBeenCalledTimes(1));
    release();

    const responses = await Promise.all([first, second]);
    expect(responses.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("rejects reuse of a stable delivery key with different content", async () => {
    const { sendUserMessage } = makeApp();
    await app.register(agentSessionRoutes);
    await app.inject({
      method: "POST", url: "/api/path/agent-sessions/new",
      payload: { path: "/repo", sessionId: "worker-id" },
    });
    const first = await app.inject({ method: "POST", url: "/api/agent-sessions/worker-id/message",
      payload: { content: "One", idempotencyKey: "delivery-1" } });
    const conflict = await app.inject({ method: "POST", url: "/api/agent-sessions/worker-id/message",
      payload: { content: "Two", idempotencyKey: "delivery-1" } });

    expect(first.statusCode).toBe(200);
    expect(conflict.statusCode).toBe(409);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  /** docs/cross-remote-session-grants-design.md §0.1. */
  it("applies the grants the message asserts, then describes them to the agent", async () => {
    const { sendUserMessage, knownRemote } = makeApp();
    await app.register(agentSessionRoutes);
    await app.inject({
      method: "POST", url: "/api/path/agent-sessions/new",
      payload: { path: "/repo", sessionId: "worker-id" },
    });
    knownRemote("srv-a", "ubuntu-1", "exec");

    await app.inject({
      method: "POST", url: "/api/agent-sessions/worker-id/message",
      payload: { content: "look", grantedRemoteIds: ["srv-a"] },
    });

    // Written before the block is built, so what the agent is told is the list
    // now in force — not the one it replaced.
    const delivered = sendUserMessage.mock.calls[0][1] as string;
    expect(delivered).toMatch(/^look\n\n<vremotes names="ubuntu-1">/);
  });

  it("leaves the grants alone when the sender has no opinion", async () => {
    // Commander, workflow and project-chat senders omit the field; their
    // messages must not revoke what the composer set.
    const { sendUserMessage, grantRemote } = makeApp();
    await app.register(agentSessionRoutes);
    await app.inject({
      method: "POST", url: "/api/path/agent-sessions/new",
      payload: { path: "/repo", sessionId: "worker-id" },
    });
    grantRemote("worker-id", "srv-a", "ubuntu-1", "exec");

    await app.inject({
      method: "POST", url: "/api/agent-sessions/worker-id/message", payload: { content: "look" },
    });
    expect(sendUserMessage.mock.calls[0][1] as string).toContain("ubuntu-1");
  });

  it("revokes when the message asserts an empty list", async () => {
    const { sendUserMessage, grantRemote } = makeApp();
    await app.register(agentSessionRoutes);
    await app.inject({
      method: "POST", url: "/api/path/agent-sessions/new",
      payload: { path: "/repo", sessionId: "worker-id" },
    });
    grantRemote("worker-id", "srv-a", "ubuntu-1", "exec");

    await app.inject({
      method: "POST", url: "/api/agent-sessions/worker-id/message",
      payload: { content: "look", grantedRemoteIds: [] },
    });
    expect(sendUserMessage.mock.calls[0][1]).toBe("look");
  });

  it("will not touch the grants of a session that is not the caller's", async () => {
    // An empty list passes id validation trivially, so without an ownership
    // gate BEFORE the write, knowing a session id would be enough to clear
    // someone else's access — the 404 that follows cannot take it back.
    const { sendUserMessage, grantRemote, grantsOf, projects } = makeApp(true);
    projects.set("path:/repo", { id: "path:/repo", path: "/repo", user_id: "someone-else" });
    await app.register(agentSessionRoutes);
    grantRemote("worker-id", "srv-a", "ubuntu-1", "exec");

    const res = await app.inject({
      method: "POST", url: "/api/agent-sessions/worker-id/message",
      payload: { content: "look", grantedRemoteIds: [] },
    });
    expect(res.statusCode).toBe(404);
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(await grantsOf("worker-id")).toEqual(["srv-a"]);
  });

  it("refuses a machine above its ceiling and delivers nothing", async () => {
    const { sendUserMessage, knownRemote } = makeApp();
    await app.register(agentSessionRoutes);
    await app.inject({
      method: "POST", url: "/api/path/agent-sessions/new",
      payload: { path: "/repo", sessionId: "worker-id" },
    });
    knownRemote("srv-off", "dormant", "off");

    const res = await app.inject({
      method: "POST", url: "/api/agent-sessions/worker-id/message",
      payload: { content: "look", grantedRemoteIds: ["srv-off"] },
    });
    expect(res.statusCode).toBe(400);
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it("appends the session's cross-remote grants to every delivered message", async () => {
    const { sendUserMessage, grantRemote } = makeApp();
    await app.register(agentSessionRoutes);
    await app.inject({
      method: "POST", url: "/api/path/agent-sessions/new",
      payload: { path: "/repo", sessionId: "worker-id" },
    });

    await app.inject({ method: "POST", url: "/api/agent-sessions/worker-id/message", payload: { content: "first" } });
    expect(sendUserMessage.mock.calls[0][1]).toBe("first");

    // Granted mid-session: the next message carries the block, with no
    // restart and no re-mint.
    grantRemote("worker-id", "srv-a", "ubuntu-1", "exec");
    await app.inject({ method: "POST", url: "/api/agent-sessions/worker-id/message", payload: { content: "second" } });
    const delivered = sendUserMessage.mock.calls[1][1] as string;
    expect(delivered).toMatch(/^second\n\n<vremotes names="ubuntu-1">/);
    expect(delivered).toContain("ubuntu-1 (id: srv-a, exec)");
  });

  it("keys delivery idempotency on the user's text, so a grant edit between retries still replays", async () => {
    const { sendUserMessage, grantRemote } = makeApp();
    await app.register(agentSessionRoutes);
    await app.inject({
      method: "POST", url: "/api/path/agent-sessions/new",
      payload: { path: "/repo", sessionId: "worker-id" },
    });

    const first = await app.inject({ method: "POST", url: "/api/agent-sessions/worker-id/message",
      payload: { content: "One", idempotencyKey: "delivery-1" } });
    grantRemote("worker-id", "srv-a", "ubuntu-1", "exec");
    const replay = await app.inject({ method: "POST", url: "/api/agent-sessions/worker-id/message",
      payload: { content: "One", idempotencyKey: "delivery-1" } });

    expect(first.statusCode).toBe(200);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ replayed: true });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("tells the agent about tasks created from its proposals once, on the next delivered message", async () => {
    const { sendUserMessage, proposeTask, projects } = makeApp();
    await app.register(agentSessionRoutes);
    await app.inject({
      method: "POST", url: "/api/path/agent-sessions/new",
      payload: { path: "/repo", sessionId: "worker-id" },
    });
    // The fake rows name a project the caller can see.
    const [project] = projects.values();
    projects.set("path-project", { ...project, id: "path-project" });
    proposeTask("worker-id", "task-1", "Goal");

    await app.inject({ method: "POST", url: "/api/agent-sessions/worker-id/message", payload: { content: "next" } });
    expect(sendUserMessage.mock.calls[0][1]).toMatch(/^next\n\n<vtasks-created [^>]*>\n<task id="task-1" title="Goal" \/>/);

    await app.inject({ method: "POST", url: "/api/agent-sessions/worker-id/message", payload: { content: "again" } });
    expect(sendUserMessage.mock.calls[1][1]).toBe("again");
  });

  it("keeps the task note for the next message when delivery fails", async () => {
    const { sendUserMessage, proposeTask, projects } = makeApp();
    await app.register(agentSessionRoutes);
    await app.inject({
      method: "POST", url: "/api/path/agent-sessions/new",
      payload: { path: "/repo", sessionId: "worker-id" },
    });
    const [project] = projects.values();
    projects.set("path-project", { ...project, id: "path-project" });
    proposeTask("worker-id", "task-1", "Goal");

    sendUserMessage.mockResolvedValueOnce(false);
    const failed = await app.inject({ method: "POST", url: "/api/agent-sessions/worker-id/message", payload: { content: "lost" } });
    expect(failed.statusCode).toBe(404);

    await app.inject({ method: "POST", url: "/api/agent-sessions/worker-id/message", payload: { content: "retry" } });
    expect(sendUserMessage.mock.calls[1][1]).toContain('<task id="task-1" title="Goal" />');
  });

  it("does not spend the task note on a replay, which delivers nothing new", async () => {
    const { sendUserMessage, proposeTask, projects } = makeApp();
    await app.register(agentSessionRoutes);
    await app.inject({
      method: "POST", url: "/api/path/agent-sessions/new",
      payload: { path: "/repo", sessionId: "worker-id" },
    });
    const [project] = projects.values();
    projects.set("path-project", { ...project, id: "path-project" });

    await app.inject({ method: "POST", url: "/api/agent-sessions/worker-id/message",
      payload: { content: "One", idempotencyKey: "delivery-1" } });
    proposeTask("worker-id", "task-1", "Goal");
    const replay = await app.inject({ method: "POST", url: "/api/agent-sessions/worker-id/message",
      payload: { content: "One", idempotencyKey: "delivery-1" } });
    expect(replay.json()).toMatchObject({ replayed: true });

    await app.inject({ method: "POST", url: "/api/agent-sessions/worker-id/message", payload: { content: "Two" } });
    expect(sendUserMessage).toHaveBeenCalledTimes(2);
    expect(sendUserMessage.mock.calls[1][1]).toContain('<task id="task-1" title="Goal" />');
  });

  it("discards a newly-created session only while it is still empty", async () => {
    const { deleteSession } = makeApp();
    await app.register(agentSessionRoutes);
    await app.inject({
      method: "POST", url: "/api/path/agent-sessions/new",
      payload: { path: "/repo", sessionId: "worker-id" },
    });

    const discarded = await app.inject({
      method: "POST", url: "/api/agent-sessions/worker-id/discard-if-empty",
    });

    expect(discarded.statusCode).toBe(200);
    expect(discarded.json()).toEqual({ success: true, discarded: true });
    expect(deleteSession).toHaveBeenCalledWith("worker-id");
  });

  it("retains a session that already has an entry", async () => {
    const { appendMessage, deleteSession } = makeApp();
    await app.register(agentSessionRoutes);
    await app.inject({
      method: "POST", url: "/api/path/agent-sessions/new",
      payload: { path: "/repo", sessionId: "worker-id" },
    });
    appendMessage();

    const discarded = await app.inject({
      method: "POST", url: "/api/agent-sessions/worker-id/discard-if-empty",
    });

    expect(discarded.statusCode).toBe(409);
    expect(deleteSession).not.toHaveBeenCalled();
  });

  it("serializes empty-session discard behind an in-flight message", async () => {
    const { appendMessage, deleteSession, sendUserMessage } = makeApp();
    await app.register(agentSessionRoutes);
    await app.inject({
      method: "POST", url: "/api/path/agent-sessions/new",
      payload: { path: "/repo", sessionId: "worker-id" },
    });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    sendUserMessage.mockImplementationOnce(async () => {
      await blocked;
      appendMessage();
      return true;
    });

    const delivery = app.inject({
      method: "POST", url: "/api/agent-sessions/worker-id/message",
      payload: { content: "Implement", idempotencyKey: "delivery-race" },
    });
    await vi.waitFor(() => expect(sendUserMessage).toHaveBeenCalledTimes(1));
    const discard = app.inject({
      method: "POST", url: "/api/agent-sessions/worker-id/discard-if-empty",
    });
    release();

    expect((await delivery).statusCode).toBe(200);
    expect((await discard).statusCode).toBe(409);
    expect(deleteSession).not.toHaveBeenCalled();
  });
});
