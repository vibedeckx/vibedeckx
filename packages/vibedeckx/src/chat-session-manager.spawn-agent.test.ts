import { describe, expect, it, vi } from "vitest";
import { ChatSessionManager } from "./chat-session-manager.js";
import type { AgentSessionManager } from "./agent-session-manager.js";
import type { SessionLifecycleView } from "./agent-session-lifecycle.js";
import type { RemoteSessionLifecycleAdapter } from "./remote-session-lifecycle.js";
import type { ProcessManager } from "./process-manager.js";
import type { RemotePatchCache } from "./remote-patch-cache.js";
import type { RemoteSessionInfo } from "./server-types.js";
import type { Storage } from "./storage/types.js";
import type { ProxyResult } from "./utils/remote-proxy.js";

// The status of a session already mapped on the branch, as its worker reports it.
const proxy = vi.hoisted(() => ({ status: "stopped" as string }));
vi.mock("./utils/remote-proxy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./utils/remote-proxy.js")>()),
  proxyToRemoteAuto: vi.fn(async (): Promise<ProxyResult> => ({ ok: true, status: 200, data: { session: { status: proxy.status } } })),
}));

/**
 * Commander `spawnAgentSession` (design §10.2): one lifecycle `start` under
 * the tool call's key; success only for a confirmed activation; no
 * create-then-send compensation of its own.
 */
