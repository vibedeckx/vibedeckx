import { describe, expect, it, vi } from "vitest";
import { ChatSessionManager } from "./chat-session-manager.js";
import type { AgentSessionManager } from "./agent-session-manager.js";
import type { RemoteExecutorMonitor } from "./remote-executor-monitor.js";
import type { RemotePatchCache } from "./remote-patch-cache.js";
import type { RemoteExecutorProcessRow, Storage } from "./storage/types.js";

/**
 * Executors run on machines, so Main Chat's status read must come from the
 * hub's record of remote runs — the same source as the Executor panel — and
 * not from the hub's own (always empty) executor_processes.
 */
describe("Main Chat getExecutorStatus", () => {
  function makeTools(lastRun: RemoteExecutorProcessRow | undefined, output?: string) {
    const getLocal = vi.fn(async () => undefined);
    const storage = {
      workspaceRegistry: { getWorkspaceByProjectBranch: vi.fn(async () => ({ id: "ws-1" })) },
      executors: {
        getByWorkspaceId: vi.fn(async () => [
          { id: "e-build", name: "build", command: "npm run build", lifecycle: "oneshot" },
        ]),
      },
      executorProcesses: { getLastByExecutorId: getLocal },
      remoteExecutorProcesses: { getLastByExecutorId: vi.fn(async () => lastRun) },
    } as unknown as Storage;
    const manager = new ChatSessionManager(
      storage,
      {} as AgentSessionManager,
      new Map(),
      new Map(),
      {} as RemotePatchCache,
    );
    manager.setRemoteExecutorMonitor({
      getRecentOutput: vi.fn((id: string) => (id === lastRun?.local_process_id ? output : undefined)),
    } as unknown as RemoteExecutorMonitor);
    const tools = (manager as unknown as {
      createTools: (projectId: string, branch: string | null) => Record<string, {
        execute?: (input: unknown, options: unknown) => Promise<unknown>;
      }>;
    }).createTools("p1", "dev");
    const status = async () => (await tools.getExecutorStatus.execute?.(
      { tailLines: 2 },
      { toolCallId: "s", messages: [], abortSignal: new AbortController().signal },
    )) as { executors: Array<Record<string, unknown>> };
    return { status, getLocal };
  }

  const row = (over: Partial<RemoteExecutorProcessRow> = {}): RemoteExecutorProcessRow => ({
    local_process_id: "remote-e-build-rp1", remote_server_id: "srv", remote_process_id: "rp1",
    executor_id: "e-build", project_id: "p1", branch: "dev",
    started_at: "2026-11-29 05:00:00", status: "completed", exit_code: 0,
    finished_at: "2026-11-29 05:01:00", machine_id: null, ...over,
  });

  it("reports a run on a machine with its exit code, machine and recent output", async () => {
    const { status, getLocal } = makeTools(row(), "step 1\nstep 2\nstep 3\n");
    const [build] = (await status()).executors;
    expect(build).toMatchObject({
      name: "build", status: "completed", exitCode: 0, target: "srv",
      recentOutput: "step 3\n",
    });
    expect(getLocal).not.toHaveBeenCalled();
  });

  it("still says never started when no machine has run it", async () => {
    const { status } = makeTools(undefined);
    expect((await status()).executors[0]).toMatchObject({ status: "never_started" });
  });

  it("says the output expired when the hub never saw it", async () => {
    const { status } = makeTools(row({ status: "running", exit_code: null, finished_at: null }));
    expect((await status()).executors[0]).toMatchObject({
      status: "running", recentOutput: expect.stringMatching(/no buffered output/),
    });
  });
});
