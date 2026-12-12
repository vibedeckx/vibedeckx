import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createSqliteStorage } from "./storage/sqlite.js";
import { AgentSessionManager } from "./agent-session-manager.js";
import { getProvider } from "./providers/index.js";
import type { Storage } from "./storage/types.js";
import * as sessionMcp from "./session-tools-mcp.js";
import type { AgentMessage } from "./agent-types.js";
import { FX_PLAN_MODE_INSTRUCTIONS } from "./protocol/fx/codec.js";

// A real stdio child process and real SQLite, with only the external fx binary
// replaced. This exercises manager close/Stop/wake/state/turn_end ordering.
const fakeAcp = String.raw`
const fs = require('node:fs');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = x => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...x }) + '\n');
let active, timer;
const activeText = () => active?.params.prompt.map(p => p.text || '').join('');
process.on('SIGTERM', () => process.exit(0));
rl.on('line', line => {
 if (!line) return;
 const m = JSON.parse(line);
 fs.appendFileSync(process.env.FX_TEST_LOG, JSON.stringify({ ...m, pid: process.pid, model: process.env.FX_TEST_MODEL }) + '\n');
 if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1 } });
 if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 'native-' + process.pid, modes: { currentModeId: 'full-access' } } });
 if (m.method === 'session/cancel' && active) {
   if (activeText() === 'IGNORE_CANCEL') return;
   clearTimeout(timer); send({ id: active.id, result: { stopReason: activeText() === 'CANCEL_RACE' ? 'end_turn' : 'cancelled' } }); active = null;
 }
 if (m.id === 'approval' && m.result && active) { send({ id: active.id, result: { stopReason: 'end_turn' } }); active = null; }
 if (m.method === 'session/prompt') {
   if (active) { send({ id: m.id, error: { code: -32600, message: 'Concurrent prompt' } }); return; }
   active = m;
   const text = m.params.prompt.map(p => p.text || '').join('');
   if (text === 'APPROVAL') { send({ id: 'approval', method: 'session/request_permission', params: { sessionId: m.params.sessionId, toolCall: { toolCallId: 'mcp', name: 'mcp_vibedeckx_propose_task', rawInput: { tasks: [] } }, options: [{ optionId: 'deny', kind: 'reject_once' }] } }); return; }
   if (text.startsWith('TOOLS_')) {
     for (const name of ['shell', 'subagent']) send({ method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: name, name, rawInput: { action: 'run', command: 'sleep 30' }, status: 'in_progress' } } });
     if (text === 'TOOLS_ERROR') { send({ id: m.id, error: { code: -32000, message: 'Failed with tools in progress' } }); active = null; return; }
   }
   if (text === 'IGNORE_CANCEL') return;
   if (text === 'PROMPT_ERROR') { send({ id: m.id, error: { code: -32000, message: 'Rate limit' } }); active = null; return; }
   if (text === 'PROMPT_LOGIN') { send({ id: m.id, error: { code: -32000, message: 'fx login is selected but unavailable. Run fx login to reconnect.' } }); active = null; return; }
   if (text === 'CRASH') { process.exit(1); }
   if (text === 'MALFORMED') { process.stdout.write('broken-json\n'); return; }
   if (text === 'MESSAGE_IDS') {
     for (const [messageId, text] of [['n', '[context] skill descriptions shortened: 19; source=compiled default\n'], ['a', 'first'], ['a', ' reply'], ['b', 'second']]) {
       send({ method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } } } });
     }
     send({ id: m.id, result: { stopReason: 'end_turn' } }); active = null; return;
   }
   timer = setTimeout(() => {
     if (text === 'TOOLS_REPORT') {
       for (const text of ['Sent to child', 'CHILD_DONE', 'CHILD_DONE']) send({ method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'subagent', status: 'completed', content: [{ type: 'content', content: { type: 'text', text } }] } } });
     }
     for (const [kind, text] of [['agent_thought_chunk', 'think '], ['agent_thought_chunk', 'more'], ['agent_message_chunk', 'ans'], ['agent_message_chunk', 'wer']]) {
       send({ method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: kind, content: { type: 'text', text } } } });
     }
     send({ id: m.id, result: { stopReason: 'end_turn' } }); active = null;
   }, text === 'TOOLS_CANCEL' || text === 'HOLD' || text === 'CANCEL_RACE' ? 2000 : 20);
 }
});
`;