describe("commander spawnAgentSession", () => {
  const view = (over: Partial<SessionLifecycleView> = {}): SessionLifecycleView => ({
    sessionId: "new-agent", projectId: "p1", branch: "dev", state: "active", purpose: "commander",
    leaseHeld: false, activationKey: "call-1", activationAttempt: 1, activatedAt: 1, activationErrorCode: null,
    userEntryIndex: 0, expiredReason: null, expiredAt: null, pendingExpiresAt: null, ...over,
  });

  // Every project runs on a machine ("srv"); the hub spawns nothing itself.
  function makeTools(startResult: unknown, opts: {
    agentMode?: string;
    /** A session already mapped on the branch (on "srv"), and what its worker says it is doing. */
    branchSession?: { id: string; status: "running" | "stopped" };
    /** The operation (tool call id) that created `branchSession`, if any. */
    ownedBy?: string;
  } = {}) {
    const start = vi.fn(async () => startResult);
    proxy.status = opts.branchSession?.status ?? "stopped";
    const deleteMapping = vi.fn(async () => {});
    const agentSessionManager = {} as unknown as AgentSessionManager;
    const storage = {
      projects: {
        getById: vi.fn(async () => ({
          id: "p1", path: null, agent_mode: opts.agentMode ?? "local",
        })),
      },
      projectRemotes: {
        getByProjectAndServer: vi.fn(async () => ({ remote_path: "/remote/repo" })),
        getByProject: vi.fn(async () => [{ remote_server_id: "srv", remote_path: "/remote/repo" }]),
      },
      remoteSessionMappings: { delete: deleteMapping },
      // The durable intent each start leaves behind, keyed by its operation.
      remoteSessionCreationIntents: {
        getByPrepareOperationId: vi.fn(async (operationId: string) =>
          opts.ownedBy === operationId && opts.branchSession
            ? { local_session_id: opts.branchSession.id }
            : undefined),
      },
    } as unknown as Storage;
    const remoteSessionMap = new Map<string, RemoteSessionInfo>(opts.branchSession
      ? [[opts.branchSession.id, { remoteServerId: "srv", remoteSessionId: "old", branch: "dev" }]]
      : []);
    const manager = new ChatSessionManager(
      storage,
      {} as ProcessManager,
      agentSessionManager,
      remoteSessionMap,
      new Map(),
      {} as RemotePatchCache,
    );
    manager.setSessionLifecycle({ start } as unknown as RemoteSessionLifecycleAdapter);
    const tools = (manager as unknown as {
      createTools: (projectId: string, branch: string | null, sessionId?: string) => Record<string, {
        execute?: (input: unknown, options: unknown) => Promise<unknown>;
      }>;
    }).createTools("p1", "dev", "chat-1");
    const run = async (agentType = "claude-code") => tools.spawnAgentSession.execute?.(
      { prompt: "Implement the change", agentType },
      { toolCallId: "call-1", messages: [], abortSignal: new AbortController().signal },
    ) as Promise<{ success: boolean; agentSessionId?: string; message: string }>;
    return { start, run, remoteSessionMap, deleteMapping };
  }

  it("starts under the tool call's key and reports success only once activated", async () => {
    const { start, run } = makeTools({ kind: "activated", view: view() });
    const result = await run();
    expect(result).toMatchObject({ success: true, agentSessionId: "new-agent" });
    // A legacy "local" agent_mode is the primary machine.
    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      operationId: "call-1", projectId: "p1", branch: "dev", permissionMode: "edit", agentType: "claude-code",
      purpose: "commander", owner: { kind: "commander_request", id: "chat-1" },
      instruction: "Implement the change", remoteServerId: "srv",
    }));
  });

  it.each(["local", "srv"])("passes fx through the machine lifecycle in edit mode (agent_mode %s)", async (agentMode) => {
    const { start, run } = makeTools({ kind: "activated", view: view() }, { agentMode });
    expect(await run("fx")).toMatchObject({ success: true });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      agentType: "fx", permissionMode: "edit", purpose: "commander",
    }));
  });

  it("reports failure without a session id when the first instruction is rejected", async () => {
    const { run } = makeTools({ kind: "retryable_failure", view: view({ state: "pending_first_turn" }), errorCode: "provider_rejected" });
    const result = await run();
    expect(result.success).toBe(false);
    expect(result.agentSessionId).toBeUndefined();
    expect(result.message).toMatch(/did not accept its initial task/);
  });

  it("never claims success for an uncertain delivery, but names the session to inspect", async () => {
    const { run } = makeTools({ kind: "uncertain", view: view({ state: "activation_uncertain" }) });
    const result = await run();
    expect(result.success).toBe(false);
    expect(result.agentSessionId).toBe("new-agent");
    expect(result.message).toMatch(/could not be confirmed/);
  });

  it("surfaces the resident limit instead of a generic failure", async () => {
    const { run } = makeTools({
      kind: "resident_limit", view: view({ state: "pending_first_turn" }),
      error: { message: "Resident agent process limit reached (2/2)." },
    });
    const result = await run();
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/limit reached \(2\/2\)/);
  });

  it("restart replay: the session this tool call created is replayed and its mapping kept", async () => {
    // After a restart the original session is idle on the worker. The
    // lifecycle start under the same key replays it; its mapping is the one
    // the replay names, so it must not be dropped as stale.
    const { start, run, deleteMapping, remoteSessionMap } = makeTools(
      { kind: "replayed", view: view({ sessionId: "remote-srv-p1-x" }) },
      { branchSession: { id: "remote-srv-p1-x", status: "stopped" } },
    );
    const result = await run();
    expect(result).toMatchObject({ success: true, agentSessionId: "remote-srv-p1-x" });
    expect(deleteMapping).not.toHaveBeenCalled();
    expect(remoteSessionMap.has("remote-srv-p1-x")).toBe(true);
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ operationId: "call-1" }));
  });

  it("live replay: a RUNNING session owned by this tool call replays instead of 'already active'", async () => {
    // The original call succeeded but its response was lost; the retry with
    // the same toolCallId must reach lifecycle.start (which returns
    // `replayed`), not be rejected by the generic busy check.
    const { start, run, deleteMapping } = makeTools(
      { kind: "replayed", view: view({ sessionId: "remote-srv-p1-x" }) },
      { branchSession: { id: "remote-srv-p1-x", status: "running" }, ownedBy: "call-1" },
    );
    const result = await run();
    expect(result).toMatchObject({ success: true, agentSessionId: "remote-srv-p1-x" });
    expect(deleteMapping).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ operationId: "call-1" }));
  });

  it("a RUNNING session from some other origin still gets the busy rejection", async () => {
    const { start, run, deleteMapping } = makeTools(
      { kind: "activated", view: view() },
      { branchSession: { id: "remote-srv-p1-busy", status: "running" } },
    );
    const result = await run();
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/already has an active coding agent/);
    expect(start).not.toHaveBeenCalled();
    expect(deleteMapping).not.toHaveBeenCalled();
  });

  it("an idle session from some other origin is unmapped once the fresh one starts", async () => {
    const { run, deleteMapping, remoteSessionMap } = makeTools(
      { kind: "activated", view: view({ sessionId: "remote-srv-p1-new" }) },
      { branchSession: { id: "remote-srv-p1-stale", status: "stopped" } },
    );
    const result = await run();
    expect(result.success).toBe(true);
    expect(deleteMapping).toHaveBeenCalledWith("remote-srv-p1-stale");
    expect(remoteSessionMap.has("remote-srv-p1-stale")).toBe(false);
  });

  it("routes a remote workspace through the hub adapter with the association's path", async () => {
    const { start, run } = makeTools({ kind: "activated", view: view({ sessionId: "remote-srv-p1-x", remoteSessionId: "x" }) }, { agentMode: "srv" });
    const result = await run();
    expect(result).toMatchObject({ success: true, agentSessionId: "remote-srv-p1-x" });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      operationId: "call-1", remoteServerId: "srv", remotePath: "/remote/repo", purpose: "commander",
      owner: { kind: "commander_request", id: "chat-1" }, instruction: "Implement the change",
    }));
  });
});
