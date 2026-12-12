import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createSqliteStorage } from "./storage/sqlite.js";
import { AgentSessionManager, withoutNpx } from "./agent-session-manager.js";
import { getInstallSpec } from "./protocol/install-specs.js";
import { getProvider } from "./providers/index.js";
import type { Storage } from "./storage/types.js";
import type { AgentMessage } from "./agent-types.js";
import { setNpxChoice } from "./agent-install/npx-choice.js";

// Native first: with no native binary, a session runs through npx only when
// the user chose it on the install card; otherwise it ends in the install card.
describe.skipIf(process.platform === "win32")("npx fallback is the user's choice", () => {
  let dir: string, storage: Storage, manager: AgentSessionManager, savedPath: string | undefined;
  const provider = getProvider("codex");
  const waitFor = async (fn: () => Promise<boolean> | boolean) => {
    const end = Date.now() + 5000;
    while (!await fn()) {
      if (Date.now() > end) throw new Error("Timed out waiting for manager state");
      await new Promise(r => setTimeout(r, 10));
    }
  };
  const entries = async (id: string): Promise<AgentMessage[]> => (await storage.agentSessions.getEntries(id)).map(e => JSON.parse(e.data));
  const installError = async (id: string) => {
    await waitFor(async () => (await entries(id)).some(e => e.type === "error"));
    return (await entries(id)).find(e => e.type === "error") as Extract<AgentMessage, { type: "error" }>;
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "npx-choice-manager-"));
    execFileSync("git", ["init", "-q", dir]);
    storage = await createSqliteStorage(join(dir, "db.sqlite"));
    await storage.projects.create({ id: "p", name: "p", path: dir });
    manager = new AgentSessionManager(storage);
    manager.suppressTitleGeneration = true;
    vi.spyOn(provider, "detectBinary").mockReturnValue(null);
    // Nothing resolvable: whichever command is launched fails with ENOENT,
    // and the error's detail names the one that was tried.
    savedPath = process.env.PATH;
    process.env.PATH = join(dir, "empty-bin");
  });
  afterEach(async () => {
    process.env.PATH = savedPath;
    for (const row of await storage.agentSessions.getAll()) await manager.stopSessionAndWait(row.id);
    await manager.shutdown(); await storage.close(); vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true });
  });

  it("not chosen: npx is not tried, and the session ends in the install card", async () => {
    const id = await manager.createNewSession("p", null, dir, false, "edit", "codex");
    const error = await installError(id);
    expect(error.install).toEqual({ agentType: "codex" });
    expect(error.detail).toContain("spawn codex ENOENT");
    expect(error.detail).not.toContain("npx");
  });

  it("chosen: the session runs through npx", async () => {
    await setNpxChoice(storage, "codex", true);
    const id = await manager.createNewSession("p", null, dir, false, "edit", "codex");
    const error = await installError(id);
    expect(error.detail).toContain("spawn npx ENOENT");
  });
});

describe("withoutNpx", () => {
  it("keeps the agent's own arguments, dropping only `-y <package>`", () => {
    const codex = getProvider("codex");
    vi.spyOn(codex, "detectBinary").mockReturnValue(null);
    const config = codex.buildSpawnConfig("/tmp", "edit");
    expect(config.command).toBe("npx");
    expect(withoutNpx(config, getInstallSpec("codex"))).toMatchObject({ command: "codex", args: ["app-server"] });
    const claude = getProvider("claude-code");
    vi.spyOn(claude, "detectBinary").mockReturnValue(null);
    const native = withoutNpx(claude.buildSpawnConfig("/tmp", "edit"), getInstallSpec("claude-code"));
    expect(native.command).toBe("claude");
    expect(native.args).toEqual(expect.arrayContaining(["--output-format=stream-json", "--input-format=stream-json", "--dangerously-skip-permissions"]));
    expect(native.args).not.toContain("-y");
    vi.restoreAllMocks();
  });
});
