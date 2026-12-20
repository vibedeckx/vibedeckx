import { describe, expect, it, vi } from "vitest";
import { ApprovalEditsError, ChatSessionManager } from "./chat-session-manager.js";
import type { AgentSessionManager } from "./agent-session-manager.js";
import type { RemotePatchCache } from "./remote-patch-cache.js";
import type { Storage } from "./storage/types.js";
import type { EventBus } from "./event-bus.js";

type Tool = {
  execute?: (input: unknown, options: unknown) => Promise<unknown>;
  needsApproval?: (input: unknown, options: unknown) => boolean | Promise<boolean>;
};
type Result = { success: boolean; message: string; editedByUser?: boolean; executor?: Record<string, unknown> };

/**
 * Commander's createExecutor: an executor exists only after the user confirmed
 * its card — in every stream, plan or no plan — and is created as the card
 * read when they confirmed, edits included.
 */
describe("Commander createExecutor", () => {
  function setup(opts: { userPresent?: boolean; confirmedPlan?: boolean } = {}) {
    const rows: Array<Record<string, unknown>> = [{ id: "e1", name: "Build", command: "pnpm build" }];
    const create = vi.fn(async (row: Record<string, unknown>) => { rows.push(row); return row; });
    const storage = {
      workspaceRegistry: { getWorkspaceByProjectBranch: vi.fn(async () => ({ id: "ws1" })) },
      executors: { getByWorkspaceId: vi.fn(async () => rows), create },
    } as unknown as Storage;
    const manager = new ChatSessionManager(
      storage, {} as unknown as AgentSessionManager, new Map(), new Map(), {} as RemotePatchCache, null as never,
    );
    const emit = vi.fn();
    manager.setEventBus({ emit, subscribe: () => () => {} } as unknown as EventBus);
    const sessionId = manager.getOrCreateSession("p1", "dev", "u1");
    const session = manager.getSession(sessionId)! as unknown as {
      turn: { id: string; userPresent: boolean; startedWork: boolean };
      planState: { current: unknown; confirmedPlanId: string | null };
      pendingApproval: unknown;
      store: { entries: Array<Record<string, unknown>> };
    };
    session.turn = { id: "turn-1", userPresent: opts.userPresent ?? true, startedWork: false };
    if (opts.confirmedPlan) {
      session.planState.current = { planId: "plan-1", goal: "g", completionCriteria: ["c"], steps: [{ id: "s1", title: "Add a test executor", status: "in_progress" }] };
      session.planState.confirmedPlanId = "plan-1";
    }
    const tools = (manager as unknown as {
      createTools: (projectId: string, branch: string | null, sessionId?: string) => Record<string, Tool>;
    }).createTools("p1", "dev", sessionId);
    /** Park calls on their cards the way runStream does, so the user can decide them ("a1", "a2", ...). */
    const park = (...toolCallIds: string[]) => {
      const ids = toolCallIds.map((_, i) => `a${i + 1}`);
      ids.forEach((id, i) => {
        session.store.entries[i] = { type: "tool_approval_request", tool: "createExecutor", input: {}, approvalId: id, timestamp: 0 };
      });
      session.pendingApproval = {
        // "other" stays undecided, so deciding these does not resume a stream.
        baseMessages: [], responseMessages: [], approvalIds: [...ids, "other"], decisions: new Map(),
        entryIndexByApprovalId: new Map(ids.map((id, i) => [id, i])),
        toolCallIdByApprovalId: new Map(ids.map((id, i) => [id, toolCallIds[i]])),
      };
    };
    /** Propose, show the card, and have the user confirm it as proposed. */
    const confirm = async (proposalInput: unknown) => {
      await tools.createExecutor.needsApproval!(proposalInput, call);
      park("call-1");
      manager.resolveToolApproval(sessionId, "a1", true);
    };
    return { tools, create, emit, manager, sessionId, session, park, confirm, rows };
  }
  const call = { toolCallId: "call-1", messages: [] };
  const input = { name: "Test", command: "uv run pytest" };

  it("always asks the user, even in a stream carrying out a confirmed plan", async () => {
    expect(await setup().tools.createExecutor.needsApproval!(input, call)).toBe(true);
    expect(await setup({ userPresent: false }).tools.createExecutor.needsApproval!(input, call)).toBe(true);
    expect(await setup({ userPresent: false, confirmedPlan: true }).tools.createExecutor.needsApproval!(input, call)).toBe(true);
  });

  it("creates the confirmed executor in this workspace, announces it, and counts it as work", async () => {
    const { tools, create, emit, session, confirm } = setup();
    await confirm({ ...input, lifecycle: "service", cwd: "api" });
    const result = await tools.createExecutor.execute!(input, call) as Result;
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      project_id: "p1", workspace_id: "ws1", name: "Test", command: "uv run pytest",
      executor_type: "command", prompt_provider: null, cwd: "api", pty: true, lifecycle: "service",
    }));
    expect(result.success).toBe(true);
    expect(result.message).toMatch(/NOT been run/);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "executor:changed", projectId: "p1", branch: "dev", change: "created" }));
    expect(session.turn.startedWork).toBe(true);
  });

  it("creates nothing for a call no card was shown for", async () => {
    const { tools, create } = setup();
    const result = await tools.createExecutor.execute!(input, call) as Result;
    expect(result.success).toBe(false);
    expect(create).not.toHaveBeenCalled();
  });

  it("creates nothing while the card is up and the user has not confirmed", async () => {
    const { tools, create, park } = setup();
    await tools.createExecutor.needsApproval!(input, call);
    expect((await tools.createExecutor.execute!(input, call) as Result).success).toBe(false);
    park("call-1");
    const result = await tools.createExecutor.execute!(input, call) as Result;
    expect(result).toMatchObject({ success: false, message: expect.stringMatching(/not confirmed/) });
    expect(create).not.toHaveBeenCalled();
  });

  it("stores only one of two same-named proposals confirmed together", async () => {
    const { tools, create, manager, sessionId, park, rows } = setup();
    const second = { toolCallId: "call-2", messages: [] };
    await tools.createExecutor.needsApproval!(input, call);
    await tools.createExecutor.needsApproval!({ name: "test", command: "npm test" }, second);
    park("call-1", "call-2");
    manager.resolveToolApproval(sessionId, "a1", true);
    manager.resolveToolApproval(sessionId, "a2", true);
    // As the SDK runs approved calls: in parallel.
    const results = await Promise.all([
      tools.createExecutor.execute!(input, call),
      tools.createExecutor.execute!({ name: "test", command: "npm test" }, second),
    ]) as Result[];
    expect(results.map((r) => r.success)).toEqual([true, false]);
    expect(results[1].message).toMatch(/Not created.*already exists/);
    expect(create).toHaveBeenCalledTimes(1);
    expect(rows.filter((row) => String(row.name).toLowerCase() === "test")).toHaveLength(1);
  });

  it("creates it once: a replayed call finds no confirmation left", async () => {
    const { tools, create, confirm } = setup();
    await confirm(input);
    await tools.createExecutor.execute!(input, call);
    const again = await tools.createExecutor.execute!(input, call) as Result;
    expect(again.success).toBe(false);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("shows no card for a name already taken, and says which executor has it", async () => {
    const { tools, create } = setup();
    const taken = { name: "build", command: "make" };
    expect(await tools.createExecutor.needsApproval!(taken, call)).toBe(false);
    const result = await tools.createExecutor.execute!(taken, call) as Result;
    expect(result.message).toMatch(/"Build" already exists.*pnpm build.*Nothing was created/);
    expect(create).not.toHaveBeenCalled();
  });

  it("fills a proposal in from a preset, keeping what the call overrides", async () => {
    const { tools, create, confirm } = setup();
    await confirm({ preset: "dev-server", command: "npm run dev" });
    await tools.createExecutor.execute!({}, call);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ name: "Dev Server", command: "npm run dev", lifecycle: "service" }));
  });

  it("makes a prompt preset a one-shot agent run", async () => {
    const { tools, create, confirm } = setup();
    await confirm({ preset: "git-commit", lifecycle: "service" });
    await tools.createExecutor.execute!({}, call);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      name: "Git commit", executor_type: "prompt", prompt_provider: "claude", lifecycle: "oneshot", pty: true,
    }));
  });

  it("creates what the user edited on the card, and tells the model it changed", async () => {
    const { tools, create, manager, sessionId, session, park } = setup();
    await tools.createExecutor.needsApproval!(input, call);
    park("call-1");
    manager.resolveToolApproval(sessionId, "a1", true, { name: "Unit tests", command: "uv run pytest -q", cwd: null, lifecycle: "oneshot" });
    expect(session.store.entries[0]).toMatchObject({ resolved: "approved", input: { name: "Unit tests", command: "uv run pytest -q" } });
    const result = await tools.createExecutor.execute!(input, call) as Result;
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ name: "Unit tests", command: "uv run pytest -q" }));
    expect(result.editedByUser).toBe(true);
  });

  it("does not report an unchanged confirmation as edited", async () => {
    const { tools, manager, sessionId, park } = setup();
    await tools.createExecutor.needsApproval!(input, call);
    park("call-1");
    manager.resolveToolApproval(sessionId, "a1", true, { name: "Test", command: "uv run pytest", cwd: null, lifecycle: "oneshot" });
    const result = await tools.createExecutor.execute!(input, call) as Result;
    expect(result.editedByUser).toBeUndefined();
  });

  it("rejects edits that leave no command and keeps the card open", async () => {
    const { tools, manager, sessionId, session, park } = setup();
    await tools.createExecutor.needsApproval!(input, call);
    park("call-1");
    expect(() => manager.resolveToolApproval(sessionId, "a1", true, { command: "  " })).toThrow(ApprovalEditsError);
    expect(session.store.entries[0].resolved).toBeUndefined();
  });

  it("refuses a name the user edited into one that is taken", async () => {
    const { tools, create, manager, sessionId, park } = setup();
    await tools.createExecutor.needsApproval!(input, call);
    park("call-1");
    manager.resolveToolApproval(sessionId, "a1", true, { name: "Build" });
    const result = await tools.createExecutor.execute!(input, call) as Result;
    expect(result.message).toMatch(/Not created.*already exists/);
    expect(create).not.toHaveBeenCalled();
  });

  it("forgets a declined proposal", async () => {
    const { tools, create, manager, sessionId, park } = setup();
    await tools.createExecutor.needsApproval!(input, call);
    park("call-1");
    manager.resolveToolApproval(sessionId, "a1", false);
    await tools.createExecutor.execute!(input, call);
    expect(create).not.toHaveBeenCalled();
  });

  it("takes edits only on an executor proposal", () => {
    const { manager, sessionId, park } = setup();
    park("some-other-call");
    expect(() => manager.resolveToolApproval(sessionId, "a1", true, { name: "x" })).toThrow(ApprovalEditsError);
  });
});