describe("fx manager lifecycle", () => {
  let dir: string, storage: Storage, manager: AgentSessionManager, log: string;
  const provider = getProvider("fx");
  const waitFor = async (fn: () => Promise<boolean> | boolean) => {
    const end = Date.now() + 5000;
    while (!await fn()) {
      if (Date.now() > end) throw new Error("Timed out waiting for manager state");
      await new Promise(r => setTimeout(r, 10));
    }
  };
  const entries = async (id: string): Promise<AgentMessage[]> => (await storage.agentSessions.getEntries(id)).map(e => JSON.parse(e.data));
  const wire = (): Array<{ method: string; pid: number; model: string; params: { sessionId?: string; prompt?: Array<{ text: string }> } }> => {
    try { return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)); } catch { return []; }
  };
  const newSession = () => manager.createNewSession("p", null, dir, false, "edit", "fx", false, false, { model: "old-model" });
  const completed = (id: string, count: number) => waitFor(async () => (await entries(id)).filter(e => e.type === "turn_end").length === count);
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "fx-manager-")); log = join(dir, "wire.jsonl");
    execFileSync("git", ["init", "-q", dir]);
    storage = await createSqliteStorage(join(dir, "db.sqlite"));
    await storage.projects.create({ id: "p", name: "p", path: dir });
    manager = new AgentSessionManager(storage);
    manager.suppressTitleGeneration = true;
    vi.spyOn(provider, "buildSpawnConfig").mockImplementation((_cwd, _mode, _cross, model) => ({ command: process.execPath, args: ["-e", fakeAcp], env: { FX_TEST_LOG: log, FX_TEST_MODEL: model ?? "default" } }));
  });
  afterEach(async () => { for (const row of await storage.agentSessions.getAll()) await manager.stopSessionAndWait(row.id); await manager.shutdown(); await storage.close(); vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

  it.each(["claude-code", "codex"] as const)("replays product history from %s without a source native ID, then switches back", async other => {
    // Keep initialization unsent so the source has no native ID at all,
    // independent of how quickly the child starts on the test machine.
    const initialization = vi.spyOn(provider, "getInitializationMessages").mockReturnValue(null);
    const id = await newSession();
    await manager.stopSessionAndWait(id);
    initialization.mockRestore();
    expect(await storage.agentSessions.getNativeSessionIds(id)).toEqual([]);
    await manager.switchAgentType(id, other);
    await storage.agentSessions.upsertEntry(id, 20, JSON.stringify({ type: "user", content: "SOURCE_ONLY_MARKER", timestamp: 1 }));
    await storage.agentSessions.upsertEntry(id, 21, JSON.stringify({ type: "turn_end", timestamp: 2, outcome: "completed" }));
    await manager.setModel(id, "other-model");
    expect(await manager.switchAgentType(id, "fx")).toBe("ok");
    expect((await storage.agentSessions.getById(id))?.model).toBeNull();
    await manager.sendUserMessage(id, "continue", dir);
    await waitFor(() => wire().some(m => m.method === "session/prompt" && JSON.stringify(m.params.prompt).includes("SOURCE_ONLY_MARKER")));
    await waitFor(() => manager.getSession(id)?.status === "stopped");
    await manager.setModel(id, "fx-model");
    expect(await manager.switchAgentType(id, other)).toBe("ok");
    expect((await storage.agentSessions.getById(id))?.model).toBeNull();
    expect(JSON.stringify(await entries(id))).toContain("SOURCE_ONLY_MARKER");
    expect(wire().filter(m => m.method === "session/prompt").at(-1)?.model).toBe("default");
  });

  it("hides the [context] notice and keeps each fx messageId in its own entry", async () => {
    const id = await newSession();
    await manager.sendUserMessage(id, "MESSAGE_IDS", dir);
    await completed(id, 1);
    const assistant = (await entries(id)).filter(e => e.type === "assistant").map(e => e.content);
    expect(assistant).toEqual(["first reply", "second"]);
  });

  it("sends only the inclusive branch history to a fresh fx native session", async () => {
    const source = await newSession();
    await manager.sendUserMessage(source, "BEFORE_CUTOFF", dir); await completed(source, 1);
    const cutoff = (await storage.agentSessions.getEntries(source)).find(e => JSON.parse(e.data).type === "turn_end")!.entry_index;
    await manager.sendUserMessage(source, "AFTER_CUTOFF", dir); await completed(source, 2);
    const result = await manager.branchSession(source, "fx", { upToEntryIndex: cutoff });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    await manager.sendUserMessage(result.sessionId, "branch follow-up", dir);
    await completed(result.sessionId, 2);
    const parentNative = (await storage.agentSessions.getNativeSessionIds(source))[0].native_session_id;
    const childNative = (await storage.agentSessions.getNativeSessionIds(result.sessionId))[0].native_session_id;
    expect(childNative).not.toBe(parentNative);
    const replay = wire().filter(m => m.method === "session/prompt" && m.params.sessionId === childNative);
    expect(replay).toHaveLength(1);
    expect(JSON.stringify(replay)).toContain("BEFORE_CUTOFF");
    expect(JSON.stringify(replay)).not.toContain("AFTER_CUTOFF");
    expect(manager.getSession(result.sessionId)?.branchedFromEntryIndex).toBe(cutoff);
  });

  it("passes freshly minted MCP configuration through initialization on each spawn", async () => {
    manager.hostsSessionTools = true;
    manager.localApiOrigin = "http://127.0.0.1:9999";
    const mint = vi.spyOn(sessionMcp, "mintSessionToolsMcpConfig")
      .mockResolvedValueOnce({ url: "http://127.0.0.1:9999/api/session-mcp", token: "first-token" })
      .mockResolvedValueOnce({ url: "http://127.0.0.1:9999/api/session-mcp", token: "renewed-token" });
    const init = vi.spyOn(provider, "getInitializationMessages");
    const id = await newSession();
    await manager.sendUserMessage(id, "first", dir); await completed(id, 1);
    await (manager as unknown as { hibernateSession(id: string): Promise<boolean> }).hibernateSession(id);
    await manager.sendUserMessage(id, "wake", dir); await completed(id, 2);
    expect(mint).toHaveBeenCalledTimes(2);
    const tokens = init.mock.calls.filter(c => c[1]).map(c => c[1]?.sessionToolsMcp?.token);
    expect(tokens).toEqual(["first-token", "renewed-token"]);
    const requests = readFileSync(log, "utf8").trim().split("\n").map(l => JSON.parse(l)).filter(m => m.method === "session/new");
    expect(requests.map(m => m.params.mcpServers[0].headers[0].value)).toEqual(["Bearer first-token", "Bearer renewed-token"]);
  });

  it("cancels unexpected fx approval requests and records an error without a card", async () => {
    const id = await newSession();
    await manager.sendUserMessage(id, "APPROVAL", dir);
    await completed(id, 1);
    const history = await entries(id);
    expect(history.some(e => e.type === "error" && e.message.includes("full-access"))).toBe(true);
    expect(history.some(e => e.type === "approval_request")).toBe(false);
    const messages = readFileSync(log, "utf8").trim().split("\n").map(l => JSON.parse(l));
    expect(messages.find(m => m.id === "approval").result).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it.each(["TOOLS_SUCCESS", "TOOLS_CANCEL", "TOOLS_ERROR"])("returns to stopped after tools were in progress: %s", async scenario => {
    const id = await newSession();
    await manager.sendUserMessage(id, scenario, dir);
    await waitFor(async () => (await entries(id)).filter(e => e.type === "tool_use").length === 2);
    if (scenario === "TOOLS_CANCEL") await manager.stopSession(id);
    await completed(id, 1);
    expect(manager.getSession(id)?.status).toBe("stopped");
    expect((await entries(id)).filter(e => e.type === "turn_end").map(e => e.outcome)).toEqual([scenario === "TOOLS_SUCCESS" ? "completed" : scenario === "TOOLS_CANCEL" ? "stopped" : "failed"]);
    await manager.sendUserMessage(id, "next", dir);
    await completed(id, 2);
    expect(manager.getSession(id)?.status).toBe("stopped");
  });

  it("persists the late child report in the same result card", async () => {
    const id = await newSession();
    await manager.sendUserMessage(id, "TOOLS_REPORT", dir);
    await completed(id, 1);
    const results = (await entries(id)).filter(e => e.type === "tool_result");
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ tool: "Agent", toolUseId: "subagent", output: "CHILD_DONE" });
    expect(manager.getSession(id)?.status).toBe("stopped");
  });

  it("queues turns with distinct end markers; Stop ends the process and a following turn starts a new one", async () => {
    const turnWrites = vi.spyOn(storage.agentSessions, "upsertTurnEndWithOutbox");
    const id = await newSession();
    await manager.sendUserMessage(id, "one", dir);
    await manager.sendUserMessage(id, "two", dir);
    await completed(id, 2);
    expect((await entries(id)).filter(e => e.type === "turn_end").map(e => e.outcome)).toEqual(["completed", "completed"]);
    expect((await entries(id)).filter(e => e.type === "assistant").map(e => e.content)).toEqual(["answer", "answer"]);
    expect((await entries(id)).filter(e => e.type === "thinking").map(e => e.content)).toEqual(["think more", "think more"]);
    await manager.sendUserMessage(id, "HOLD", dir);
    await waitFor(() => wire().filter(m => m.method === "session/prompt").length === 3);
    // The child may die from SIGTERM before it reads the cancel, so check the
    // parent's write rather than the child's log.
    const stoppedProc = manager.getSession(id)!.process!;
    const stdinWrites = vi.spyOn(stoppedProc.stdin!, "write");
    await manager.stopSession(id);
    expect(stdinWrites.mock.calls.some(([chunk]) => String(chunk).includes('"session/cancel"'))).toBe(true);
    await waitFor(() => stoppedProc.exitCode !== null || stoppedProc.signalCode !== null);
    await completed(id, 3);
    const stoppedEntries = await entries(id);
    expect(stoppedEntries.filter(e => e.type === "turn_end").map(e => e.outcome)).toEqual(["completed", "completed", "stopped"]);
    expect(stoppedEntries.some(e => e.type === "error")).toBe(false);
    const cancelledWrite = turnWrites.mock.calls.find(([write]) => JSON.parse(write.entryData).outcome === "stopped");
    expect(cancelledWrite?.[0].outbox).toBeUndefined();
    expect(stoppedEntries.some(e => e.type === "system" && e.content === "Session stopped by user.")).toBe(true);
    await manager.sendUserMessage(id, "after cancel", dir);
    await completed(id, 4);
    expect(new Set(wire().map(m => m.pid)).size).toBe(2);
    expect(manager.getSession(id)?.status).toBe("stopped");
  });
  it("mirrors stopped branch activity to remote subscribers", async () => {
    const id = await newSession();
    const frames: Array<{ branchActivity?: { activity: string; since: number } }> = [];
    const socket = { send: (raw: string) => frames.push(JSON.parse(raw)) } as unknown as Parameters<typeof manager.subscribe>[1];
    const unsubscribe = await manager.subscribe(id, socket);
    try {
      await manager.sendUserMessage(id, "HOLD", dir);
      await waitFor(() => wire().some(m => m.method === "session/prompt"));
      await manager.stopSession(id);
      await completed(id, 1);
      await waitFor(() => frames.some(frame => frame.branchActivity?.activity === "stopped"));
      const stopped = frames.filter(frame => frame.branchActivity?.activity === "stopped");
      expect(stopped).toHaveLength(1);
      expect(stopped[0].branchActivity?.since).toEqual(expect.any(Number));
      expect(manager.getSession(id)?.process).toBeNull();
      expect((await entries(id)).filter(e => e.type === "turn_end").map(e => e.outcome)).toEqual(["stopped"]);
    } finally { unsubscribe?.(); }
  });

  it("does not send a completion notification when end_turn races user Stop", async () => {
    const writes = vi.spyOn(storage.agentSessions, "upsertTurnEndWithOutbox");
    const id = await newSession();
    await manager.sendUserMessage(id, "CANCEL_RACE", dir);
    await waitFor(() => wire().some(m => m.method === "session/prompt"));
    await manager.stopSession(id);
    await completed(id, 1);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(JSON.parse(writes.mock.calls[0][0].entryData).outcome).toBe("stopped");
    expect(writes.mock.calls[0][0].outbox).toBeUndefined();
  });
  it("ends a prompt error and runs the next message on the same process", async () => {
    const id = await newSession();
    await manager.sendUserMessage(id, "PROMPT_ERROR", dir); await completed(id, 1);
    expect(manager.getSession(id)?.status).toBe("stopped");
    await manager.sendUserMessage(id, "retry", dir); await completed(id, 2);
    expect((await entries(id)).filter(e => e.type === "turn_end").map(e => e.outcome)).toEqual(["failed", "completed"]);
    expect(new Set(wire().map(m => m.pid)).size).toBe(1);
  });
  it("a login lapsing mid-session gets the sign-in card and the next message a fresh process", async () => {
    const id = await newSession();
    await manager.sendUserMessage(id, "PROMPT_LOGIN", dir); await completed(id, 1);
    const error = (await entries(id)).find(e => e.type === "error");
    expect(error).toMatchObject({ auth: { agentType: "fx" } });
    expect(error?.type === "error" && error.message).toMatch(/^fx isn't signed in on this machine/);
    expect(error?.type === "error" && error.detail).toBe("fx login is selected but unavailable. Run fx login to reconnect.");
    await manager.sendUserMessage(id, "retry", dir); await completed(id, 2);
    expect((await entries(id)).filter(e => e.type === "turn_end").map(e => e.outcome)).toEqual(["failed", "completed"]);
    expect(new Set(wire().map(m => m.pid)).size).toBe(2);
    expect((await entries(id)).filter(e => e.type === "error" && e.auth)).toHaveLength(1);
  });
  it("persists one complete thinking entry per stream, not each chunk", async () => {
    const writes = vi.spyOn(storage.agentSessions, "upsertEntry");
    const id = await newSession();
    await manager.sendUserMessage(id, "one", dir); await completed(id, 1);
    const thoughts = writes.mock.calls.map(call => JSON.parse(call[2])).filter(e => e.type === "thinking");
    expect(thoughts).toHaveLength(1);
    expect(thoughts[0].content).toBe("think more");
  });
  it("forced capacity eviction confirms the running fx process exited before replacing it", async () => {
    vi.spyOn(storage.settings, "get").mockResolvedValue(JSON.stringify({ maxResidentAgentProcesses: 1 }));
    const id = await newSession();
    await manager.sendUserMessage(id, "IGNORE_CANCEL", dir);
    await waitFor(() => wire().some(m => m.method === "session/prompt"));
    const oldProcess = manager.getSession(id)!.process!;
    const replacement = await manager.createNewSession("p", null, dir, false, "edit", "fx", false, true);
    expect(oldProcess.exitCode !== null || oldProcess.signalCode !== null).toBe(true);
    expect(manager.getLiveSessionIdsForBranch("p", null)).toEqual([replacement]);
    expect(manager.getSession(id)?.status).toBe("stopped");
    await completed(id, 1);
  });

  it("refuses a forced replacement when process exit cannot be confirmed", async () => {
    vi.spyOn(storage.settings, "get").mockResolvedValue(JSON.stringify({ maxResidentAgentProcesses: 1 }));
    const id = await newSession();
    await manager.sendUserMessage(id, "IGNORE_CANCEL", dir);
    await waitFor(() => wire().some(m => m.method === "session/prompt"));
    const stopping = vi.spyOn(manager, "stopSessionAndWait").mockResolvedValueOnce(false);
    await expect(manager.createNewSession("p", null, dir, false, "edit", "fx", false, true)).rejects.toThrow(/capacity was not released/);
    stopping.mockRestore();
    expect(manager.getLiveSessionIdsForBranch("p", null)).toEqual([id]);
    expect(await storage.agentSessions.getAll()).toHaveLength(1);
  });

  it("Stop terminates the fx process even when cancel is not acknowledged", async () => {
    const id = await newSession();
    await manager.sendUserMessage(id, "IGNORE_CANCEL", dir);
    await waitFor(() => wire().some(m => m.method === "session/prompt"));
    const proc = manager.getSession(id)!.process!;
    await manager.stopSession(id);
    await waitFor(() => proc.exitCode !== null || proc.signalCode !== null);
    expect(manager.getSession(id)?.process).toBeNull();
    expect(manager.getSession(id)?.dormant).toBe(true);
    await completed(id, 1);
  });

  it("hibernates and wakes through a fresh handshake with history exactly once; model changes survive replay", async () => {
    const id = await newSession();
    await manager.sendUserMessage(id, "HISTORY731", dir); await completed(id, 1);
    const oldNative = (await storage.agentSessions.getById(id))!.native_session_id;
    await (manager as unknown as { hibernateSession(id: string): Promise<boolean> }).hibernateSession(id);
    await manager.sendUserMessage(id, "wake", dir); await completed(id, 2);
    const secondNative = (await storage.agentSessions.getById(id))!.native_session_id;
    expect(secondNative).not.toBe(oldNative);
    await manager.setModel(id, "new-model");
    await manager.sendUserMessage(id, "after model change", dir); await completed(id, 3);
    const prompts = wire().filter(m => m.method === "session/prompt");
    expect(prompts).toHaveLength(3);
    expect(prompts[1].params.prompt![0].text.match(/HISTORY731/g)).toHaveLength(1);
    expect(prompts[2].model).toBe("new-model");
    expect(prompts[2].params.sessionId).not.toBe(secondNative);
    expect(wire().filter(m => m.method === "initialize")).toHaveLength(3);
    expect((await entries(id)).filter(e => e.type === "user").map(e => e.content)).toEqual(["HISTORY731", "wake", "after model change"]);
    expect(wire().some(m => /load|resume/.test(m.method))).toBe(false);
  });
  it.each(["CRASH", "MALFORMED"])("ends the turn and shows an error for %s", async input => {
    const id = await newSession();
    await manager.sendUserMessage(id, input, dir); await completed(id, 1);
    await waitFor(() => manager.getSession(id)?.status !== "running");
    expect((await entries(id)).some(e => e.type === "error")).toBe(true);
    await waitFor(() => manager.getSession(id)?.process === null);
    await manager.sendUserMessage(id, "after failure", dir); await completed(id, 2);
    expect(wire().filter(m => m.method === "initialize")).toHaveLength(2);
  });
  it.each(["claude-code", "codex"])("wakes %s after an unexpected exit and replays the existing user message once", async agentType => {
    const other = getProvider(agentType);
    const spawns = vi.spyOn(other, "buildSpawnConfig").mockReturnValue({ command: process.execPath, args: ["-e", `
      require('node:readline').createInterface({input:process.stdin}).on('line', line => {
        if (line === 'CRASH') process.exit(1);
        process.stdout.write('DONE\\n');
      });
    `] });
    vi.spyOn(other, "formatUserInput").mockImplementation(content => JSON.stringify(content) === '"CRASH"' ? "CRASH\n" : "REPLAY\n");
    if (other.getInitializationMessages) vi.spyOn(other, "getInitializationMessages").mockReturnValue(null);
    vi.spyOn(other, "parseStdoutLine").mockReturnValue([{ type: "text", content: "recovered" }, { type: "result", subtype: "success" }]);
    const id = await manager.createNewSession("p", null, dir, false, "edit", agentType);
    await manager.sendUserMessage(id, "CRASH", dir);
    await completed(id, 1);
    await waitFor(() => manager.getSession(id)?.process === null);
    await manager.sendUserMessage(id, "retry", dir);
    await completed(id, 2);
    expect(spawns).toHaveBeenCalledTimes(2);
    expect((await entries(id)).filter(e => e.type === "user").map(e => e.content)).toEqual(["CRASH", "retry"]);
    expect(other.formatUserInput).toHaveBeenLastCalledWith(expect.stringContaining("CRASH"), id);
  });

  it.each([
    "fx needs access to Vercel AI Gateway. Run fx login to sign in.",
    "Unknown model: user/invalid-model",
    "Access denied for model openai/private",
  ])("surfaces handshake failure and retires a child that stays alive: %s", async message => {
    vi.mocked(provider.buildSpawnConfig).mockReturnValue({ command: process.execPath, args: ["-e", `
      require('node:readline').createInterface({input:process.stdin}).on('line', line => {
        const m = JSON.parse(line);
        if (m.method === 'initialize') process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,error:{code:-32600,message:${JSON.stringify(message)}}}) + '\\n');
      });
    `] });
    const id = await newSession();
    const login = message.includes("fx login");
    // A login failure shows the shared wording and keeps fx's own words in
    // `detail`; any other failure keeps its text in `message`.
    await waitFor(async () => (await entries(id)).some(e => e.type === "error" && (login ? e.detail === message : e.message.includes(message))));
    await waitFor(() => manager.getSession(id)?.process === null);
    expect(manager.getSession(id)?.status).not.toBe("running");
    const errors = (await entries(id)).filter(e => e.type === "error");
    expect(errors.some(e => e.type === "error" && e.message.startsWith("fx isn't signed in on this machine. Sign in below, or run `fx login`"))).toBe(login);
    // Only the login failure carries `auth` (the UI's Sign in card).
    expect(errors.some(e => e.type === "error" && e.auth?.agentType === "fx")).toBe(login);
    // The stop that follows a login failure adds no misleading "protocol error" note.
    const notes = (await entries(id)).filter(e => e.type === "system").map(e => e.type === "system" ? e.content : "");
    expect(notes.some(n => n.includes("protocol error"))).toBe(!login);
    vi.mocked(provider.buildSpawnConfig).mockReturnValue({ command: process.execPath, args: ["-e", fakeAcp], env: { FX_TEST_LOG: log } });
    await manager.sendUserMessage(id, "retry after fixing configuration", dir);
    await waitFor(async () => (await entries(id)).some(e => e.type === "assistant"));
    await waitFor(() => manager.getSession(id)?.status !== "running");
  });

  it("rejects changing the fx model during a turn and clears it when switching agents", async () => {
    const id = await newSession();
    await manager.sendUserMessage(id, "HOLD", dir);
    await waitFor(() => wire().some(m => m.method === "session/prompt"));
    expect(await manager.setModel(id, "user/custom-model")).toBe("busy");
    expect(manager.getSession(id)?.model).toBe("old-model");
    await completed(id, 1);
    expect(await manager.switchAgentType(id, "codex")).toBe("ok");
    expect(manager.getSession(id)?.model).toBeNull();
    expect(await manager.switchAgentType(id, "fx")).toBe("ok");
    await manager.sendUserMessage(id, "use fx default", dir);
    await completed(id, 2);
    expect(wire().filter(m => m.method === "session/prompt").at(-1)?.model).toBe("default");
  });

  it("marks the error not-installed in conversation history when the fx executable is missing", async () => {
    vi.mocked(provider.buildSpawnConfig).mockReturnValue({ command: join(dir, "missing-fx"), args: [] });
    const detection = vi.spyOn(provider, "detectBinary").mockReturnValue(null);
    const id = await newSession();
    await waitFor(async () => (await entries(id)).some(e => e.type === "error" && e.install?.agentType === "fx" && e.message.includes("https://fx.sh")));
    detection.mockRestore();
    await waitFor(() => manager.getSession(id)?.process === null);
    expect(manager.getSession(id)?.status).toBe("error");
  });

  it("offers no install when fx is on the machine but its process cannot start", async () => {
    vi.mocked(provider.buildSpawnConfig).mockReturnValue({ command: join(dir, "missing-fx"), args: [] });
    const detection = vi.spyOn(provider, "detectBinary").mockReturnValue("/usr/local/bin/fx");
    const id = await newSession();
    await waitFor(async () => (await entries(id)).some(e => e.type === "error"));
    detection.mockRestore();
    const error = (await entries(id)).find(e => e.type === "error");
    expect(error).toMatchObject({ message: expect.stringContaining("Couldn't start fx.") });
    expect(error && "install" in error ? error.install : undefined).toBeUndefined();
    expect(error?.type === "error" && error.message).toContain("ENOENT");
  });

  it("runs plan sessions with prompt instructions, keeps the transcript raw, and drops them after switching to edit", async () => {
    const id = await manager.createNewSession("p", null, dir, false, "plan", "fx");
    await manager.sendUserMessage(id, "plan it", dir); await completed(id, 1);
    const planned = wire().filter(m => m.method === "session/prompt");
    expect(planned.at(-1)!.params.prompt!.map(part => part.text)).toEqual([FX_PLAN_MODE_INSTRUCTIONS, "plan it"]);
    expect((await entries(id)).filter(e => e.type === "user").map(e => JSON.stringify(e))).not.toContain(expect.stringContaining("vibedeckx-plan-mode"));
    expect(JSON.stringify(await entries(id))).not.toContain("vibedeckx-plan-mode");
    expect(await manager.switchMode(id, dir, "edit")).toBe(true);
    await manager.sendUserMessage(id, "now edit", dir);
    await waitFor(() => wire().some(m => m.method === "session/prompt" && m.params.prompt!.some(part => part.text === "now edit")));
    const edited = wire().filter(m => m.method === "session/prompt" && m.params.prompt!.some(part => part.text === "now edit")).at(-1)!;
    expect(edited.params.prompt!.map(part => part.text)).not.toContain(FX_PLAN_MODE_INSTRUCTIONS);
    expect((await storage.agentSessions.getById(id))!.permission_mode).toBe("edit");
    await expect(manager.prepareSessionRow({ sessionId: "reviewer", projectId: "p", branch: null, projectPath: dir,
      permissionMode: "plan", agentType: "fx", model: null, purpose: "workflow_review", owner: null,
      prepareOperationId: "operation", pendingExpiresAt: Date.now() + 60_000,
    })).resolves.toBeDefined();
  });

});
