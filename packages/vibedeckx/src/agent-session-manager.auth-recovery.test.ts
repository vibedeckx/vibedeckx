import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createSqliteStorage } from "./storage/sqlite.js";
import { AgentSessionManager } from "./agent-session-manager.js";
import { getProvider } from "./providers/index.js";
import type { Storage } from "./storage/types.js";
import type { AgentMessage } from "./agent-types.js";

// A real stdio child and real SQLite; only the claude binary and its stream
// parsing are replaced. The child answers every line with `<pid>:<line>`, so
// the test can tell which process served each turn.
const echoChild = String.raw`
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  process.stdout.write(process.pid + ':' + line + '\n');
});
process.on('SIGTERM', () => process.exit(0));
`;

describe("login-failure recovery", () => {
  let dir: string, storage: Storage, manager: AgentSessionManager;
  const provider = getProvider("claude-code");
  const waitFor = async (fn: () => Promise<boolean> | boolean) => {
    const end = Date.now() + 5000;
    while (!await fn()) {
      if (Date.now() > end) throw new Error("Timed out waiting for manager state");
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const entries = async (id: string): Promise<AgentMessage[]> => (await storage.agentSessions.getEntries(id)).map((e) => JSON.parse(e.data));
  const completed = (id: string, count: number) => waitFor(async () => (await entries(id)).filter((e) => e.type === "turn_end").length === count);
  const servedBy = async (id: string) => (await entries(id)).flatMap((e) => (e.type === "assistant" ? [e.content.split(":")[0]] : []));

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "auth-recovery-"));
    execFileSync("git", ["init", "-q", dir]);
    storage = await createSqliteStorage(join(dir, "db.sqlite"));
    await storage.projects.create({ id: "p", name: "p", path: dir });
    manager = new AgentSessionManager(storage);
    manager.suppressTitleGeneration = true;
    vi.spyOn(provider, "buildSpawnConfig").mockReturnValue({ command: process.execPath, args: ["-e", echoChild] });
    // One line per message: a respawn replays the transcript as one multi-line prompt.
    vi.spyOn(provider, "formatUserInput").mockImplementation((content) => `${typeof content === "string" ? content.replace(/\n/g, " ") : "parts"}\n`);
    vi.spyOn(provider, "parseStdoutLine").mockImplementation((line) => {
      const [pid, text] = line.split(":");
      if (text === "LOGIN_FAILS") {
        return [{ type: "result", subtype: "error", error: "Not logged in · Please run /login", auth: { agentType: "claude-code", suggestedMethodId: "claude.claudeai" } }];
      }
      if (text === "OTHER_FAILURE") return [{ type: "result", subtype: "error", error: "API Error: 529" }];
      return [{ type: "text", content: `${pid}:${text}` }, { type: "result", subtype: "success" }];
    });
  });
  afterEach(async () => {
    for (const row of await storage.agentSessions.getAll()) await manager.stopSessionAndWait(row.id);
    await manager.shutdown();
    await storage.close();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  const newSession = () => manager.createNewSession("p", null, dir, false, "edit", "claude-code");

  it("the next message after a login failure goes to a fresh process, with the transcript kept", async () => {
    const id = await newSession();
    await manager.sendUserMessage(id, "first", dir); await completed(id, 1);
    await manager.sendUserMessage(id, "LOGIN_FAILS", dir); await completed(id, 2);
    const error = (await entries(id)).find((e) => e.type === "error");
    expect(error).toMatchObject({ auth: { agentType: "claude-code" } });
    // The failed process is still alive and idle; nothing has been resent.
    expect(manager.getSession(id)?.process).not.toBeNull();

    await manager.sendUserMessage(id, "retry", dir);
    await completed(id, 3);
    const [before, after] = await servedBy(id);
    expect(after).toBeDefined();
    expect(after).not.toBe(before);
    expect((await entries(id)).filter((e) => e.type === "user").map((e) => e.content)).toEqual(["first", "LOGIN_FAILS", "retry"]);

    // Recovery happens once: the respawned process keeps serving.
    await manager.sendUserMessage(id, "again", dir); await completed(id, 4);
    expect((await servedBy(id))[2]).toBe(after);
  });

  it("other failures keep the same process", async () => {
    const id = await newSession();
    await manager.sendUserMessage(id, "first", dir); await completed(id, 1);
    await manager.sendUserMessage(id, "OTHER_FAILURE", dir); await completed(id, 2);
    await manager.sendUserMessage(id, "next", dir); await completed(id, 3);
    const [before, after] = await servedBy(id);
    expect(after).toBe(before);
  });
});
