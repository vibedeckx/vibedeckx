import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDefaultsSettings } from "@/lib/api";

const api = vi.hoisted(() => ({
  getAgentDefaults: vi.fn(),
  updateAgentDefaults: vi.fn(),
  recordLastUsedAgent: vi.fn(),
}));
vi.mock("@/lib/api", () => api);

import {
  __resetAgentDefaultsForTests,
  agentDefaultsScope,
  noteAgentManuallyUsed,
  refreshAgentDefaults,
  saveAgentDefaults,
  setAgentDefaultsUser,
  settleDefaultAgentType,
} from "./use-agent-defaults";

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const LAST: AgentDefaultsSettings = { mode: "last", fixedAgentType: "claude-code", lastUsedAgentType: null };
const FIXED_FX: AgentDefaultsSettings = { mode: "fixed", fixedAgentType: "fx", lastUsedAgentType: null };

describe("agent defaults store", () => {
  beforeEach(() => {
    __resetAgentDefaultsForTests();
    api.getAgentDefaults.mockReset();
    api.updateAgentDefaults.mockReset();
    api.recordLastUsedAgent.mockReset();
  });
  afterEach(() => __resetAgentDefaultsForTests());

  it("a read that left before a save cannot put the old value back", async () => {
    const read = deferred<AgentDefaultsSettings>();
    api.getAgentDefaults.mockReturnValueOnce(read.promise);
    api.updateAgentDefaults.mockResolvedValueOnce(FIXED_FX);

    const refreshing = refreshAgentDefaults();
    await saveAgentDefaults({ mode: "fixed", fixedAgentType: "fx" });
    read.resolve(LAST);
    await refreshing;

    expect(await settleDefaultAgentType()).toBe("fx");
  });

  it("a read that left before a last-used record cannot undo it", async () => {
    api.getAgentDefaults.mockResolvedValueOnce(LAST);
    await refreshAgentDefaults();

    const read = deferred<AgentDefaultsSettings>();
    api.getAgentDefaults.mockReturnValueOnce(read.promise);
    api.recordLastUsedAgent.mockResolvedValueOnce({ ...LAST, lastUsedAgentType: "codex" });
    const refreshing = refreshAgentDefaults();
    noteAgentManuallyUsed("codex", agentDefaultsScope());
    read.resolve(LAST);
    await refreshing;

    expect(await settleDefaultAgentType()).toBe("codex");
  });

  it("drops the previous user's value and in-flight read on account switch", async () => {
    setAgentDefaultsUser("user-a");
    api.getAgentDefaults.mockResolvedValueOnce(FIXED_FX);
    await refreshAgentDefaults();
    expect(await settleDefaultAgentType()).toBe("fx");

    // A read issued for user A lands after the switch to user B.
    const staleRead = deferred<AgentDefaultsSettings>();
    api.getAgentDefaults.mockReturnValueOnce(staleRead.promise);
    const stale = refreshAgentDefaults();
    setAgentDefaultsUser("user-b");
    staleRead.resolve(FIXED_FX);
    await stale;

    api.getAgentDefaults.mockResolvedValueOnce(LAST);
    expect(await settleDefaultAgentType()).toBe("claude-code");
    expect(api.getAgentDefaults).toHaveBeenCalledTimes(3);
  });

  it("a send waits for a revalidation already out, not the cached value", async () => {
    api.getAgentDefaults.mockResolvedValueOnce(LAST);
    await refreshAgentDefaults();

    // New Conversation revalidates; another machine has switched to fx.
    const read = deferred<AgentDefaultsSettings>();
    api.getAgentDefaults.mockReturnValueOnce(read.promise);
    void refreshAgentDefaults();
    const settling = settleDefaultAgentType();
    read.resolve(FIXED_FX);

    expect(await settling).toBe("fx");
  });

  it("a read issued while a last-used record is pending waits for it", async () => {
    api.getAgentDefaults.mockResolvedValueOnce(LAST);
    await refreshAgentDefaults();

    const write = deferred<AgentDefaultsSettings>();
    api.recordLastUsedAgent.mockReturnValueOnce(write.promise);
    noteAgentManuallyUsed("codex", agentDefaultsScope());
    // The server answers with the pre-write row until the write lands.
    let written = false;
    api.getAgentDefaults.mockImplementation(async () =>
      written ? { ...LAST, lastUsedAgentType: "codex" } : LAST);
    const refreshing = refreshAgentDefaults();
    await Promise.resolve();
    expect(api.getAgentDefaults).toHaveBeenCalledTimes(1);

    written = true;
    write.resolve({ ...LAST, lastUsedAgentType: "codex" });
    await refreshing;
    expect(api.getAgentDefaults).toHaveBeenCalledTimes(2);
    expect(await settleDefaultAgentType()).toBe("codex");
  });

  it("does not record a hand start that finishes after an account switch", async () => {
    setAgentDefaultsUser("user-a");
    const scopeA = agentDefaultsScope();
    setAgentDefaultsUser("user-b");
    api.getAgentDefaults.mockResolvedValueOnce(LAST);
    await refreshAgentDefaults();

    noteAgentManuallyUsed("codex", scopeA);

    expect(api.recordLastUsedAgent).not.toHaveBeenCalled();
    expect(await settleDefaultAgentType()).toBe("claude-code");
  });

  it("falls back to Claude Code when the load fails", async () => {
    api.getAgentDefaults.mockRejectedValueOnce(new Error("offline"));
    expect(await settleDefaultAgentType()).toBe("claude-code");
  });
});
