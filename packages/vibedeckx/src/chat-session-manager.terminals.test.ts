import { describe, expect, it, vi } from "vitest";
import { ChatSessionManager } from "./chat-session-manager.js";
import type { AgentSessionManager } from "./agent-session-manager.js";
import type { RemotePatchCache } from "./remote-patch-cache.js";
import type { RemoteExecutorInfo } from "./server-types.js";
import type { Storage } from "./storage/types.js";
import type { EventBus } from "./event-bus.js";
import type { ProxyResult } from "./utils/remote-proxy.js";

const proxy = vi.hoisted(() => ({ calls: [] as Array<{ serverId: string; path: string; body: unknown }> }));
vi.mock("./utils/remote-proxy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./utils/remote-proxy.js")>()),
  proxyToRemoteAuto: vi.fn(async (serverId: string, _method: string, path: string, body: unknown): Promise<ProxyResult> => {
    proxy.calls.push({ serverId, path, body });
    return { ok: true, status: 201, data: { terminal: { id: "t9", name: "Terminal", cwd: "/gpu/repo/.worktrees/dev" } } };
  }),
}));

type Tool = {
  execute?: (input: unknown, options: unknown) => Promise<unknown>;
  needsApproval?: (input: unknown, options: unknown) => boolean | Promise<boolean>;
};

/**
 * Main Chat's terminal tools: listTerminals names each terminal's machine and
 * the machines to open one on; openTerminal opens a shell like the Terminal
 * tab's + button does, asking first only in a stream nobody is watching.
 */
describe("Main Chat terminal tools", () => {
  function setup(opts: { userPresent?: boolean; confirmedPlan?: boolean } = {}) {
    proxy.calls = [];
    const storage = {
      projectRemotes: {
        getByProject: vi.fn(async () => [
          { remote_server_id: "dev", remote_path: "/dev/repo", server_name: "dev-box" },
          { remote_server_id: "gpu", remote_path: "/gpu/repo", server_name: "gpu-server" },
        ]),
      },
      remoteExecutorProcesses: { insert: vi.fn(async () => {}) },
    } as unknown as Storage;
    const remoteExecutorMap = new Map<string, RemoteExecutorInfo>([
      ["remote-terminal-a", { remoteServerId: "gpu", remoteProcessId: "a", executorId: "", projectId: "p1", branch: "dev" }],
      ["remote-terminal-other-branch", { remoteServerId: "dev", remoteProcessId: "b", executorId: "", projectId: "p1", branch: "main" }],
    ]);
    const reverseConnectManager = { isConnected: (id: string) => id === "gpu", getMachineId: () => undefined };
    const manager = new ChatSessionManager(
      storage, {} as unknown as AgentSessionManager, new Map(), remoteExecutorMap, {} as RemotePatchCache,
      reverseConnectManager as never,
    );
    const emit = vi.fn();
    manager.setEventBus({ emit, subscribe: () => () => {} } as unknown as EventBus);
    const sessionId = manager.getOrCreateSession("p1", "dev", "u1");
    const session = manager.getSession(sessionId)! as unknown as {
      turn: unknown;
      planState: { current: unknown; confirmedPlanId: string | null };
    };
    session.turn = { id: "turn-1", userPresent: opts.userPresent ?? true };
    if (opts.confirmedPlan) {
      session.planState.current = { planId: "plan-1", goal: "g", completionCriteria: ["c"], steps: [{ id: "s1", title: "Pull on gpu", status: "in_progress" }] };
      session.planState.confirmedPlanId = "plan-1";
    }
    const tools = (manager as unknown as {
      createTools: (projectId: string, branch: string | null, sessionId?: string) => Record<string, Tool>;
    }).createTools("p1", "dev", sessionId);
    return { tools, remoteExecutorMap, emit, storage };
  }
  const call = { toolCallId: "call-1", messages: [] };

  it("lists this workspace's terminals with their machine, and the machines to open one on", async () => {
    const { tools } = setup();
    expect(await tools.listTerminals.execute!({}, call)).toEqual({
      terminals: [{ id: "remote-terminal-a", remoteId: "gpu", machineName: "gpu-server", branch: "dev" }],
      machines: [
        { remoteId: "dev", machineName: "dev-box", primary: true, online: false },
        { remoteId: "gpu", machineName: "gpu-server", primary: false, online: true },
      ],
    });
  });

  it("opens a shell on the named machine in this workspace, registers it and announces it", async () => {
    const { tools, remoteExecutorMap, emit } = setup();
    const result = await tools.openTerminal.execute!({ remoteId: "gpu" }, call);
    expect(proxy.calls).toEqual([{ serverId: "gpu", path: "/api/path/terminals", body: { path: "/gpu/repo", branch: "dev" } }]);
    expect(result).toEqual({ success: true, terminalId: "remote-terminal-t9", remoteId: "gpu", machineName: "gpu-server", cwd: "/gpu/repo/.worktrees/dev" });
    expect(remoteExecutorMap.get("remote-terminal-t9")).toMatchObject({ remoteServerId: "gpu", projectId: "p1", branch: "dev" });
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      type: "terminal:opened", projectId: "p1", branch: "dev",
      terminal: expect.objectContaining({ id: "remote-terminal-t9", remoteServerId: "gpu", machineName: "gpu-server" }),
    }));
  });

  it("opens on the primary machine when none is named", async () => {
    const { tools } = setup();
    await tools.openTerminal.execute!({}, call);
    expect(proxy.calls[0].serverId).toBe("dev");
  });

  it("refuses a machine the project is not linked to, without reaching any", async () => {
    const { tools } = setup();
    const result = await tools.openTerminal.execute!({ remoteId: "elsewhere" }, call) as { success: boolean; message: string };
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/not linked.*listTerminals/);
    expect(proxy.calls).toEqual([]);
  });

  it("asks first only when nobody is watching and no confirmed plan is being carried out", async () => {
    expect(await setup({ userPresent: true }).tools.openTerminal.needsApproval!({}, call)).toBe(false);
    expect(await setup({ userPresent: false }).tools.openTerminal.needsApproval!({}, call)).toBe(true);
    expect(await setup({ userPresent: false, confirmedPlan: true }).tools.openTerminal.needsApproval!({}, call)).toBe(false);
  });
});
