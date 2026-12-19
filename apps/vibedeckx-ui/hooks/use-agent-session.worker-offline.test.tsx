// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";

// api.getRemoteServers calls api.ts's own authFetch, so it is stubbed directly.
const net = vi.hoisted(() => ({ serverRowStatus: "offline" as "online" | "offline" }));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      getRemoteServers: vi.fn(async () => [{ id: "srv-1", name: "mac-mini", status: net.serverRowStatus }]),
    },
    startAgentSession: vi.fn(),
    getSessionRemoteGrants: vi.fn(async () => ({ grants: [], requiresRestart: false })),
    authFetch: vi.fn(),
    getFreshToken: vi.fn().mockResolvedValue("test-token"),
    getWebSocketUrl: vi.fn().mockReturnValue("ws://test"),
  };
});
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

// Capture the hook's global-event listeners so the test can deliver events.
const listeners = vi.hoisted(() => new Set<(data: { type: string; [k: string]: unknown }) => void>());
vi.mock("@/hooks/global-event-stream", async () => {
  const { useEffect: useEff, useRef: useR } = await import("react");
  return {
    STREAM_RECONNECTED_EVENT: "stream:reconnected",
    useGlobalEventStream: (listener: (data: { type: string }) => void) => {
      const ref = useR(listener);
      useEff(() => { ref.current = listener; });
      useEff(() => {
        const wrapped = (data: { type: string }) => ref.current(data);
        listeners.add(wrapped);
        return () => { listeners.delete(wrapped); };
      }, []);
    },
  };
});

import { api, authFetch, startAgentSession, type LifecycleResponse } from "@/lib/api";
import { readPendingSubmission, writePendingSubmission } from "@/lib/pending-submissions";
import { removePlaceholder, workspaceKey } from "@/lib/placeholder-workspaces";
import { useAgentSession } from "./use-agent-session";

const fetchMock = vi.mocked(authFetch);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeWebSocket {
  onopen: (() => void) | null = null;
  onmessage: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  close() {}
  send() {}
}
vi.stubGlobal("WebSocket", FakeWebSocket);

const OFFLINE_TEXT = '"mac-mini" is offline. The session will load once its worker reconnects.';

let latest: ReturnType<typeof useAgentSession> | null = null;
function Probe({ branch = "main", sessionId = null }: { branch?: string; sessionId?: string | null }) {
  const hook = useAgentSession("p1", branch, undefined, undefined, { sessionId });
  useEffect(() => { latest = hook; });
  return null;
}

/** Network state the mock answers from. */
let workerOnline = false;

const isFindExisting = (url: unknown) => String(url).endsWith("/api/projects/p1/agent-sessions");
const findExistingCalls = (branch?: string) => fetchMock.mock.calls
  .filter(([url, init]) => isFindExisting(url)
    && (branch === undefined || JSON.parse(String(init?.body)).branch === branch))
  .length;
const start = vi.mocked(startAgentSession);
const getRemoteServers = vi.mocked(api.getRemoteServers);

const LINKED = "remote-srv-1-p1-abc";
const offline503 = () => ({
  ok: false,
  status: 503,
  clone() { return this; },
  json: async () => ({ errorCode: "worker_offline", remoteServerId: "srv-1", machineName: "mac-mini", error: OFFLINE_TEXT }),
}) as unknown as Response;

function respond(url: unknown): Response {
  const u = String(url);
  const linked = /\/api\/agent-sessions\/(remote-srv-1-p1-[^/]+)\/history-window/.exec(u)?.[1];
  if (linked) {
    if (!workerOnline) return offline503();
    return {
      ok: true, status: 200,
      json: async () => ({
        historyEpoch: 0, latestEntryIndex: null, lastTurnEndEntryIndex: null, entries: [],
        previousCursor: null, hasMore: false, status: "stopped",
        session: { id: linked, projectId: "p1", branch: "main", status: "stopped", permissionMode: "edit", agentType: "claude-code", model: null, processAlive: false },
      }),
    } as unknown as Response;
  }
  if (isFindExisting(u)) {
    return (workerOnline
      ? { ok: true, status: 200, json: async () => ({ session: null, messages: [] }) }
      : {
        ok: false,
        status: 503,
        clone() { return this; },
        json: async () => ({ errorCode: "worker_offline", remoteServerId: "srv-1", machineName: "mac-mini", error: OFFLINE_TEXT }),
      }) as unknown as Response;
  }
  return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
}

