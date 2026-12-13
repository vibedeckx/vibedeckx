import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createProjectChatTools,
  createRemoteProjectSessionReader,
  projectChatPublicOperationContent,
  type RemoteProjectSessionReader,
} from "./project-chat-tools.js";
import { createSqliteStorage } from "./storage/sqlite.js";
import { projectChatAiTools } from "./project-chat-manager.js";
import type { Storage } from "./storage/types.js";
import { RetentionHoldSync, applyTaskChange, taskHoldSource } from "./retention-holds.js";
import type { ProxyResult } from "./utils/remote-proxy.js";

describe("createProjectChatTools", () => {
  let dir: string;
  let storage: Storage;
  let remote: RemoteProjectSessionReader;
  const localMessages = vi.fn<(sessionId: string) => Promise<unknown[]>>();
  const localAlive = vi.fn<(sessionId: string) => boolean>();
  const createAgentSession = vi.fn(async ({ sessionId }: { sessionId: string }) => ({ sessionId }));
  const sendAgentInstruction = vi.fn(async () => true);
  const runScheduleNow = vi.fn(async () => ({ runId: "run-1", skipped: false } as const));
  // The machine project-1 lives on: the hub runs no project itself, so every
  // workspace and session these tools act on is on a linked machine.
  let srv: string;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-project-chat-tools-"));
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    await storage.projects.create({ id: "project-1", name: "One", path: "/secret/project-one" }, "user-1");
    await storage.projects.create({ id: "project-2", name: "Two", path: "/secret/project-two" }, "user-1");
    await storage.projectChatThreads.create({
      id: "thread-1", project_id: "project-1", user_id: "user-1", title: "Commander",
    });
    remote = {
      getMapping: vi.fn(async () => undefined),
      getDetail: vi.fn(async () => undefined),
    };
    srv = await linkedRemoteServer();
    localMessages.mockReset();
    localAlive.mockReset();
    createAgentSession.mockClear();
    sendAgentInstruction.mockClear();
    runScheduleNow.mockClear();
  });

  afterEach(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function tools(overrides: { projectId?: string; threadId?: string; userId?: string } = {}) {
    return createProjectChatTools({
      projectId: overrides.projectId ?? "project-1",
      threadId: overrides.threadId ?? "thread-1",
      userId: overrides.userId ?? "user-1",
      storage,
      agentSessionManager: { loadMessages: localMessages, getSessionProcessAlive: localAlive },
      remoteSessions: remote,
      mutationServices: { createAgentSession, sendAgentInstruction, runScheduleNow },
    });
  }

  async function linkedRemoteServer(): Promise<string> {
    const server = await storage.remoteServers.create({ name: `worker-${randomSuffix()}` }, "user-1");
    await storage.projectRemotes.add({
      project_id: "project-1", remote_server_id: server.id, remote_path: "/repo",
    });
    return server.id;
  }

  /** A session on project-1's machine, as the hub's mapping reader reports it. */
  function mappedSession(id: string, projectId = "project-1") {
    return { id, projectId, remoteServerId: srv, remoteSessionId: `worker-${id}`, branch: "dev" };
  }

  function randomSuffix(): string {
    return Math.random().toString(36).slice(2);
  }


  it("authorizes the bound project, user, and thread before exposing tools", async () => {
    await expect(tools({ projectId: "project-2" })).rejects.toThrow("Project Chat thread not found");
    await expect(tools({ userId: "user-2" })).rejects.toThrow("Project not found");
    await storage.projectChatThreads.create({
      id: "local-foreign-thread", project_id: "project-1", user_id: "local", title: null,
    });
    await expect(tools({ threadId: "local-foreign-thread", userId: "local" }))
      .rejects.toThrow("Project not found");
    expect(createAgentSession).not.toHaveBeenCalled();
  });

  it("revokes local workspace tools when the project owner changes", async () => {
    await storage.projects.create({ id: "local-project", name: "Local", path: "/tmp/local" });
    await storage.projectChatThreads.create({
      id: "local-thread", project_id: "local-project", user_id: "local", title: null,
    });
    await storage.searchCache.applyCatalogSnapshot("local-project", "local", {
      workspaces: [{ branch: "main" }], sessions: [],
    });
    const surface = await tools({
      projectId: "local-project", threadId: "local-thread", userId: "local",
    });
    const database = new Database(path.join(dir, "test.sqlite"));
    database.prepare("UPDATE projects SET user_id = ? WHERE id = ?")
      .run("authenticated-user", "local-project");
    database.close();

    await expect(surface.list_workspaces.execute({}))
      .rejects.toThrow("Project Chat scope is no longer authorized");
    expect(await storage.projectChatContextRefs.listByThread(
      "local-thread", "local-project", "local", 20,
    )).toEqual([]);
  });

  it("revokes every read tool before reading or touching Context when project ownership changes", async () => {
    await storage.tasks.create({ id: "revoked-task", project_id: "project-1", title: "Private" });
    await storage.agentSessions.create({ id: "revoked-session", project_id: "project-1", branch: "main" });
    await storage.scheduledTasks.create({
      id: "revoked-schedule", project_id: "project-1", name: "Private schedule",
      cron_expr: "0 * * * *", timezone: "UTC", run_type: "command", content: "true",
      cwd_mode: "project",
    });
    await storage.scheduledTaskRuns.create({
      id: "revoked-run", schedule_id: "revoked-schedule", status: "completed",
    });
    await storage.searchCache.applyCatalogSnapshot("project-1", srv, {
      workspaces: [{ branch: "main" }], sessions: [],
    });
    const surface = await tools();
    const database = new Database(path.join(dir, "test.sqlite"));
    database.prepare("UPDATE projects SET user_id = ? WHERE id = ?")
      .run("new-owner", "project-1");
    database.close();

    const reads = [
      () => surface.get_project_summary.execute({}),
      () => surface.list_tasks.execute({}),
      () => surface.get_task.execute({ taskId: "revoked-task" }),
      () => surface.list_workspaces.execute({}),
      () => surface.list_agent_sessions.execute({}),
      () => surface.list_starred_sessions.execute({}),
      () => surface.get_agent_session.execute({ sessionId: "revoked-session" }),
      () => surface.list_schedules.execute({}),
      () => surface.list_schedule_runs.execute({}),
      () => surface.get_schedule_run.execute({ runId: "revoked-run" }),
    ];
    for (const read of reads) {
      await expect(read()).rejects.toThrow("Project Chat scope is no longer authorized");
    }
    expect(await storage.projectChatContextRefs.listByThread(
      "thread-1", "project-1", "user-1", 20,
    )).toEqual([]);
  });

  it.each([
    ["remote execution timed out", "timeout"],
    ["remote server is offline", "remote_offline"],
    ["Schedule is no longer authorized", "deleted_target"],
    ["executor failed", "failed"],
  ] as const)("publishes a structured %s failure code instead of requiring prose parsing", (error, code) => {
    const content = projectChatPublicOperationContent({
      version: 1, kind: "schedule_run", operationId: "operation-1", status: "failed",
      scheduleId: "schedule-1", runId: "run-1",
    }, error);

    expect(JSON.parse(content)).toMatchObject({
      version: 1, kind: "schedule_run", operationId: "operation-1", status: "failed",
      failure: { code },
    });
  });

  it.each([
    [{ version: 1, kind: "task_create", operationId: "op-task-create", status: "completed", taskId: "task-1", title: "Create", description: "private description", taskStatus: "done", priority: "urgent", assignedBranch: "private-branch" },
      { version: 1, kind: "task_create", operationId: "op-task-create", status: "completed", taskId: "task-1", title: "Create" }],
    [{ version: 1, kind: "task_update", operationId: "op-task-update", status: "completed", taskId: "task-2", title: "Update", patch: { description: "private patch" }, before: { title: "Before", description: "private before", status: "todo", priority: "low", assignedBranch: null } },
      { version: 1, kind: "task_update", operationId: "op-task-update", status: "completed", taskId: "task-2", title: "Update" }],
    [{ version: 1, kind: "agent_session_create", operationId: "op-session", status: "running", sessionId: "front-session", workerSessionId: "private-worker", workspaceId: "private-workspace", target: "remote-label", branch: "feature", instruction: "bounded instruction", permissionMode: "edit", agentType: "codex", model: "private-model", initialInstructionDelivery: "confirmed", selectedWorkspaceId: "private-selection", claimToken: "private-claim" },
      { version: 1, kind: "agent_session_create", operationId: "op-session", status: "running", sessionId: "front-session", target: "remote-label", branch: "feature", instruction: "bounded instruction", sessionAvailable: true }],
    [{ version: 1, kind: "agent_instruction", operationId: "op-instruction", status: "completed", sessionId: "front-session", instruction: "Continue", target: { remoteServerId: "private-server", remoteSessionId: "private-remote-session" }, delivery: "confirmed" },
      { version: 1, kind: "agent_instruction", operationId: "op-instruction", status: "completed", sessionId: "front-session", instruction: "Continue" }],
    [{ version: 1, kind: "schedule_run", operationId: "op-run", status: "failed", scheduleId: "schedule-1", runId: "run-1", contextConfirmed: true, skipped: false },
      { version: 1, kind: "schedule_run", operationId: "op-run", status: "failed", scheduleId: "schedule-1", runId: "run-1", runAvailable: true, failure: { code: "failed", message: "Operation failed. Review the target and try again." } }],
    [{ version: 1, kind: "workspace_selection", operationId: "op-selection", status: "pending", requestId: "request-1", candidates: [{ id: "public-selector", target: "machine-1", branch: "dev" }] },
      { version: 1, kind: "workspace_selection", operationId: "op-selection", status: "pending", requestId: "request-1", candidates: [{ id: "public-selector", target: "machine-1", branch: "dev" }] }],
  ] as const)("constructs an allowlisted public DTO for %#", (internal, expected) => {
    expect(JSON.parse(projectChatPublicOperationContent(internal as never))).toEqual(expected);
  });

  it("publishes a bounded actionable failure message while redacting common secret forms", () => {
    const secret = "super-private-token";
    const content = projectChatPublicOperationContent({
      version: 1, kind: "schedule_run", operationId: "operation-1", status: "failed",
      scheduleId: "schedule-1", runId: "run-1", contextConfirmed: false,
    }, `Remote rejected Authorization: Bearer ${secret}; api_key=${secret}; token=${secret} ${"x".repeat(800)}`);
    const failure = JSON.parse(content).failure;

    expect(failure.code).toBe("failed");
    expect(failure.message).toBe("Operation failed. Review the target and try again.");
    expect(failure.message).not.toContain(secret);
    expect(failure.message.length).toBeLessThanOrEqual(512);
  });

  it("exposes only the five V1 mutations and workspace resolution alongside read tools", async () => {
    const surface = await tools();
    expect(Object.keys(surface).sort()).toEqual([
      "create_agent_session", "create_task", "get_agent_session", "get_project_summary", "get_schedule_run", "get_task",
      "list_agent_sessions", "list_schedule_runs", "list_schedules", "list_starred_sessions", "list_tasks",
          "list_workspaces",
      "run_schedule_now", "search_agent_sessions_content", "select_workspace", "send_agent_instruction", "update_task",
    ]);
    expect(Object.keys(surface).join(" ")).not.toMatch(/delete|stop|git|worktree|schedule_(create|update)|modify_schedule/i);
    for (const entry of Object.values(surface)) {
      expect(entry).toEqual(expect.objectContaining({ description: expect.any(String), execute: expect.any(Function) }));
    }
  });

  it("strictly validates bounded mutation inputs without accepting projectId", async () => {
    const surface = await tools();
    const mutationNames = [
      "create_task", "update_task", "create_agent_session", "send_agent_instruction",
      "run_schedule_now", "select_workspace",
    ] as const;
    for (const name of mutationNames) {
      expect(() => surface[name].inputSchema.parse({ projectId: "project-2" })).toThrow();
    }
    expect(surface.create_task.inputSchema.parse({ title: "Ship it" })).toEqual({ title: "Ship it" });
    expect(() => surface.create_task.inputSchema.parse({ title: "x".repeat(513) })).toThrow();
    expect(() => surface.send_agent_instruction.inputSchema.parse({
      sessionId: "s1", instruction: "x".repeat(8_001),
    })).toThrow();
    expect(() => surface.update_task.inputSchema.parse({ taskId: "t1" })).toThrow();
  });

  it("rejects foreign mutation targets before service, operation, or context side effects", async () => {
    await storage.tasks.create({ id: "foreign-task", project_id: "project-2", title: "Foreign" });
    vi.mocked(remote.getMapping).mockImplementation(async (id) =>
      id === "foreign-session" ? mappedSession(id, "project-2") : undefined);
    await storage.scheduledTasks.create({
      id: "foreign-schedule", project_id: "project-2", name: "Foreign", cron_expr: "0 * * * *",
      timezone: "UTC", run_type: "command", content: "true", cwd_mode: "project", target: "local",
    });
    const createOperation = vi.spyOn(storage.projectChatOperations, "create");
    const touch = vi.spyOn(storage.projectChatContextRefs, "touchMany");
    const surface = await tools();

    await expect(surface.update_task.execute({ taskId: "foreign-task", title: "No" }))
      .rejects.toThrow("Object is not part of this project");
    await expect(surface.send_agent_instruction.execute({ sessionId: "foreign-session", instruction: "No" }))
      .rejects.toThrow("Object is not part of this project");
    await expect(surface.run_schedule_now.execute({ scheduleId: "foreign-schedule" }))
      .rejects.toThrow("Object is not part of this project");
    await expect(surface.create_agent_session.execute({
      workspaceId: JSON.stringify([srv, "secret"]), instruction: "No",
    })).rejects.toThrow("Workspace is no longer available");

    expect(createOperation).not.toHaveBeenCalled();
    expect(touch).not.toHaveBeenCalled();
    expect(createAgentSession).not.toHaveBeenCalled();
    expect(sendAgentInstruction).not.toHaveBeenCalled();
    expect(runScheduleNow).not.toHaveBeenCalled();
  });

  it("creates and updates tasks with context and public operation audit records", async () => {
    const surface = await tools();
    const created = await surface.create_task.execute({ title: "New task", priority: "urgent" });
    expect(created).toMatchObject({ ok: true, status: "completed", taskId: expect.any(String) });
    const taskId = created.taskId as string;
    await expect(surface.update_task.execute({ taskId, status: "in_progress" }))
      .resolves.toMatchObject({ ok: true, status: "completed", taskId });
    await expect(storage.tasks.getById(taskId)).resolves.toMatchObject({
      project_id: "project-1", title: "New task", priority: "urgent", status: "in_progress",
    });
    expect(await storage.projectChatContextRefs.listByThread("thread-1", "project-1", "user-1"))
      .toContainEqual(expect.objectContaining({ entity_type: "task", entity_id: taskId }));
    const messages = await storage.projectChatMessages.listByThread("thread-1", "project-1", "user-1");
    expect(messages.filter(({ type }) => type === "operation")).toHaveLength(2);
    for (const message of messages.filter(({ type }) => type === "operation")) {
      expect(JSON.parse(message.content)).toMatchObject({ version: 1, status: "completed" });
    }
  });

  it("re-acquires a proposed task's hold when it reopens one, and leaves it closed when it can't", async () => {
    // Completed and released, then reopened from Project Chat: same contract as
    // the task routes.
    const serverId = await linkedRemoteServer();
    await storage.remoteSessionMappings.upsert("remote-s1", "project-1", serverId, "worker-s1", "feat");
    await storage.tasks.create({
      id: "proposed", project_id: "project-1", title: "Follow-up", description: "x", status: "done",
      source: { session_id: "remote-s1", tool_use_id: "toolu_1", item_index: 0 },
    });
    const pushed: unknown[] = [];
    let answer: ProxyResult = { ok: false, status: 0, data: {} };
    const holds = new RetentionHoldSync({
      storage, remoteSessionMap: new Map(), sources: [taskHoldSource(storage)],
      proxy: async (_server, _method, _path, body) => { pushed.push(body); return answer; },
    });
    const surface = await createProjectChatTools({
      projectId: "project-1", threadId: "thread-1", userId: "user-1", storage,
      agentSessionManager: { loadMessages: localMessages, getSessionProcessAlive: localAlive },
      remoteSessions: remote,
      mutationServices: { createAgentSession, sendAgentInstruction, runScheduleNow },
      applyTaskChange: (taskId, apply, revert) => applyTaskChange({ storage, retentionHolds: holds }, taskId, apply, revert),
    });

    await expect(surface.update_task.execute({ taskId: "proposed", status: "todo" }))
      .resolves.toMatchObject({ ok: false, status: "failed" });
    expect((await storage.tasks.getById("proposed"))?.status).toBe("done");

    answer = { ok: true, status: 200, data: {} };
    await expect(surface.update_task.execute({ taskId: "proposed", status: "todo" }))
      .resolves.toMatchObject({ ok: true, status: "completed" });
    expect(pushed.at(-1)).toEqual({ holds: [{ kind: "task", id: "proposed" }] });
  });

  it("revalidates assigned task branches against current authorized workspaces and allows null clears", async () => {
    const serverId = await linkedRemoteServer();
    await storage.searchCache.applyCatalogSnapshot("project-1", srv, {
      workspaces: [{ branch: "dev" }], sessions: [],
    });
    await storage.searchCache.applyCatalogSnapshot("project-1", serverId, {
      workspaces: [{ branch: "dev" }], sessions: [],
    });
    const surface = await tools();
    const valid = await surface.create_task.execute({ title: "Assigned", assignedBranch: "dev" });
    expect(valid).toMatchObject({ ok: true });
    const taskId = valid.taskId as string;
    expect((await storage.tasks.getById(taskId))?.assigned_branch).toBe("dev");

    await storage.searchCache.applyCatalogSnapshot("project-1", srv, { workspaces: [], sessions: [] }, 2);
    await storage.searchCache.applyCatalogSnapshot("project-1", serverId, { workspaces: [], sessions: [] }, 2);
    const createOperation = vi.spyOn(storage.projectChatOperations, "create");
    await expect(surface.create_task.execute({ title: "Stale", assignedBranch: "dev" }))
      .rejects.toThrow(/workspace|branch/i);
    expect(createOperation).not.toHaveBeenCalled();
    await expect(surface.update_task.execute({ taskId, assignedBranch: "dev" }))
      .rejects.toThrow(/workspace|branch/i);
    expect(createOperation).not.toHaveBeenCalled();
    await expect(surface.update_task.execute({ taskId, assignedBranch: null }))
      .resolves.toMatchObject({ ok: true });
    expect((await storage.tasks.getById(taskId))?.assigned_branch).toBeNull();
  });

  it("requires explicit workspace selection even with one candidate and persists the request", async () => {
    await storage.searchCache.applyCatalogSnapshot("project-1", srv, {
      workspaces: [{ branch: "dev" }], sessions: [],
    });
    const result = await (await tools()).create_agent_session.execute({ instruction: "Implement it" });

    expect(result).toMatchObject({
      ok: false, status: "workspace_selection_required", requestId: expect.any(String),
      candidates: [{ id: JSON.stringify([srv, "dev"]), target: srv, branch: "dev" }],
    });
    expect(createAgentSession).not.toHaveBeenCalled();
    const messages = await storage.projectChatMessages.listByThread("thread-1", "project-1", "user-1");
    expect(messages.filter(({ type }) => type === "operation")).toEqual([
      expect.objectContaining({ content: expect.stringContaining("workspace_selection") }),
    ]);
  });

  it("resumes persisted workspace selection after a factory restart exactly once", async () => {
    await storage.searchCache.applyCatalogSnapshot("project-1", srv, {
      workspaces: [{ branch: null }, { branch: "dev" }], sessions: [],
    });
    const requested = await (await tools()).create_agent_session.execute({ instruction: "Implement it" });
    const requestId = requested.requestId as string;

    const restartedSurface = await tools();
    const first = await restartedSurface.select_workspace.execute({
      requestId, workspaceId: JSON.stringify([srv, "dev"]),
    });
    const replay = await (await tools()).select_workspace.execute({
      requestId, workspaceId: JSON.stringify([srv, "dev"]),
    });

    expect(first).toMatchObject({ ok: true, status: "running", sessionId: expect.any(String) });
    expect(replay).toEqual(first);
    expect(createAgentSession).toHaveBeenCalledTimes(1);
    expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: first.sessionId, idempotencyKey: expect.any(String), branch: "dev",
    }));
    expect((await storage.projectChatOperations.listByCorrelation(
      "project-1", "agent_session", first.sessionId as string, 10,
    )).map(({ id }) => id)).toEqual([requestId]);
  });

  it("allows one side effect for simultaneous same-workspace selection and rejects a conflicting loser", async () => {
    await storage.searchCache.applyCatalogSnapshot("project-1", srv, {
      workspaces: [{ branch: "dev" }, { branch: "other" }], sessions: [],
    });
    createAgentSession.mockImplementationOnce(async ({ sessionId }) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { sessionId };
    });
    const requested = await (await tools()).create_agent_session.execute({ instruction: "Implement it" });
    const requestId = requested.requestId as string;
    const firstSurface = await tools();
    const secondSurface = await tools();
    const same = await Promise.all([
      firstSurface.select_workspace.execute({ requestId, workspaceId: JSON.stringify([srv, "dev"]) }),
      secondSurface.select_workspace.execute({ requestId, workspaceId: JSON.stringify([srv, "dev"]) }),
    ]);
    expect(same[0]).toEqual(same[1]);
    expect(createAgentSession).toHaveBeenCalledTimes(1);

    const another = await (await tools()).create_agent_session.execute({ instruction: "Again" });
    const results = await Promise.allSettled([
      (await tools()).select_workspace.execute({ requestId: another.requestId as string, workspaceId: JSON.stringify([srv, "dev"]) }),
      (await tools()).select_workspace.execute({ requestId: another.requestId as string, workspaceId: JSON.stringify([srv, "other"]) }),
    ]);
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(results.filter(({ status }) => status === "rejected")).toHaveLength(1);
    expect(String((results.find(({ status }) => status === "rejected") as PromiseRejectedResult).reason))
      .toMatch(/already resolved/);
    expect(createAgentSession).toHaveBeenCalledTimes(2);
  });

  it("returns an explicit retryable response while workspace selection is still resolving", async () => {
    await storage.searchCache.applyCatalogSnapshot("project-1", srv, {
      workspaces: [{ branch: "dev" }], sessions: [],
    });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    createAgentSession.mockImplementationOnce(async ({ sessionId }) => {
      await blocked;
      return { sessionId };
    });
    const requested = await (await tools()).create_agent_session.execute({ instruction: "Implement it" });
    const input = {
      requestId: requested.requestId as string, workspaceId: JSON.stringify([srv, "dev"]),
    };
    const first = (await tools()).select_workspace.execute(input);
    await vi.waitFor(() => expect(createAgentSession).toHaveBeenCalledTimes(1));

    const retry = await (await tools()).select_workspace.execute(input);
    expect(retry).toMatchObject({
      ok: false, status: "resolving", retryable: true,
      error: "Workspace selection resolution is still in progress",
    });
    release();
    await expect(first).resolves.toMatchObject({ ok: true, status: "running" });
  });

  it("rejects stale and foreign workspace selections before creating a session", async () => {
    await storage.searchCache.applyCatalogSnapshot("project-1", srv, {
      workspaces: [{ branch: "dev" }], sessions: [],
    }, 1);
    const requested = await (await tools()).create_agent_session.execute({ instruction: "Implement it" });
    await storage.searchCache.applyCatalogSnapshot("project-1", srv, { workspaces: [], sessions: [] }, 2);

    await expect((await tools()).select_workspace.execute({
      requestId: requested.requestId as string, workspaceId: JSON.stringify([srv, "dev"]),
    })).rejects.toThrow("Workspace is no longer available");
    await storage.projectChatThreads.create({
      id: "thread-2", project_id: "project-2", user_id: "user-1", title: null,
    });
    await expect((await tools({ projectId: "project-2", threadId: "thread-2" })).select_workspace.execute({
      requestId: requested.requestId as string, workspaceId: JSON.stringify([srv, "dev"]),
    })).rejects.toThrow("Workspace selection request not found");
    expect(createAgentSession).not.toHaveBeenCalled();
  });

  it("does not treat a preallocated session as proof that initial instruction delivery succeeded", async () => {
    await storage.searchCache.applyCatalogSnapshot("project-1", srv, {
      workspaces: [{ branch: "dev" }], sessions: [],
    });
    createAgentSession.mockImplementationOnce(async ({ sessionId }) => {
      await storage.agentSessions.create({ id: sessionId, project_id: "project-1", branch: "dev" });
      throw new Error("crash after spawn");
    });
    const requested = await (await tools()).create_agent_session.execute({ instruction: "Implement it" });

    const resolved = await (await tools()).select_workspace.execute({
      requestId: requested.requestId as string, workspaceId: JSON.stringify([srv, "dev"]),
    });
    expect(resolved).toMatchObject({ ok: false, status: "pending", sessionId: expect.any(String) });
    expect(createAgentSession).toHaveBeenCalledTimes(1);
    expect(await storage.agentSessions.getById(resolved.sessionId as string))
      .toMatchObject({ project_id: "project-1", branch: "dev" });
  });

  it("keeps direct explicit creation pending when spawn succeeded but delivery confirmation failed", async () => {
    await storage.searchCache.applyCatalogSnapshot("project-1", srv, {
      workspaces: [{ branch: "dev" }], sessions: [],
    });
    createAgentSession.mockImplementationOnce(async ({ sessionId }) => {
      await storage.agentSessions.create({ id: sessionId, project_id: "project-1", branch: "dev" });
      throw new Error("crash after spawn");
    });

    const result = await (await tools()).create_agent_session.execute({
      workspaceId: JSON.stringify([srv, "dev"]), instruction: "Implement it",
    });
    expect(result).toMatchObject({ ok: false, status: "pending", sessionId: expect.any(String) });
    expect(createAgentSession).toHaveBeenCalledTimes(1);
  });

  it("preallocates canonical remote handles without decoding synthetic ids", async () => {
    const serverId = await linkedRemoteServer();
    await storage.searchCache.applyCatalogSnapshot("project-1", serverId, {
      workspaces: [{ branch: "dev" }], sessions: [],
    });

    const result = await (await tools()).create_agent_session.execute({
      workspaceId: JSON.stringify([serverId, "dev"]), instruction: "Implement remotely",
    });

    expect(result).toMatchObject({ ok: true, status: "running", sessionId: expect.stringMatching(/^remote-/) });
    expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: result.sessionId,
      workerSessionId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
      target: serverId, branch: "dev",
    }));
    expect(createAgentSession.mock.calls.at(-1)?.[0].workerSessionId).not.toBe(result.sessionId);
  });

  it("uses explicit session and schedule identities and returns bounded structured failures", async () => {
    await storage.searchCache.applyCatalogSnapshot("project-1", srv, {
      workspaces: [{ branch: "dev" }], sessions: [],
    });
    vi.mocked(remote.getMapping).mockImplementation(async (id) =>
      id === "local-session" ? mappedSession(id) : undefined);
    await storage.scheduledTasks.create({
      id: "schedule-1", project_id: "project-1", name: "Run", cron_expr: "0 * * * *",
      timezone: "UTC", run_type: "command", content: "true", cwd_mode: "project", target: "local",
    });
    const surface = await tools();
    await expect(surface.create_agent_session.execute({
      workspaceId: JSON.stringify([srv, "dev"]), instruction: "Implement it", model: "bounded-model",
    })).resolves.toMatchObject({ ok: true, sessionId: expect.any(String) });
    expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: expect.any(String), idempotencyKey: expect.any(String), target: srv, branch: "dev",
      instruction: "Implement it", model: "bounded-model",
    }));
    await expect(surface.send_agent_instruction.execute({ sessionId: "local-session", instruction: "Continue" }))
      .resolves.toMatchObject({ ok: true, sessionId: "local-session" });

    runScheduleNow.mockImplementationOnce(async () => ({ error: `failed-${"x".repeat(2_000)}` }));
    const failed = await surface.run_schedule_now.execute({ scheduleId: "schedule-1" });
    expect(failed).toMatchObject({ ok: false, status: "failed", error: expect.any(String) });
    expect((failed.error as string).length).toBeLessThanOrEqual(513);
    expect(JSON.stringify(failed)).not.toContain("x".repeat(600));
  });

  it("sanitizes mutation failures before returning or persisting a tool result", async () => {
    await storage.scheduledTasks.create({
      id: "schedule-secret-error", project_id: "project-1", name: "Run", cron_expr: "0 * * * *",
      timezone: "UTC", run_type: "command", content: "true", cwd_mode: "project", target: "local",
    });
    const secret = "tool-secret-456";
    const internalUrl = `https://runner.internal/start?token=${secret}&api_key=other-secret`;
    runScheduleNow.mockImplementationOnce(async () => ({
      error: `Runner unavailable; verify its connection. Authorization=Bearer ${secret} ${internalUrl}`,
    }));

    const failed = await (await tools()).run_schedule_now.execute({ scheduleId: "schedule-secret-error" });
    const operation = await storage.projectChatOperations.getById(
      failed.operationId as string, "thread-1", "project-1", "user-1",
    );
    const publicSurfaces = JSON.stringify({ failed, operation });

    expect(publicSurfaces).toContain("Runner unavailable; verify its connection.");
    expect(publicSurfaces).not.toContain(secret);
    expect(publicSurfaces).not.toContain("other-secret");
    expect(publicSurfaces).not.toContain(internalUrl);
    expect(publicSurfaces).not.toMatch(/Authorization[=:]\s*Bearer/i);
    expect(operation?.error?.length).toBeLessThanOrEqual(512);
  });

  it("keeps a started schedule run pending when atomic context confirmation fails", async () => {
    await storage.scheduledTasks.create({
      id: "schedule-context", project_id: "project-1", name: "Run", cron_expr: "0 * * * *",
      timezone: "UTC", run_type: "command", content: "true", cwd_mode: "project",
    });
    runScheduleNow.mockImplementationOnce(async (scheduleId: string, runId: string) => {
      await storage.scheduledTaskRuns.create({ id: runId, schedule_id: scheduleId, status: "running" });
      return { runId, skipped: false } as const;
    });
    vi.spyOn(storage.projectChatContextRefs, "touchMany").mockResolvedValue(undefined);

    const result = await (await tools()).run_schedule_now.execute({ scheduleId: "schedule-context" });

    expect(result).toMatchObject({ ok: false, status: "pending", runId: expect.any(String) });
    expect(await storage.projectChatOperations.getById(
      result.operationId as string, "thread-1", "project-1", "user-1",
    )).toMatchObject({ status: "pending", payload: { contextConfirmed: false } });
  });

  it.each(["foreign", "wrong-schedule", "missing", "valid"] as const)(
    "validates a %s persisted schedule run before adding context",
    async (scenario) => {
      await storage.scheduledTasks.create({
        id: "schedule-validate", project_id: "project-1", name: "Run", cron_expr: "0 * * * *",
        timezone: "UTC", run_type: "command", content: "true", cwd_mode: "project",
      });
      await storage.scheduledTasks.create({
        id: "other-schedule", project_id: scenario === "foreign" ? "project-2" : "project-1",
        name: "Other", cron_expr: "0 * * * *", timezone: "UTC", run_type: "command",
        content: "true", cwd_mode: "project",
      });
      runScheduleNow.mockImplementationOnce(async (_scheduleId: string, runId: string) => {
        if (scenario !== "missing") {
          await storage.scheduledTaskRuns.create({
            id: runId, schedule_id: scenario === "valid" ? "schedule-validate" : "other-schedule", status: "running",
          });
        }
        return { runId, skipped: false } as const;
      });

      const result = await (await tools()).run_schedule_now.execute({ scheduleId: "schedule-validate" });
      const refs = await storage.projectChatContextRefs.listByThread("thread-1", "project-1", "user-1");

      if (scenario === "valid") {
        expect(result).toMatchObject({ ok: true, status: "running" });
        expect(refs.map(({ entity_type }) => entity_type).sort()).toEqual(["schedule", "schedule_run"]);
      } else {
        expect(result).toMatchObject({ ok: false });
        expect(refs).toEqual([]);
      }
    },
  );

  it("revalidates a session target immediately before sending the instruction", async () => {
    // Moved to another project between the first lookup and the send.
    const lookup = vi.mocked(remote.getMapping)
      .mockResolvedValueOnce(mappedSession("local-session"))
      .mockResolvedValueOnce(mappedSession("local-session", "project-2"));

    const result = await (await tools()).send_agent_instruction.execute({
      sessionId: "local-session", instruction: "Continue",
    });

    expect(result).toMatchObject({ ok: false, status: "failed" });
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(sendAgentInstruction).not.toHaveBeenCalled();
  });

  it("keeps an unconfirmed instruction durable and marks only confirmed sends completed", async () => {
    vi.mocked(remote.getMapping).mockImplementation(async (id) =>
      id === "local-session" ? mappedSession(id) : undefined);
    sendAgentInstruction.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const first = await (await tools()).send_agent_instruction.execute({
      sessionId: "local-session", instruction: "Continue safely",
    });
    expect(first).toMatchObject({ ok: false, status: "pending" });
    const pending = (await storage.projectChatOperations.listByCorrelation(
      "project-1", "agent_session", "local-session", 10,
    )).find(({ kind }) => kind === "agent_instruction");
    expect(pending).toMatchObject({ status: "running", payload: { delivery: "pending", instruction: "Continue safely" } });
    expect(sendAgentInstruction).toHaveBeenCalledWith(expect.objectContaining({
      idempotencyKey: pending?.idempotency_key,
    }));

    const second = await (await tools()).send_agent_instruction.execute({
      sessionId: "local-session", instruction: "A distinct command",
    });
    expect(second).toMatchObject({ ok: true, status: "completed" });
    const confirmed = await storage.projectChatOperations.getById(
      second.operationId as string, "thread-1", "project-1", "user-1",
    );
    expect(confirmed).toMatchObject({ status: "completed", payload: { delivery: "confirmed" } });
  });

  it("returns a sanitized project summary and project-scoped bounded task results", async () => {
    await storage.tasks.create({ id: "task-1", project_id: "project-1", title: "Fix auth", description: `safe-${"d".repeat(20_000)}` });
    await storage.tasks.create({ id: "task-2", project_id: "project-2", title: "Foreign", description: "no" });
    const surface = await tools();

    await expect(surface.get_project_summary.execute({})).resolves.toEqual({
      id: "project-1", name: "One", executionTarget: "local",
    });
    const result = await surface.list_tasks.execute({ query: "AUTH" });
    expect(result.items).toEqual([expect.objectContaining({ id: "task-1", title: "Fix auth" })]);
    expect(JSON.stringify(result).length).toBeLessThan(5_000);
    expect(JSON.stringify(result)).not.toContain("Foreign");
    expect(JSON.stringify(await surface.get_project_summary.execute({}))).not.toContain("/secret/");
    await expect(storage.projectChatContextRefs.listByThread("thread-1", "project-1", "user-1"))
      .resolves.toEqual([expect.objectContaining({ entity_type: "task", entity_id: "task-1" })]);
  });

  it("rejects missing and foreign task IDs before touching context", async () => {
    await storage.tasks.create({ id: "foreign-task", project_id: "project-2", title: "Foreign" });
    const touch = vi.spyOn(storage.projectChatContextRefs, "touchMany");
    const surface = await tools();

    await expect(surface.get_task.execute({ taskId: "foreign-task" })).rejects.toThrow("Object is not part of this project");
    await expect(surface.get_task.execute({ taskId: "missing-task" })).rejects.toThrow("Task not found");
    expect(touch).not.toHaveBeenCalled();
  });

  it("lists cached local and remote workspaces within the project and tracks returned branches", async () => {
    await storage.searchCache.applyCatalogSnapshot("project-1", srv, { workspaces: [{ branch: null }, { branch: "dev" }], sessions: [] });
    await storage.searchCache.applyCatalogSnapshot("project-2", "local", { workspaces: [{ branch: "foreign" }], sessions: [] });
    // A legacy hub-local row names no machine: nothing could act on it.
    await storage.searchCache.applyCatalogSnapshot("project-1", "local", { workspaces: [{ branch: "legacy-hub" }], sessions: [] });
    const result = await (await tools()).list_workspaces.execute({});

    expect(result.items).toEqual([
      { id: JSON.stringify([srv, null]), target: srv, branch: null },
      { id: JSON.stringify([srv, "dev"]), target: srv, branch: "dev" },
    ]);
    expect(JSON.stringify(result)).not.toContain("foreign");
    expect(JSON.stringify(result)).not.toContain("legacy-hub");
    expect((await storage.projectChatContextRefs.listByThread("thread-1", "project-1", "user-1"))
      .filter((ref) => ref.entity_type === "workspace")).toHaveLength(2);
  });

  it("reports workspace truncation only when another authorized workspace exists", async () => {
    await storage.searchCache.applyCatalogSnapshot("project-1", srv, {
      workspaces: Array.from({ length: 20 }, (_, index) => ({ branch: `branch-${index}` })),
      sessions: [],
    });
    const surface = await tools();
    await expect(surface.list_workspaces.execute({})).resolves.toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ branch: "branch-19" })]),
      truncated: false,
    });

    await storage.searchCache.applyCatalogSnapshot("project-1", srv, {
      workspaces: Array.from({ length: 21 }, (_, index) => ({ branch: `branch-${index}` })),
      sessions: [],
    }, 2);
    const bounded = await surface.list_workspaces.execute({});
    expect(bounded.items).toHaveLength(20);
    expect(bounded.truncated).toBe(true);
  });

  it("filters a retained remote workspace cache entry after project access is revoked", async () => {
    const serverId = await linkedRemoteServer();
    await storage.searchCache.applyCatalogSnapshot("project-1", serverId, {
      workspaces: [{ branch: "revoked" }], sessions: [],
    });
    const link = await storage.projectRemotes.getByProjectAndServer("project-1", serverId);
    expect(link).toBeDefined();
    await storage.projectRemotes.remove(link!.id);
    const createOperation = vi.spyOn(storage.projectChatOperations, "create");
    const touch = vi.spyOn(storage.projectChatContextRefs, "touchMany");
    const surface = await tools();

    await expect(surface.list_workspaces.execute({})).resolves.toEqual({ items: [], truncated: false });
    await expect(surface.create_task.execute({ title: "No", assignedBranch: "revoked" }))
      .rejects.toThrow("Assigned branch is not an available workspace");

    expect(createOperation).not.toHaveBeenCalled();
    expect(touch).not.toHaveBeenCalled();
  });

  it("lists local and remote starred sessions newest star first, scoped to the project", async () => {
    const serverId = await linkedRemoteServer();
    await storage.agentSessions.create({ id: "starred-local", project_id: "project-1", branch: "dev" });
    await storage.agentSessions.create({ id: "plain-local", project_id: "project-1", branch: "plain" });
    await storage.agentSessions.create({ id: "starred-foreign", project_id: "project-2", branch: "secret" });
    await storage.agentSessions.setFavorited("starred-local", true);
    await storage.agentSessions.setFavorited("starred-foreign", true);
    const localStarredAt = (await storage.agentSessions.getById("starred-local"))!.favorited_at!;
    await storage.remoteSessionMappings.upsert("remote-starred", "project-1", serverId, "worker-starred", "feature", "from_now");
    await storage.remoteSessionMappings.upsert("remote-old-star", "project-1", serverId, "worker-old", "old", "from_now");
    await storage.remoteSessionMappings.upsert("remote-plain", "project-1", serverId, "worker-plain", "other", "from_now");
    await storage.searchCache.applyCatalogSnapshot("project-1", serverId, {
      workspaces: [{ branch: "feature" }, { branch: "old" }, { branch: "other" }],
      sessions: [
        { id: "remote-starred", branch: "feature", title: "Remote starred", lastActiveAt: 1,
          favoritedAt: localStarredAt + 1_000, entryCount: 1, status: "stopped", agentType: "codex" },
        // Starred long ago and idle since: absent from recent activity, still listed here.
        { id: "remote-old-star", branch: "old", title: "Old star", lastActiveAt: 0,
          favoritedAt: localStarredAt - 1_000, entryCount: 1, status: "stopped" },
        { id: "remote-plain", branch: "other", title: "Remote plain", lastActiveAt: 2,
          favoritedAt: null, entryCount: 1, status: "stopped" },
      ],
    });
    const touch = vi.spyOn(storage.projectChatContextRefs, "touchMany");
    const surface = await tools();

    const listed = await surface.list_starred_sessions.execute({});
    expect(listed.truncated).toBe(false);
    expect(listed.items.map((item) => item.id)).toEqual(["remote-starred", "starred-local", "remote-old-star"]);
    expect(listed.items[0]).toMatchObject({
      projectId: "project-1", branch: "feature", title: "Remote starred", status: "stopped",
      target: serverId, agentType: "codex", starredAt: new Date(localStarredAt + 1_000).toISOString(),
    });
    expect(JSON.stringify(listed)).not.toMatch(/starred-foreign|plain-local|remote-plain/);
    expect(touch).toHaveBeenCalledWith("thread-1", "project-1", "user-1", [
      { entityType: "agent_session", entityId: "remote-starred" },
      { entityType: "agent_session", entityId: "starred-local" },
      { entityType: "agent_session", entityId: "remote-old-star" },
    ]);
  });

  it("lists local and remote sessions as one list, most recently active first", async () => {
    const serverId = await linkedRemoteServer();
    await storage.agentSessions.create({ id: "local-session", project_id: "project-1", branch: "dev" });
    await storage.agentSessions.create({ id: "foreign-session", project_id: "project-2", branch: "secret" });
    const localActiveAt = (await storage.agentSessions.getActivityById("local-session"))!.lastActiveAt!;
    await storage.remoteSessionMappings.upsert("remote-new", "project-1", serverId, "worker-new", "remote-dev", "from_now");
    await storage.remoteSessionMappings.upsert("remote-old", "project-1", serverId, "worker-old", "remote-dev", "from_now");
    await storage.searchCache.applyCatalogSnapshot("project-1", serverId, {
      workspaces: [{ branch: "remote-dev" }],
      sessions: [
        { id: "remote-new", branch: "remote-dev", title: "Remote new", lastActiveAt: localActiveAt + 1_000,
          favoritedAt: null, entryCount: 1, status: "stopped", agentType: "codex" },
        { id: "remote-old", branch: "remote-dev", title: "Remote old", lastActiveAt: localActiveAt - 1_000,
          favoritedAt: null, entryCount: 1, status: "stopped" },
      ],
    });
    localMessages.mockResolvedValue([
      { type: "user", content: "old" },
      { type: "assistant", content: `recent-${"x".repeat(20_000)}` },
    ]);
    localAlive.mockReturnValue(false);
    const surface = await tools();

    const listed = await surface.list_agent_sessions.execute({});
    expect(listed).toMatchObject({ truncated: false });
    expect(listed.items.map((item) => item.id)).toEqual(["remote-new", "local-session", "remote-old"]);
    expect(listed.items[0]).toMatchObject({
      branch: "remote-dev", title: "Remote new", status: "stopped", target: serverId, agentType: "codex",
      lastActiveAt: new Date(localActiveAt + 1_000).toISOString(),
    });
    expect(JSON.stringify(listed)).not.toContain("foreign-session");
    const detail = await surface.get_agent_session.execute({ sessionId: "local-session" });
    expect(detail.transcript).toHaveLength(2);
    expect(JSON.stringify(detail).length).toBeLessThan(10_000);
    expect(detail).not.toHaveProperty("permission_mode");
  });

  it("filters sessions by workspace branch and title, and pages past the first window", async () => {
    const serverId = await linkedRemoteServer();
    await storage.agentSessions.create({ id: "local-tutorial", project_id: "project-1", branch: "3000" });
    await storage.agentSessions.updateTitle("local-tutorial", "Local 新手教程 polish");
    await storage.agentSessions.create({ id: "local-main", project_id: "project-1", branch: "" });
    await storage.agentSessions.updateTitle("local-main", "教程 on main");
    const sessions = Array.from({ length: 30 }, (_, index) => ({
      id: `remote-${String(index).padStart(2, "0")}`,
      branch: index % 2 === 0 ? "3000" : "3001",
      title: index % 3 === 0 ? `新手教程 step ${index}` : `Other ${index}`,
      lastActiveAt: 1_000 + index, favoritedAt: null, entryCount: 1, status: "stopped" as const,
    }));
    for (const session of sessions) {
      await storage.remoteSessionMappings.upsert(session.id, "project-1", serverId, `worker-${session.id}`, session.branch, "from_now");
    }
    await storage.searchCache.applyCatalogSnapshot("project-1", serverId, {
      workspaces: [{ branch: "3000" }, { branch: "3001" }], sessions,
    });
    const surface = await tools();

    const first = await surface.list_agent_sessions.execute({});
    expect(first.items).toHaveLength(20);
    expect(first).toMatchObject({ truncated: true, nextOffset: 20 });
    const second = await surface.list_agent_sessions.execute({ offset: first.nextOffset });
    expect(second).toMatchObject({ truncated: false });
    expect(second.nextOffset).toBeUndefined();
    const all = [...first.items, ...second.items].map((item) => item.id);
    expect(new Set(all).size).toBe(32);

    const tutorials = await surface.list_agent_sessions.execute({ branch: "3000", query: "新手教程" });
    expect(tutorials.items.map((item) => item.id)).toEqual(
      ["local-tutorial", "remote-24", "remote-18", "remote-12", "remote-06", "remote-00"],
    );
    const main = await surface.list_agent_sessions.execute({ branch: null, query: "教程" });
    expect(main.items.map((item) => item.id)).toEqual(["local-main"]);
    const literal = await surface.list_agent_sessions.execute({ query: "%" });
    expect(literal.items).toEqual([]);
  });

  it("pages local sessions that share an activity timestamp without repeats or gaps", async () => {
    const ids = Array.from({ length: 45 }, (_, index) => `tied-${String(index).padStart(2, "0")}`);
    for (const id of ids) await storage.agentSessions.create({ id, project_id: "project-1", branch: "dev" });
    const database = new Database(path.join(dir, "test.sqlite"));
    database.prepare("UPDATE agent_sessions SET activity_at = ?, created_at = ?, updated_at = ?")
      .run(5_000, 5_000, 5_000);
    database.close();
    const surface = await tools();

    const seen: string[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const page: Awaited<ReturnType<typeof surface.list_agent_sessions.execute>> =
        await surface.list_agent_sessions.execute({ offset });
      seen.push(...page.items.map((item) => item.id));
      offset = page.nextOffset;
    }
    expect(seen).toHaveLength(45);
    expect([...seen].sort()).toEqual(ids);
  });

  it("authorizes local and remote session IDs before reads and context tracking", async () => {
    await storage.agentSessions.create({ id: "foreign-local", project_id: "project-2", branch: "secret" });
    vi.mocked(remote.getMapping).mockImplementation(async (id) => id === "foreign-remote"
      ? { id, projectId: "project-2", remoteServerId: "server-a", remoteSessionId: "worker-id", branch: null }
      : undefined);
    const touch = vi.spyOn(storage.projectChatContextRefs, "touchMany");
    const surface = await tools();

    await expect(surface.get_agent_session.execute({ sessionId: "foreign-local" })).rejects.toThrow("Object is not part of this project");
    await expect(surface.get_agent_session.execute({ sessionId: "foreign-remote" })).rejects.toThrow("Object is not part of this project");
    await expect(surface.get_agent_session.execute({ sessionId: "missing-session" })).rejects.toThrow("Agent session not found");
    expect(remote.getDetail).not.toHaveBeenCalled();
    expect(touch).not.toHaveBeenCalled();
  });

  it("retrieves remote session detail through the injected mapping reader without parsing its opaque ID", async () => {
    const huge = "r".repeat(20_000);
    const mapping = { id: "opaque-remote", projectId: "project-1", remoteServerId: "server-a", remoteSessionId: "worker-id", branch: "dev" };
    vi.mocked(remote.getMapping).mockResolvedValue(mapping);
    vi.mocked(remote.getDetail).mockResolvedValue({
      id: mapping.id, projectId: "project-1", branch: huge, title: huge, status: huge, target: huge,
      agentType: huge, model: huge,
      transcript: [{ type: "assistant", content: `remote-${"y".repeat(20_000)}` }],
      credential: "SECRET-REMOTE-CREDENTIAL",
    } as never);

    const detail = await (await tools()).get_agent_session.execute({ sessionId: mapping.id });

    expect(remote.getDetail).toHaveBeenCalledWith(mapping, expect.objectContaining({ maxEntries: expect.any(Number), maxChars: expect.any(Number) }));
    expect(JSON.stringify(detail).length).toBeLessThan(12_000);
    expect(JSON.stringify(detail)).not.toContain("SECRET-REMOTE-CREDENTIAL");
    for (const value of [detail.id, detail.projectId, detail.branch!, detail.title!, detail.target]) {
      expect(value.length).toBeLessThanOrEqual(513);
    }
    expect(detail.status.length).toBeLessThanOrEqual(65);
    expect(detail.agentType!.length).toBeLessThanOrEqual(65);
    expect(detail.model!.length).toBeLessThanOrEqual(257);
    expect(await storage.projectChatContextRefs.listByThread("thread-1", "project-1", "user-1"))
      .toContainEqual(expect.objectContaining({ entity_type: "agent_session", entity_id: mapping.id }));
  });

  it("builds the production remote reader from persisted mappings and the shared proxy abstraction", async () => {
    const serverId = await linkedRemoteServer();
    await storage.remoteSessionMappings.upsert("opaque-local-id", "project-1", serverId, "worker/session", "dev");
    await storage.remoteSessionMappings.upsert("foreign-local-id", "project-2", "server-b", "other", null);
    const proxy = vi.fn(async () => ({
      ok: true,
      status: 200,
      data: {
        session: { id: "worker/session", branch: "dev", title: "Remote", status: "running", processAlive: true },
        messages: [{ type: "assistant", content: "done" }],
      },
    }));
    const reader = createRemoteProjectSessionReader({ storage, proxy });

    const mapping = await reader.getMapping("opaque-local-id");
    const detail = await reader.getDetail(mapping!, { maxEntries: 20, maxChars: 6_000 });
    expect(proxy).toHaveBeenCalledWith(serverId, "GET", "/api/agent-sessions/worker%2Fsession");
    expect(detail).toEqual(expect.objectContaining({ id: "opaque-local-id", projectId: "project-1", transcript: expect.any(Array) }));
  });

  it("get_agent_session with a query shows the matching entries and their neighbours, wherever they sit", async () => {
    await storage.agentSessions.create({ id: "local-session", project_id: "project-1", branch: "dev" });
    const messages: Array<{ type: string; content: string }> = Array.from({ length: 50 }, (_, index) => ({
      type: index % 2 ? "assistant" : "user", content: `turn ${index}`,
    }));
    messages[10] = { type: "user", content: "has YL_410_1 been fixed?" };
    messages[30] = { type: "assistant", content: `${"a".repeat(3_000)} committed 32f51314cf for yl_410_1 ${"b".repeat(3_000)}` };
    localMessages.mockResolvedValue(messages);
    localAlive.mockReturnValue(false);
    const surface = await tools();

    const detail = await surface.get_agent_session.execute({ sessionId: "local-session", query: "YL_410_1" });

    expect(detail.matchCount).toBe(2);
    const transcript = detail.transcript as Array<{ index: number; match: boolean; content: string }>;
    expect(transcript.map((entry) => [entry.index, entry.match])).toEqual([
      [9, false], [10, true], [11, false], [29, false], [30, true], [31, false],
    ]);
    // The hit is excerpted around the match, not cut off at the entry's head.
    expect(transcript[4].content).toContain("32f51314cf");
    expect(transcript[4].content.length).toBeLessThan(1_000);

    const plain = await surface.get_agent_session.execute({ sessionId: "local-session" });
    expect(plain.matchCount).toBeUndefined();
    expect(plain.transcript).toHaveLength(20);

    const none = await surface.get_agent_session.execute({ sessionId: "local-session", query: "absent" });
    expect(none).toMatchObject({ matchCount: 0, transcript: [] });
  });

  it("get_agent_session with a query reads a remote session's full transcript through the reader", async () => {
    const serverId = await linkedRemoteServer();
    await storage.remoteSessionMappings.upsert("remote-local-id", "project-1", serverId, "worker-session", "dev");
    const messages = Array.from({ length: 40 }, (_, index) => ({ type: "assistant", content: `entry ${index}` }));
    messages[5] = { type: "assistant", content: "fixed the implicit DCS detection" };
    const proxy = vi.fn(async () => ({
      ok: true, status: 200, data: { session: { id: "worker-session", status: "stopped" }, messages },
    }));
    remote = createRemoteProjectSessionReader({ storage, proxy });
    const surface = await tools();

    const detail = await surface.get_agent_session.execute({ sessionId: "remote-local-id", query: "implicit dcs" });

    expect(detail.matchCount).toBe(1);
    expect(detail.transcript).toEqual([
      { index: 4, type: "assistant", content: "entry 4", match: false },
      { index: 5, type: "assistant", content: "fixed the implicit DCS detection", match: true },
      { index: 6, type: "assistant", content: "entry 6", match: false },
    ]);
  });

  it("searches content on every linked machine, wrapping and registering unseen sessions", async () => {
    const oldServer = await storage.remoteServers.create({ name: "old-worker" }, "user-1");
    await storage.projectRemotes.add({ project_id: "project-1", remote_server_id: oldServer.id, remote_path: "/old" });
    const knownId = `remote-${srv}-project-1-known`;
    await storage.remoteSessionMappings.upsert(knownId, "project-1", srv, "known", "dev");
    const proxy = vi.fn(async (serverId: string, _method: string, _path: string, body?: unknown) => {
      if (serverId === oldServer.id) return { ok: false, status: 404, data: { error: "Not Found" } };
      expect(body).toMatchObject({ path: "/repo", query: "YL_410_1", maxSessions: 5 });
      return {
        ok: true, status: 200, data: { sessions: [
          { id: "known", branch: "dev", title: "Known", status: "stopped", agentType: "codex", lastActiveAt: 1, hitCount: 2,
            matches: [{ entryIndex: 3, kind: "assistant", excerpt: "…YL_410_1…" }] },
          { id: "fresh", branch: "", title: "Fresh", status: "stopped", agentType: null, lastActiveAt: 2, hitCount: 1, matches: [] },
        ] },
      };
    });
    const registerSession = vi.fn(async (session: { localSessionId: string; projectId: string; remoteServerId: string; remoteSessionId: string; branch: string | null }) => {
      await storage.remoteSessionMappings.upsert(session.localSessionId, session.projectId, session.remoteServerId, session.remoteSessionId, session.branch ?? "");
    });
    const reader = createRemoteProjectSessionReader({ storage, proxy, registerSession });

    const result = await reader.searchContent!("project-1", "YL_410_1", { maxSessions: 5 });

    expect(result.sessions.map((hit) => [hit.id, hit.branch, hit.hitCount, hit.target])).toEqual([
      [knownId, "dev", 2, srv],
      [`remote-${srv}-project-1-fresh`, null, 1, srv],
    ]);
    expect(result.sessions[0].matches).toEqual([{ entryIndex: 3, kind: "assistant", excerpt: "…YL_410_1…" }]);
    expect(registerSession).toHaveBeenCalledTimes(1);
    expect(registerSession).toHaveBeenCalledWith({
      localSessionId: `remote-${srv}-project-1-fresh`, projectId: "project-1", remoteServerId: srv,
      remoteSessionId: "fresh", branch: null, remotePath: "/repo",
    });
    expect(result.unavailable).toEqual([
      { target: oldServer.id, name: "old-worker", reason: "worker too old for content search" },
    ]);

  });

  it("drops a content-search hit it cannot open when no registrar is configured", async () => {
    const knownId = `remote-${srv}-project-1-known`;
    await storage.remoteSessionMappings.upsert(knownId, "project-1", srv, "known", "dev");
    const proxy = vi.fn(async () => ({
      ok: true, status: 200, data: { sessions: [
        { id: "known", branch: "dev", title: "Known", status: "stopped", hitCount: 1, matches: [] },
        { id: "unmapped", branch: "dev", title: "Unmapped", status: "stopped", hitCount: 5, matches: [] },
      ] },
    }));
    const reader = createRemoteProjectSessionReader({ storage, proxy });

    const result = await reader.searchContent!("project-1", "x", { maxSessions: 5 });

    expect(result.sessions.map((hit) => hit.id)).toEqual([knownId]);
    expect(await storage.remoteSessionMappings.getByLocal(`remote-${srv}-project-1-unmapped`)).toBeUndefined();
  });

  it("keeps a maximal multi-byte content search inside the turn budget, best hits intact", async () => {
    const excerpt = `…${"隐式DCS被识别成显式的问题".repeat(26)}…`;
    remote.searchContent = vi.fn(async (_projectId: string, _query: string, opts: { maxSessions: number }) => ({
      sessions: Array.from({ length: opts.maxSessions }, (_, index) => ({
        id: `remote-hit-${index}`, branch: "dev", title: `会话 ${index}`, status: "stopped", agentType: "codex",
        lastActiveAt: 1_000 - index, hitCount: 100 - index, target: srv,
        matches: [0, 1, 2].map((entryIndex) => ({ entryIndex, kind: "assistant", excerpt })),
      })),
      unavailable: [],
    }));
    const adapted = projectChatAiTools(await tools() as never) as unknown as Record<string, {
      execute: (input: unknown, options: unknown) => Promise<{ items: Array<{ id: string; matches: unknown[] }>; truncated: boolean }>;
    }>;

    const result = await adapted.search_agent_sessions_content.execute(
      { query: "隐式DCS", maxSessions: 20 }, { toolCallId: "search", messages: [] },
    );

    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(24 * 1024);
    expect(result.truncated).toBe(true);
    expect(result.items[0]).toMatchObject({ id: "remote-hit-0" });
    expect(result.items[0].matches).toHaveLength(3);
    expect(result.items.length).toBeGreaterThan(5);
  });

  it("reports truncation when a single source alone has more hits than are shown", async () => {
    for (let index = 0; index < 11; index++) {
      await storage.agentSessions.create({ id: `local-${index}`, project_id: "project-1", branch: "dev" });
      await storage.agentSessions.upsertEntry(`local-${index}`, 0, JSON.stringify({ type: "user", content: "needle" }));
    }
    const surface = await tools();

    const result = await surface.search_agent_sessions_content.execute({ query: "needle" });

    expect(result.items).toHaveLength(10);
    expect(result.truncated).toBe(true);
    expect((await surface.search_agent_sessions_content.execute({ query: "needle", maxSessions: 11 })).truncated).toBe(false);
  });

  it("search_agent_sessions_content merges local and remote hits, title matches first", async () => {
    await storage.agentSessions.create({ id: "local-hit", project_id: "project-1", branch: "dev" });
    await storage.agentSessions.updateTitle("local-hit", "Unrelated title");
    for (const index of [0, 1, 2]) {
      await storage.agentSessions.upsertEntry("local-hit", index, JSON.stringify({ type: "assistant", content: `YL_410_1 note ${index}` }));
    }
    await storage.agentSessions.create({ id: "foreign-hit", project_id: "project-2", branch: "dev" });
    await storage.agentSessions.upsertEntry("foreign-hit", 0, JSON.stringify({ type: "user", content: "YL_410_1" }));
    remote.searchContent = vi.fn(async () => ({
      sessions: [{
        id: "remote-titled", branch: "dev", title: "Fix YL_410_1 detection", status: "stopped", agentType: "codex",
        lastActiveAt: 1, hitCount: 1, matches: [{ entryIndex: 9, kind: "assistant", excerpt: "…committed…" }], target: srv,
      }],
      unavailable: [{ target: "server-x", name: "laptop", reason: "request failed" }],
    }));
    const surface = await tools();

    const result = await surface.search_agent_sessions_content.execute({ query: "yl_410_1" });

    expect(result.items.map((item) => [item.id, item.hitCount])).toEqual([["remote-titled", 1], ["local-hit", 3]]);
    expect(result.items[1].matches.map((match) => match.entryIndex)).toEqual([2, 1, 0]);
    expect(result.items[1].matches[0].excerpt).toContain("YL_410_1 note 2");
    expect(result.unavailable).toEqual([{ target: "server-x", name: "laptop", reason: "request failed" }]);
    expect(JSON.stringify(result)).not.toContain("foreign-hit");
    const refs = await storage.projectChatContextRefs.listByThread("thread-1", "project-1", "user-1");
    expect(refs.map((ref) => ref.entity_id).sort()).toEqual(["local-hit", "remote-titled"]);
    expect(() => surface.search_agent_sessions_content.inputSchema.parse({ query: " " })).toThrow();
  });

  it("revokes retained remote mappings when the project association is removed", async () => {
    const server = await storage.remoteServers.create({ name: "worker" }, "user-1");
    const association = await storage.projectRemotes.add({
      project_id: "project-1", remote_server_id: server.id, remote_path: "/repo",
    });
    await storage.remoteSessionMappings.upsert("retained-id", "project-1", server.id, "worker-id", "dev");
    const proxy = vi.fn(async () => ({
      ok: true, status: 200, data: { session: { status: "running" }, messages: [] },
    }));
    const reader = createRemoteProjectSessionReader({ storage, proxy });
    await storage.projectRemotes.remove(association.id);
    const surface = await createProjectChatTools({
      projectId: "project-1", threadId: "thread-1", userId: "user-1", storage,
      agentSessionManager: { loadMessages: localMessages, getSessionProcessAlive: localAlive },
      remoteSessions: reader,
    });

    await expect(surface.list_agent_sessions.execute({})).resolves.toEqual({ items: [], truncated: false });
    await expect(surface.get_agent_session.execute({ sessionId: "retained-id" }))
      .rejects.toThrow("Agent session not found");
    expect(proxy).not.toHaveBeenCalled();
    expect(await storage.projectChatContextRefs.listByThread("thread-1", "project-1", "user-1")).toEqual([]);
  });

  it("rejects malformed remote payload records without invoking hostile session getters", async () => {
    const serverId = await linkedRemoteServer();
    const mapping = {
      id: "opaque-local-id", projectId: "project-1", remoteServerId: serverId,
      remoteSessionId: "worker/session", branch: "dev",
    };
    let payload: unknown = null;
    const proxy = vi.fn(async () => ({ ok: true, status: 200, data: payload }));
    const reader = createRemoteProjectSessionReader({ storage, proxy });

    for (const malformed of [null, 42, "remote secret", true, [], {}]) {
      payload = malformed;
      await expect(reader.getDetail(mapping, { maxEntries: 20, maxChars: 6_000 })).resolves.toBeUndefined();
    }

    payload = Object.defineProperty({}, "session", {
      get() { throw new Error("session getter secret"); },
    });
    await expect(reader.getDetail(mapping, { maxEntries: 20, maxChars: 6_000 })).resolves.toBeUndefined();
  });

  it("safely projects hostile remote session fields and transcript containers", async () => {
    const serverId = await linkedRemoteServer();
    const mapping = {
      id: "opaque-local-id", projectId: "project-1", remoteServerId: serverId,
      remoteSessionId: "worker/session", branch: "dev",
    };
    const session: Record<string, unknown> = {};
    for (const key of ["branch", "title", "status", "processAlive", "agentType", "agent_type", "model"]) {
      Object.defineProperty(session, key, {
        get() { throw new Error(`${key} getter secret`); },
      });
    }
    let messages: unknown = "not an array";
    const data = { session } as { session: Record<string, unknown>; messages?: unknown };
    Object.defineProperty(data, "messages", { configurable: true, get: () => messages });
    const proxy = vi.fn(async () => ({ ok: true, status: 200, data }));
    const reader = createRemoteProjectSessionReader({ storage, proxy });

    const revoked = Proxy.revocable([], {});
    const hostileContainers: unknown[] = [
      "not an array",
      { 0: { type: "assistant", content: "object secret" }, length: 1 },
      revoked.proxy,
      new Proxy([], { get(_target, key) { if (key === "length") throw new Error("length secret"); return undefined; } }),
      new Proxy([], { get(_target, key) { return key === "length" ? 1n : undefined; } }),
      new Proxy([], { get(_target, key) { return key === "length" ? "1" : undefined; } }),
    ];
    revoked.revoke();

    for (const container of hostileContainers) {
      messages = container;
      const detail = await reader.getDetail(mapping, { maxEntries: 20, maxChars: 6_000 });
      expect(detail).toEqual(expect.objectContaining({
        branch: "dev", title: null, status: "unknown", processAlive: false, transcript: [],
      }));
      expect(JSON.stringify(detail)).not.toContain("secret");
    }

    Object.defineProperty(data, "messages", {
      configurable: true,
      get() { throw new Error("messages getter secret"); },
    });
    await expect(reader.getDetail(mapping, { maxEntries: 20, maxChars: 6_000 }))
      .resolves.toEqual(expect.objectContaining({ transcript: [] }));
  });

  it("defensively projects malformed injected remote details and hostile transcript getters", async () => {
    const mapping = {
      id: "opaque-local-id", projectId: "project-1", remoteServerId: "server-a",
      remoteSessionId: "worker/session", branch: "dev",
    };
    vi.mocked(remote.getMapping).mockResolvedValue(mapping);
    const hostile = {
      id: mapping.id,
      projectId: mapping.projectId,
      branch: "dev",
      title: "Remote",
      status: "running",
      target: "server-a",
      processAlive: { credential: "PROCESS SECRET" },
    };
    Object.defineProperty(hostile, "transcript", {
      get() { throw new Error("transcript getter secret"); },
    });
    vi.mocked(remote.getDetail).mockResolvedValue(hostile as never);

    const surface = await tools();
    const detail = await surface.get_agent_session.execute({ sessionId: mapping.id });
    expect(detail.processAlive).toBe(false);
    expect(detail.transcript).toEqual([]);
    expect(JSON.stringify(detail)).not.toContain("SECRET");

    hostile.processAlive = "running" as never;
    await expect(surface.get_agent_session.execute({ sessionId: mapping.id }))
      .resolves.toEqual(expect.objectContaining({ processAlive: false, transcript: [] }));

    for (const malformed of [null, 7, "remote secret", [], {}]) {
      vi.mocked(remote.getDetail).mockResolvedValue(malformed as never);
      await expect(surface.get_agent_session.execute({ sessionId: mapping.id }))
        .rejects.toThrow("Agent session not found");
    }
  });

  it("uses injective round-trippable workspace selectors", async () => {
    const firstRemote = await linkedRemoteServer();
    const secondRemote = await linkedRemoteServer();
    const pairs = [
      { target: srv, branch: null },
      { target: srv, branch: "main" },
      { target: firstRemote, branch: "c" },
      { target: secondRemote, branch: "b:c" },
    ];
    for (const target of new Set(pairs.map((pair) => pair.target))) {
      await storage.searchCache.applyCatalogSnapshot("project-1", target, {
        workspaces: pairs.filter((pair) => pair.target === target).map((pair) => ({ branch: pair.branch })),
        sessions: [],
      });
    }

    const result = await (await tools()).list_workspaces.execute({});
    const refs = await storage.projectChatContextRefs.listByThread("thread-1", "project-1", "user-1");
    const expected = pairs.map((pair) => JSON.stringify([pair.target, pair.branch])).sort();

    expect(result.items.map((item) => item.id).sort()).toEqual(expected);
    expect(new Set(result.items.map((item) => item.id)).size).toBe(4);
    expect(refs.filter((ref) => ref.entity_type === "workspace").map((ref) => ref.entity_id).sort())
      .toEqual(expected);
  });

  it("emits only selectors that round-trip through detail schemas", async () => {
    const selectable = "i".repeat(300);
    const overlong = "o".repeat(513);
    await storage.tasks.create({ id: selectable, project_id: "project-1", title: "selectable" });
    await storage.tasks.create({ id: overlong, project_id: "project-1", title: "skip" });
    await storage.agentSessions.create({ id: selectable, project_id: "project-1", branch: "dev" });
    await storage.agentSessions.create({ id: overlong, project_id: "project-1", branch: "dev" });
    await storage.scheduledTasks.create({
      id: selectable, project_id: "project-1", name: "schedule", cron_expr: "0 0 * * *", timezone: "UTC",
      run_type: "command", content: "true", cwd_mode: "branch",
    });
    await storage.scheduledTasks.create({
      id: overlong, project_id: "project-1", name: "skip", cron_expr: "0 0 * * *", timezone: "UTC",
      run_type: "command", content: "true", cwd_mode: "branch",
    });
    await storage.scheduledTaskRuns.create({ id: selectable, schedule_id: selectable, status: "completed" });
    await storage.scheduledTaskRuns.create({ id: overlong, schedule_id: overlong, status: "completed" });
    await storage.searchCache.applyCatalogSnapshot("project-1", overlong, {
      workspaces: [{ branch: null }], sessions: [],
    });
    const surface = await tools();

    const tasks = await surface.list_tasks.execute({});
    const sessions = await surface.list_agent_sessions.execute({});
    const schedules = await surface.list_schedules.execute({});
    const runs = await surface.list_schedule_runs.execute({});
    const workspaces = await surface.list_workspaces.execute({});

    expect(tasks.items.map((item) => item.id)).toEqual([selectable]);
    expect(sessions.items.map((item) => item.id)).toEqual([selectable]);
    expect(schedules.items.map((item) => item.id)).toEqual([selectable]);
    expect(runs.items.map((item) => item.id)).toEqual([selectable]);
    expect(workspaces.items).toEqual([]);
    expect(surface.get_task.inputSchema.parse({ taskId: selectable })).toEqual({ taskId: selectable });
    expect(surface.get_agent_session.inputSchema.parse({ sessionId: selectable })).toEqual({ sessionId: selectable });
    expect(surface.get_schedule_run.inputSchema.parse({ runId: selectable })).toEqual({ runId: selectable });
  });

  it("lists schedules and recent runs without content/output, tracking each returned entity once", async () => {
    await storage.scheduledTasks.create({
      id: "schedule-1", project_id: "project-1", name: "Nightly", cron_expr: "0 0 * * *", timezone: "UTC",
      run_type: "command", content: "echo SECRET", cwd_mode: "branch",
    });
    await storage.scheduledTasks.create({
      id: "foreign-schedule", project_id: "project-2", name: "Foreign", cron_expr: "0 0 * * *", timezone: "UTC",
      run_type: "command", content: "no", cwd_mode: "branch",
    });
    await storage.scheduledTaskRuns.create({ id: "run-1", schedule_id: "schedule-1", status: "completed" });
    await storage.scheduledTaskRuns.finish("run-1", { status: "completed", output: "SECRET OUTPUT", report: "SECRET REPORT" });
    const surface = await tools();

    const schedules = await surface.list_schedules.execute({});
    const runs = await surface.list_schedule_runs.execute({});
    expect(schedules.items).toEqual([expect.objectContaining({ id: "schedule-1", name: "Nightly" })]);
    expect(JSON.stringify(schedules)).not.toContain("echo SECRET");
    expect(runs.items).toEqual([expect.objectContaining({ id: "run-1", scheduleId: "schedule-1" })]);
    expect(JSON.stringify(runs)).not.toContain("SECRET");
    await surface.list_schedule_runs.execute({});
    const refs = await storage.projectChatContextRefs.listByThread("thread-1", "project-1", "user-1");
    expect(refs.filter((ref) => ref.entity_type === "schedule" && ref.entity_id === "schedule-1")).toHaveLength(1);
    expect(refs.filter((ref) => ref.entity_type === "schedule_run" && ref.entity_id === "run-1")).toHaveLength(1);
  });

  it("authorizes schedule run ownership before returning bounded report and output previews", async () => {
    for (const [scheduleId, projectId] of [["schedule-1", "project-1"], ["foreign-schedule", "project-2"]] as const) {
      await storage.scheduledTasks.create({
        id: scheduleId, project_id: projectId, name: scheduleId, cron_expr: "0 0 * * *", timezone: "UTC",
        run_type: "command", content: "private command", cwd_mode: "branch",
      });
    }
    await storage.scheduledTaskRuns.create({ id: "run-1", schedule_id: "schedule-1", status: "completed" });
    await storage.scheduledTaskRuns.finish("run-1", {
      status: "completed", output: `output-${"o".repeat(30_000)}`, report: `report-${"r".repeat(30_000)}`,
    });
    await storage.scheduledTaskRuns.create({ id: "foreign-run", schedule_id: "foreign-schedule", status: "completed" });
    const touch = vi.spyOn(storage.projectChatContextRefs, "touchMany");
    const surface = await tools();

    const detail = await surface.get_schedule_run.execute({ runId: "run-1" });
    expect(detail.outputPreview.length).toBeLessThanOrEqual(4_001);
    expect(detail.reportPreview.length).toBeLessThanOrEqual(4_001);
    touch.mockClear();
    await expect(surface.get_schedule_run.execute({ runId: "foreign-run" })).rejects.toThrow("Object is not part of this project");
    await expect(surface.get_schedule_run.execute({ runId: "missing-run" })).rejects.toThrow("Schedule run not found");
    expect(touch).not.toHaveBeenCalled();
  });

  it("surfaces context tracking failure instead of claiming the read was tracked", async () => {
    await storage.tasks.create({ id: "task-1", project_id: "project-1", title: "Task" });
    vi.spyOn(storage.projectChatContextRefs, "touchMany").mockResolvedValue(undefined);

    await expect((await tools()).get_task.execute({ taskId: "task-1" })).rejects.toThrow("Failed to track Project Chat context");
  });

  it("tracks list context in one atomic batch and leaves no phantom refs on failure", async () => {
    await storage.tasks.create({ id: "batch-task-1", project_id: "project-1", title: "One" });
    await storage.tasks.create({ id: "batch-task-2", project_id: "project-1", title: "Two" });
    const touchMany = vi.spyOn(storage.projectChatContextRefs, "touchMany")
      .mockRejectedValue(new Error("batch rejected"));

    await expect((await tools()).list_tasks.execute({})).rejects.toThrow("batch rejected");
    expect(touchMany).toHaveBeenCalledTimes(1);
    expect(touchMany.mock.calls[0]?.[3]).toEqual(expect.arrayContaining([
      { entityType: "task", entityId: "batch-task-1" },
      { entityType: "task", entityId: "batch-task-2" },
    ]));
    expect(await storage.projectChatContextRefs.listByThread("thread-1", "project-1", "user-1")).toEqual([]);
  });

  it("caps every project, task, workspace, and session string field with field-appropriate budgets", async () => {
    const huge = "x".repeat(20_000);
    await storage.projects.update("project-1", { agent_mode: huge as never }, "user-1");
    await storage.tasks.create({
      id: "task-id", project_id: "project-1", title: huge, description: huge,
      status: huge as never, priority: huge as never, assigned_branch: huge,
    });
    await storage.searchCache.applyCatalogSnapshot("project-1", srv, {
      workspaces: [{ branch: "branch" }], sessions: [],
    });
    await storage.agentSessions.create({
      id: "session-id", project_id: "project-1", branch: huge,
      agent_type: huge, model: huge,
    });
    await storage.agentSessions.updateTitle("session-id", huge);
    await storage.agentSessions.updateStatus("session-id", huge as never);
    localMessages.mockResolvedValue([]);
    const surface = await tools();

    const summary = await surface.get_project_summary.execute({});
    const task = (await surface.list_tasks.execute({})).items[0] as Record<string, string>;
    const taskDetail = await surface.get_task.execute({ taskId: "task-id" }) as Record<string, string>;
    const workspace = (await surface.list_workspaces.execute({})).items[0];
    const sessions = (await surface.list_agent_sessions.execute({})).items;
    const localDetail = await surface.get_agent_session.execute({ sessionId: "session-id" });

    expect(summary.name.length).toBeLessThanOrEqual(513);
    expect(summary.executionTarget.length).toBeLessThanOrEqual(65);
    expect(task.id.length).toBeLessThanOrEqual(513);
    expect(task.title.length).toBeLessThanOrEqual(513);
    expect(task.description.length).toBeLessThanOrEqual(2_001);
    expect(task.status.length).toBeLessThanOrEqual(65);
    expect(task.priority.length).toBeLessThanOrEqual(65);
    expect(task.assignedBranch.length).toBeLessThanOrEqual(513);
    for (const field of ["id", "title", "description", "status", "priority", "assignedBranch"] as const) {
      expect(taskDetail[field].length).toBeLessThanOrEqual(field === "description" ? 2_001 : 513);
    }
    expect(workspace.id.length).toBeLessThanOrEqual(512);
    expect(workspace.target.length).toBeLessThanOrEqual(513);
    expect(workspace.branch!.length).toBeLessThanOrEqual(513);
    for (const session of sessions) {
      expect(session.id.length).toBeLessThanOrEqual(513);
      expect(session.branch!.length).toBeLessThanOrEqual(513);
      expect(session.title!.length).toBeLessThanOrEqual(513);
      expect(session.status.length).toBeLessThanOrEqual(65);
      expect(session.target.length).toBeLessThanOrEqual(513);
      expect(session.agentType!.length).toBeLessThanOrEqual(65);
      expect(session.model!.length).toBeLessThanOrEqual(257);
    }
    expect(localDetail.id.length).toBeLessThanOrEqual(513);
    expect(localDetail.projectId.length).toBeLessThanOrEqual(513);
    expect(localDetail.branch!.length).toBeLessThanOrEqual(513);
    expect(localDetail.title!.length).toBeLessThanOrEqual(513);
    expect(localDetail.status.length).toBeLessThanOrEqual(65);
    expect(localDetail.target.length).toBeLessThanOrEqual(513);
    expect(localDetail.agentType!.length).toBeLessThanOrEqual(65);
    expect(localDetail.model!.length).toBeLessThanOrEqual(257);
  });

  it("keeps a maximum task list below the per-turn tool result budget", async () => {
    const huge = "z".repeat(10_000);
    for (let index = 0; index < 50; index++) {
      await storage.tasks.create({
        id: `task-${String(index).padStart(3, "0")}`,
        project_id: "project-1",
        title: huge,
        description: huge,
        assigned_branch: huge,
      });
    }

    const result = await (await tools()).list_tasks.execute({});
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(64 * 1024);
  });

  it("caps every schedule and run string while preserving nulls, booleans, and numbers", async () => {
    const huge = "s".repeat(20_000);
    await storage.scheduledTasks.create({
      id: "schedule-id", project_id: "project-1", name: huge, cron_expr: huge, timezone: huge,
      run_type: huge as never, prompt_provider: null, content: huge, cwd_mode: "branch",
      branch: huge, timeout_seconds: 10, enabled: true, target: huge,
    });
    await storage.scheduledTaskRuns.create({ id: "run-id", schedule_id: "schedule-id", status: huge as never });
    await storage.scheduledTaskRuns.finish("run-id", {
      status: huge as never, exit_code: 7, output: huge, report: huge,
    });
    const surface = await tools();

    const schedule = (await surface.list_schedules.execute({})).items[0] as Record<string, unknown>;
    const run = (await surface.list_schedule_runs.execute({})).items[0] as Record<string, unknown>;
    const detail = await surface.get_schedule_run.execute({ runId: "run-id" });

    expect((schedule.id as string).length).toBeLessThanOrEqual(513);
    expect((schedule.name as string).length).toBeLessThanOrEqual(513);
    expect((schedule.cron as string).length).toBeLessThanOrEqual(513);
    expect((schedule.timezone as string).length).toBeLessThanOrEqual(129);
    expect((schedule.runType as string).length).toBeLessThanOrEqual(65);
    expect((schedule.target as string).length).toBeLessThanOrEqual(513);
    expect((schedule.branch as string).length).toBeLessThanOrEqual(513);
    expect(schedule.enabled).toBe(true);
    expect((run.id as string).length).toBeLessThanOrEqual(513);
    expect((run.scheduleId as string).length).toBeLessThanOrEqual(513);
    expect((run.status as string).length).toBeLessThanOrEqual(65);
    expect((run.startedAt as string).length).toBeLessThanOrEqual(129);
    expect(run.finishedAt === null || (run.finishedAt as string).length <= 129).toBe(true);
    expect(run.exitCode).toBe(7);
    expect((detail.id as string).length).toBeLessThanOrEqual(513);
    expect((detail.scheduleId as string).length).toBeLessThanOrEqual(513);
    expect((detail.status as string).length).toBeLessThanOrEqual(65);
    expect(detail.outputPreview.length).toBeLessThanOrEqual(4_001);
    expect(detail.reportPreview.length).toBeLessThanOrEqual(4_001);
  });

  it("renders cyclic, deeply nested, getter-throwing transcript content with structural budgets", async () => {
    await storage.agentSessions.create({ id: "hostile-session", project_id: "project-1", branch: "dev" });
    const hostile: Record<string, unknown> = {
      ["k".repeat(20_000)]: "v".repeat(20_000),
      deep: { one: { two: { three: { four: { five: "too deep" } } } } },
      array: Array.from({ length: 5_000 }, (_, index) => ({ index, value: "a".repeat(2_000) })),
      bigint: 1n,
    };
    hostile.self = hostile;
    Object.defineProperty(hostile, "throws", {
      enumerable: true,
      get() { throw new Error("getter secret"); },
    });
    localMessages.mockResolvedValue([{
      type: "t".repeat(20_000),
      content: hostile,
    }, {
      type: "proxy",
      content: new Proxy([], {
        get() { throw new Error("proxy trap secret"); },
      }),
    }]);

    const detail = await (await tools()).get_agent_session.execute({ sessionId: "hostile-session" });
    const serialized = JSON.stringify(detail);

    expect(detail.transcript).toHaveLength(2);
    expect((detail.transcript[0] as { type: string }).type.length).toBeLessThanOrEqual(65);
    expect((detail.transcript[0] as { content: string }).content.length).toBeLessThanOrEqual(6_001);
    expect(serialized.length).toBeLessThan(8_000);
    expect(serialized).not.toContain("getter secret");
    expect(serialized).not.toContain("proxy trap secret");
  });
});
