import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { AgentAuthFlowManager, KILL_GRACE_MS, MATCH_FALLBACK_MS, MAX_FLOWS_PER_MACHINE, resolveAgentCliCommand, windowsShimLaunch, type PtyLike } from "./flow-manager.js";
import { getAuthSpec } from "../protocol/auth-specs.js";
import type { AuthFlowEvent, CliOutput } from "../protocol/agent-auth.js";

vi.mock("../utils/process-tree.js", () => ({ killProcessTree: vi.fn(() => false) }));
import { killProcessTree } from "../utils/process-tree.js";

class FakePty implements PtyLike {
  pid = 4242;
  written: string[] = [];
  private dataListeners: Array<(d: string) => void> = [];
  private exitListeners: Array<(e: { exitCode: number }) => void> = [];
  constructor(public file: string, public args: string[]) {}
  onData(l: (d: string) => void) { this.dataListeners.push(l); }
  onExit(l: (e: { exitCode: number }) => void) { this.exitListeners.push(l); }
  write(d: string) { this.written.push(d); }
  resize() {}
  kill() { this.exit(1); }
  print(d: string) { for (const l of this.dataListeners) l(d); }
  exit(code = 0) { for (const l of this.exitListeners) l({ exitCode: code }); }
}

const LOGGED_IN: CliOutput = { stdout: "Logged in using ChatGPT\n", stderr: "", exitCode: 0 };
const LOGGED_OUT: CliOutput = { stdout: "", stderr: "Not logged in\n", exitCode: 1 };

function setup(statusOut: CliOutput = LOGGED_IN) {
  const ptys: FakePty[] = [];
  const audit = vi.fn();
  const runStatus = vi.fn(async () => statusOut);
  const manager = new AgentAuthFlowManager({
    getSpec: getAuthSpec,
    resolveCommand: (t) => ({ file: `/bin/${t}`, args: [] }),
    spawnPty: (file, args) => { const p = new FakePty(file, args); ptys.push(p); return p; },
    runStatus,
    audit,
    retainMs: 60_000,
  });
  return { manager, ptys, audit, runStatus };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => { vi.useRealTimers(); });