const emit = (data: { type: string; [k: string]: unknown }) => act(async () => {
  for (const listener of [...listeners]) listener(data);
  await new Promise((resolve) => setTimeout(resolve, 0));
});

let root: Root | null = null;
async function mount(branch = "main", sessionId: string | null = null) {
  if (!root) root = createRoot(document.body.appendChild(document.createElement("div")));
  const r = root;
  await act(async () => { r.render(<Probe branch={branch} sessionId={sessionId} />); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

beforeEach(() => {
  workerOnline = false;
  net.serverRowStatus = "offline";
  window.sessionStorage.clear();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url) => respond(url));
  start.mockReset();
  // Restore the default: some cases hold the status answer back.
  getRemoteServers.mockReset();
  getRemoteServers.mockImplementation(async () => [{ id: "srv-1", name: "mac-mini", status: net.serverRowStatus }] as never);
  for (const branch of ["main", "a", "b"]) removePlaceholder(workspaceKey("p1", branch, undefined));
});

afterEach(async () => {
  const r = root;
  if (r) await act(async () => { r.unmount(); });
  root = null;
  latest = null;
  listeners.clear();
});

describe("useAgentSession while the workspace's worker is offline", () => {
  it("names the offline machine, then reloads by itself when it comes back online", async () => {
    await mount();
    expect(latest!.error).toBe(OFFLINE_TEXT);
    expect(findExistingCalls()).toBe(1);

    workerOnline = true;
    net.serverRowStatus = "online";
    await emit({ type: "remote-server:status", projectId: "p1", remoteServerId: "srv-1", status: "online" });

    expect(findExistingCalls()).toBe(2);
    expect(latest!.error).toBeNull();
  });

  it("ignores another machine coming online", async () => {
    await mount();
    await emit({ type: "remote-server:status", projectId: "p1", remoteServerId: "srv-2", status: "online" });
    expect(findExistingCalls()).toBe(1);
    expect(latest!.error).toBe(OFFLINE_TEXT);
  });

  it("recovers when the online event came before the offline response", async () => {
    // The hub row already says online by the time the 503 lands.
    net.serverRowStatus = "online";
    fetchMock.mockImplementation(async (url) => {
      const response = respond(url);
      if (isFindExisting(url)) workerOnline = true; // reconnected right after answering
      return response;
    });
    await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(findExistingCalls()).toBe(2);
    expect(latest!.error).toBeNull();
  });

  it("rechecks after the browser's event stream reconnects, having missed the online event", async () => {
    await mount();
    expect(findExistingCalls()).toBe(1);

    workerOnline = true;
    net.serverRowStatus = "online";
    await emit({ type: "stream:reconnected" });

    expect(findExistingCalls()).toBe(2);
    expect(latest!.error).toBeNull();
  });

  it("does not loop when the hub row says online but the tunnel is still down", async () => {
    net.serverRowStatus = "online";
    await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    // One recheck retry, then it waits for a real status event.
    expect(findExistingCalls()).toBe(2);
    expect(latest!.error).toBe(OFFLINE_TEXT);
  });

  it("leaves a failed first send for the user's retry instead of loading the branch's session", async () => {
    await mount();
    writePendingSubmission({
      workspaceKey: workspaceKey("p1", "main", undefined),
      projectId: "p1", branch: "main", agentMode: "local",
      operationId: "op-1", sessionId: null, content: "do the thing", createdAt: Date.now(),
    });

    workerOnline = true;
    net.serverRowStatus = "online";
    await emit({ type: "remote-server:status", projectId: "p1", remoteServerId: "srv-1", status: "online" });

    expect(start).not.toHaveBeenCalled();
    expect(findExistingCalls()).toBe(1);
  });

  it("first send fails offline → worker returns → manual resend reuses the operation → refresh submits nothing", async () => {
    await mount();
    start.mockRejectedValueOnce(new Error("Remote worker unreachable"));
    await act(async () => { expect(await latest!.startConversation("do the thing")).toBeNull(); });
    const operationId = start.mock.calls[0][1].operationId;
    const key = workspaceKey("p1", "main", undefined);
    expect(readPendingSubmission(key)?.operationId).toBe(operationId);

    workerOnline = true;
    net.serverRowStatus = "online";
    await emit({ type: "remote-server:status", projectId: "p1", remoteServerId: "srv-1", status: "online" });
    expect(findExistingCalls()).toBe(1);
    expect(latest!.session).toBeNull();

    const activated = {
      status: 201, kind: "activated",
      lifecycle: {
        sessionId: "s-new", projectId: "p1", branch: "main", state: "active", purpose: "interactive", leaseHeld: false,
        activationKey: "k", activationAttempt: 1, activatedAt: 1, activationErrorCode: null, userEntryIndex: 0,
        expiredReason: null, expiredAt: null, pendingExpiresAt: null,
      },
      session: { id: "s-new", projectId: "p1", branch: "main", status: "running", permissionMode: "edit", agentType: "claude-code", model: null, processAlive: true },
    } as unknown as LifecycleResponse;
    start.mockResolvedValueOnce(activated);
    await act(async () => { await latest!.startConversation("do the thing"); });
    expect(start).toHaveBeenCalledTimes(2);
    expect(start.mock.calls[1][1].operationId).toBe(operationId);
    expect(readPendingSubmission(key)).toBeNull();

    // Refresh.
    const r = root!;
    await act(async () => { r.unmount(); });
    root = null;
    await mount();
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("a stale status answer for the session the user left reloads neither it nor the new one", async () => {
    // Both workspaces are on srv-1; hold each status recheck until released.
    const releases: (() => void)[] = [];
    getRemoteServers.mockImplementation(() => new Promise((resolve) => {
      releases.push(() => resolve([{ id: "srv-1", name: "mac-mini", status: "online" }] as never));
    }));
    await mount("a");
    expect(releases).toHaveLength(1);
    await mount("b");
    expect(releases).toHaveLength(2);
    expect(latest!.error).toBe(OFFLINE_TEXT);

    workerOnline = true;
    await act(async () => { releases[0](); await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(findExistingCalls("a")).toBe(1);
    expect(findExistingCalls("b")).toBe(1);

    // B's own recheck is still live and recovers B.
    await act(async () => { releases[1](); await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(findExistingCalls("a")).toBe(1);
    expect(findExistingCalls("b")).toBe(2);
    expect(latest!.error).toBeNull();
  });

  it("a status answer that lands after unmount starts nothing", async () => {
    let release!: () => void;
    getRemoteServers.mockImplementation(() => new Promise((resolve) => {
      release = () => resolve([{ id: "srv-1", name: "mac-mini", status: "online" }] as never);
    }));
    await mount();
    const r = root!;
    await act(async () => { r.unmount(); });
    root = null;
    workerOnline = true;
    await act(async () => { release(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(findExistingCalls()).toBe(1);
  });

  it("does not reopen the old session after the user chose New Conversation", async () => {
    await mount();
    await act(async () => { await latest!.startNewConversation(); });

    workerOnline = true;
    net.serverRowStatus = "online";
    await emit({ type: "remote-server:status", projectId: "p1", remoteServerId: "srv-1", status: "online" });

    expect(findExistingCalls()).toBe(1);
    expect(latest!.session).toBeNull();
  });

  it("a send into a linked session that could not load offline is refused, not started as a new session", async () => {
    await mount("main", LINKED);
    expect(latest!.error).toBe(OFFLINE_TEXT);

    let result: unknown = "unset";
    await act(async () => { result = await latest!.startConversation("do the thing"); });
    expect(result).toBeNull();
    expect(start).not.toHaveBeenCalled();
    expect(readPendingSubmission(workspaceKey("p1", "main", undefined))).toBeNull();
    expect(latest!.error).toBe(OFFLINE_TEXT);

    // Worker returns: the linked session loads, and the resend goes to it.
    workerOnline = true;
    net.serverRowStatus = "online";
    await emit({ type: "remote-server:status", projectId: "p1", remoteServerId: "srv-1", status: "online" });
    expect(latest!.session?.id).toBe(LINKED);
    expect(latest!.error).toBeNull();

    // Unpinning to the workspace has nothing to replay.
    await mount("main", null);
    expect(start).not.toHaveBeenCalled();
  });

  it("refresh while offline with a pending send, then the worker returns: settles and asks for a resend", async () => {
    writePendingSubmission({
      workspaceKey: workspaceKey("p1", "main", undefined),
      projectId: "p1", branch: "main", agentMode: "local",
      operationId: "op-1", sessionId: null, content: "do the thing", createdAt: Date.now(),
    });
    start.mockRejectedValue(new Error("Remote worker unreachable"));
    await mount();
    const startsAfterRefresh = start.mock.calls.length;
    expect(latest!.error).toBe(OFFLINE_TEXT);

    workerOnline = true;
    net.serverRowStatus = "online";
    await emit({ type: "remote-server:status", projectId: "p1", remoteServerId: "srv-1", status: "online" });

    expect(start).toHaveBeenCalledTimes(startsAfterRefresh);
    expect(latest!.isInitialized).toBe(true);
    expect(latest!.error).toBe("The machine is back online. Send your message again to retry it.");
    expect(readPendingSubmission(workspaceKey("p1", "main", undefined))?.operationId).toBe("op-1");
  });

  it("a send while the linked session is still loading after the worker returns is refused", async () => {
    await mount("main", LINKED);
    expect(latest!.error).toBe(OFFLINE_TEXT);

    // Hold the reload's history-window until released.
    let release!: () => void;
    fetchMock.mockImplementation(async (url) => {
      if (String(url).includes(`/api/agent-sessions/${LINKED}/history-window`)) {
        await new Promise<void>((resolve) => { release = resolve; });
      }
      return respond(url);
    });
    workerOnline = true;
    net.serverRowStatus = "online";
    await emit({ type: "remote-server:status", projectId: "p1", remoteServerId: "srv-1", status: "online" });
    expect(latest!.session).toBeNull();

    let result: unknown = "unset";
    await act(async () => { result = await latest!.startConversation("do the thing"); });
    expect(result).toBeNull();
    expect(start).not.toHaveBeenCalled();
    expect(readPendingSubmission(workspaceKey("p1", "main", undefined))).toBeNull();

    await act(async () => { release(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(latest!.session?.id).toBe(LINKED);
  });

  it("a superseded load finishing first does not lift the send guard for the session that replaced it", async () => {
    const LINKED_B = "remote-srv-1-p1-def";
    workerOnline = true;
    const held = new Map<string, () => void>();
    fetchMock.mockImplementation(async (url) => {
      const id = /\/api\/agent-sessions\/([^/]+)\/history-window/.exec(String(url))?.[1];
      if (id) await new Promise<void>((resolve) => { held.set(id, resolve); });
      return respond(url);
    });

    await mount("main", LINKED);
    await mount("main", LINKED_B);
    expect([...held.keys()]).toEqual([LINKED, LINKED_B]);

    // A's (now stale) load ends first.
    await act(async () => { held.get(LINKED)!(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(latest!.session).toBeNull();

    let result: unknown = "unset";
    await act(async () => { result = await latest!.startConversation("do the thing"); });
    expect(result).toBeNull();
    expect(start).not.toHaveBeenCalled();
    expect(readPendingSubmission(workspaceKey("p1", "main", undefined))).toBeNull();

    await act(async () => { held.get(LINKED_B)!(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(latest!.session?.id).toBe(LINKED_B);
  });
});