describe("AgentAuthFlowManager", () => {
  it("runs the method's argv in a PTY and replays steps + output + done to a late subscriber", async () => {
    const { manager, ptys } = setup({ stdout: '{"loggedIn":true,"authMethod":"claude.ai"}', stderr: "", exitCode: 0 });
    const started = manager.start("claude-code", "claude.claudeai");
    if (!started.ok) throw new Error("start failed");
    expect(ptys[0].args).toEqual(["auth", "login"]);
    // The CLI prints its link ONCE, before anyone subscribed, then exits.
    ptys[0].print("visit: https://claude.ai/oauth/authorize?x=1\r\n");
    ptys[0].exit(0);
    await settle(); await settle();
    const events: AuthFlowEvent[] = [];
    manager.subscribe(started.flowId, (e) => events.push(e));
    expect(events[0]).toEqual({ type: "steps", steps: [{ kind: "raw_terminal", id: "terminal" }] });
    expect(events[1]).toEqual({ type: "output", data: "visit: https://claude.ai/oauth/authorize?x=1\r\n" });
    expect(events[2]).toMatchObject({ type: "done", result: "succeeded", status: { state: "ok" } });
  });

  describe("device-code methods (matchers)", () => {
    const CODEX_PTY = readFileSync(new URL("../protocol/codex/__fixtures__/login-device-auth.pty.txt", import.meta.url), "utf8");
    const OPEN_URL = { kind: "open_url", id: "open_url", url: "https://auth.openai.com/codex/device", code: "ABCD-12345", expiresAt: 1_000 + 15 * 60_000 };

    function setupMatched() {
      const ctx = setup(LOGGED_OUT);
      const manager = new AgentAuthFlowManager({
        getSpec: getAuthSpec,
        resolveCommand: (t) => ({ file: `/bin/${t}`, args: [] }),
        spawnPty: (file, args) => { const p = new FakePty(file, args); ctx.ptys.push(p); return p; },
        runStatus: ctx.runStatus,
        now: () => 1_000,
      });
      return { manager, ptys: ctx.ptys };
    }

    it("starts with no steps, then presents open_url once the link and code are printed (in chunks)", () => {
      const { manager, ptys } = setupMatched();
      const started = manager.start("codex", "codex.device");
      if (!started.ok) throw new Error();
      const events: AuthFlowEvent[] = [];
      manager.subscribe(started.flowId, (e) => events.push(e));
      expect(events).toEqual([{ type: "steps", steps: [] }]);
      // Odd chunk sizes split lines and escape sequences.
      for (let i = 0; i < CODEX_PTY.length; i += 7) ptys[0].print(CODEX_PTY.slice(i, i + 7));
      const steps = events.filter((e) => e.type === "steps");
      expect(steps).toEqual([{ type: "steps", steps: [] }, { type: "steps", steps: [OPEN_URL] }]);
      // Output still streams, so the UI can switch to the terminal.
      expect(events.filter((e) => e.type === "output").map((e) => (e as { data: string }).data).join("")).toBe(CODEX_PTY);
    });

    it("a subscriber that arrives after the code was printed gets the open_url snapshot first", () => {
      const { manager, ptys } = setupMatched();
      const started = manager.start("codex", "codex.device");
      if (!started.ok) throw new Error();
      ptys[0].print(CODEX_PTY);
      const events: AuthFlowEvent[] = [];
      manager.subscribe(started.flowId, (e) => events.push(e));
      expect(events[0]).toEqual({ type: "steps", steps: [OPEN_URL] });
      expect(events[1]).toEqual({ type: "output", data: CODEX_PTY });
    });

    it("falls back to the terminal when nothing matches within 10s, and still upgrades on a late match", async () => {
      vi.useFakeTimers();
      const { manager, ptys } = setupMatched();
      const started = manager.start("codex", "codex.device");
      if (!started.ok) throw new Error();
      const events: AuthFlowEvent[] = [];
      manager.subscribe(started.flowId, (e) => events.push(e));
      ptys[0].print("npm WARN exec The following package was not found and will be installed\r\n");
      await vi.advanceTimersByTimeAsync(MATCH_FALLBACK_MS - 1);
      expect(events.filter((e) => e.type === "steps")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(events.at(-1)).toEqual({ type: "steps", steps: [{ kind: "raw_terminal", id: "terminal" }] });
      ptys[0].print(CODEX_PTY);
      expect(events.filter((e) => e.type === "steps").at(-1)).toEqual({ type: "steps", steps: [OPEN_URL] });
    });

    it("a match within the window cancels the fallback", async () => {
      vi.useFakeTimers();
      const { manager, ptys } = setupMatched();
      const started = manager.start("codex", "codex.device");
      if (!started.ok) throw new Error();
      const events: AuthFlowEvent[] = [];
      manager.subscribe(started.flowId, (e) => events.push(e));
      ptys[0].print(CODEX_PTY);
      await vi.advanceTimersByTimeAsync(MATCH_FALLBACK_MS * 2);
      expect(events.filter((e) => e.type === "steps").at(-1)).toEqual({ type: "steps", steps: [OPEN_URL] });
    });
  });

  it("success is decided by the status command, not the exit code", async () => {
    const { manager, ptys } = setup(LOGGED_OUT);
    const started = manager.start("codex", "codex.device");
    if (!started.ok) throw new Error();
    const events: AuthFlowEvent[] = [];
    manager.subscribe(started.flowId, (e) => events.push(e));
    ptys[0].exit(0);
    await settle(); await settle();
    expect(events.at(-1)).toMatchObject({ type: "done", result: "failed", status: { state: "missing" } });
  });

  it("streams live output and forwards terminal input", async () => {
    const { manager, ptys } = setup();
    const started = manager.start("claude-code", "claude.claudeai");
    if (!started.ok) throw new Error();
    const events: AuthFlowEvent[] = [];
    manager.subscribe(started.flowId, (e) => events.push(e));
    ptys[0].print("Paste code here if prompted > ");
    manager.write(started.flowId, "the-code\r");
    expect(events.at(-1)).toEqual({ type: "output", data: "Paste code here if prompted > " });
    expect(ptys[0].written).toEqual(["the-code\r"]);
  });

  it("one flow per agent, at most three per machine", () => {
    const { manager } = setup();
    expect(manager.start("fx", "fx.vercel-device").ok).toBe(true);
    const first = [...(manager as unknown as { flows: Map<string, unknown> }).flows.keys()][0];
    // The 409 names the running flow, so its owner can re-attach or cancel it.
    expect(manager.start("fx", "fx.grok")).toMatchObject({ ok: false, status: 409, flowId: first });
    expect(manager.start("codex", "codex.device").ok).toBe(true);
    expect(manager.start("claude-code", "claude.claudeai").ok).toBe(true);
    expect(MAX_FLOWS_PER_MACHINE).toBe(3);
  });

  it("refuses unknown and browser-callback methods, and a missing CLI", () => {
    const { manager } = setup();
    expect(manager.start("fx", "nope")).toMatchObject({ ok: false, status: 400 });
    expect(manager.start("fx", "fx.codex")).toMatchObject({ ok: false, code: "method_unavailable" });
    const missing = new AgentAuthFlowManager({ getSpec: getAuthSpec, resolveCommand: () => null, spawnPty: vi.fn() });
    expect(missing.start("fx", "fx.vercel-device")).toMatchObject({ ok: false, code: "cli_missing" });
  });

  it("cancel reports cancelled unless the login completed anyway", async () => {
    const { manager } = setup(LOGGED_OUT);
    const started = manager.start("fx", "fx.vercel-device");
    if (!started.ok) throw new Error();
    const events: AuthFlowEvent[] = [];
    manager.subscribe(started.flowId, (e) => events.push(e));
    expect(manager.cancel(started.flowId)).toBe(true);
    await settle(); await settle();
    expect(events.at(-1)).toMatchObject({ type: "done", result: "cancelled" });
    // A new flow for the same agent is allowed once the old one is done.
    expect(manager.start("fx", "fx.vercel-device").ok).toBe(true);
  });

  it("times out after 15 minutes and is discarded 60s after done", async () => {
    vi.useFakeTimers();
    const { manager } = setup(LOGGED_OUT);
    const started = manager.start("fx", "fx.vercel-device");
    if (!started.ok) throw new Error();
    const events: AuthFlowEvent[] = [];
    manager.subscribe(started.flowId, (e) => events.push(e));
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(events.at(-1)).toMatchObject({ type: "done", result: "timeout" });
    expect(manager.has(started.flowId)).toBe(true);
    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(manager.has(started.flowId)).toBe(false);
    expect(manager.subscribe(started.flowId, () => {})).toBeNull();
  });

  it("audits identifiers only, never output", async () => {
    const { manager, ptys, audit } = setup();
    const started = manager.start("codex", "codex.device");
    if (!started.ok) throw new Error();
    ptys[0].print("SECRET-CODE");
    ptys[0].exit(0);
    await settle(); await settle();
    expect(JSON.stringify(audit.mock.calls)).not.toContain("SECRET-CODE");
    expect(audit.mock.calls.map((c) => c[0].event)).toEqual(["started", "succeeded"]);
  });

  it("a CLI that ignores SIGTERM is escalated and its slot released", async () => {
    vi.useFakeTimers();
    vi.mocked(killProcessTree).mockClear();
    const ptys: FakePty[] = [];
    const manager = new AgentAuthFlowManager({
      getSpec: getAuthSpec,
      resolveCommand: () => ({ file: "/bin/fx", args: [] }),
      // kill() does nothing: the process never reports an exit.
      spawnPty: (file, args) => { const p = new FakePty(file, args); p.kill = () => {}; ptys.push(p); return p; },
      runStatus: async () => LOGGED_OUT,
    });
    const started = manager.start("fx", "fx.vercel-device");
    if (!started.ok) throw new Error();
    const events: AuthFlowEvent[] = [];
    manager.subscribe(started.flowId, (e) => events.push(e));
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(events.some((e) => e.type === "done")).toBe(false);
    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS);
    expect(vi.mocked(killProcessTree)).toHaveBeenCalledWith(4242, "SIGKILL");
    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS);
    expect(events.at(-1)).toMatchObject({ type: "done", result: "timeout" });
    expect(manager.start("fx", "fx.vercel-device").ok).toBe(true);
  });

  it("runs the CLI with the same fallback as the sessions", () => {
    const spec = getAuthSpec("codex");
    expect(resolveAgentCliCommand("/usr/bin/codex", spec, () => null)).toEqual({ file: "/usr/bin/codex", args: [] });
    // `where` can list several matches on Windows; the first one wins.
    expect(resolveAgentCliCommand("C:\\a\\codex.cmd\r\nC:\\b\\codex.exe\r\n", spec, () => null)).toEqual({ file: "C:\\a\\codex.cmd", args: [] });
    expect(resolveAgentCliCommand(null, spec, () => "/usr/bin/npx")).toEqual({ file: "/usr/bin/npx", args: ["-y", "@openai/codex"] });
    expect(resolveAgentCliCommand(null, getAuthSpec("fx"), () => "/usr/bin/npx")).toBeNull();
  });

  it("runs Windows npm shims through cmd.exe", () => {
    expect(windowsShimLaunch("C:\\npm\\codex.cmd", ["login"], "win32").args).toEqual(["/d", "/s", "/c", "C:\\npm\\codex.cmd", "login"]);
    expect(windowsShimLaunch("C:\\bin\\fx.exe", ["login"], "win32")).toEqual({ file: "C:\\bin\\fx.exe", args: ["login"] });
    expect(windowsShimLaunch("/usr/bin/codex.cmd", ["login"], "linux")).toEqual({ file: "/usr/bin/codex.cmd", args: ["login"] });
  });
});
