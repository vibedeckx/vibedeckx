import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { AgentAuthFlowManager, type FlowManagerDeps, KILL_GRACE_MS, MATCH_FALLBACK_MS, MAX_FLOWS_PER_MACHINE, resolveAgentCliCommand, windowsShimLaunch, type PtyLike } from "./flow-manager.js";
import { getAuthSpec } from "../protocol/auth-specs.js";
import type { AuthFlowEvent, CliOutput } from "../protocol/agent-auth.js";

vi.mock("../utils/process-tree.js", () => ({ killProcessTree: vi.fn(() => false) }));
import { killProcessTree } from "../utils/process-tree.js";

class FakePty implements PtyLike {
  pid = 4242;
  written: string[] = [];
  ended = false;
  endInput() { this.ended = true; }
  private dataListeners: Array<(d: string) => void> = [];
  private exitListeners: Array<(e: { exitCode: number; signal?: number }) => void> = [];
  constructor(public file: string, public args: string[]) {}
  onData(l: (d: string) => void) { this.dataListeners.push(l); }
  onExit(l: (e: { exitCode: number; signal?: number }) => void) { this.exitListeners.push(l); }
  write(d: string) { this.written.push(d); }
  resize() {}
  kill() { this.exit(1); }
  print(d: string) { for (const l of this.dataListeners) l(d); }
  exit(code = 0, signal?: number) { for (const l of this.exitListeners) l({ exitCode: code, ...(signal ? { signal } : {}) }); }
}

const LOGGED_IN: CliOutput = { stdout: "Logged in using ChatGPT\n", stderr: "", exitCode: 0 };
const LOGGED_OUT: CliOutput = { stdout: "", stderr: "Not logged in\n", exitCode: 1 };

function setup(statusOut: CliOutput = LOGGED_IN, extra: Partial<FlowManagerDeps> = {}) {
  const ptys: FakePty[] = [];
  const pipes: FakePty[] = [];
  const audit = vi.fn();
  const runStatus = vi.fn(async () => statusOut);
  const deliverCallback = vi.fn(async (_url: string) => ({ status: 200 }));
  const manager = new AgentAuthFlowManager({
    getSpec: getAuthSpec,
    resolveCommand: (t) => ({ file: `/bin/${t}`, args: [] }),
    spawnPty: (file, args) => { const p = new FakePty(file, args); ptys.push(p); return p; },
    spawnPipe: (file, args) => { const p = new FakePty(file, args); pipes.push(p); return p; },
    runStatus,
    deliverCallback,
    audit,
    retainMs: 60_000,
    ...extra,
  });
  return { manager, ptys, pipes, audit, runStatus, deliverCallback };
}

const fixture = (rel: string) => readFileSync(new URL(`../protocol/${rel}`, import.meta.url), "utf8");
const outputOf = (events: AuthFlowEvent[]) => events.filter((e) => e.type === "output").map((e) => (e as { data: string }).data).join("");
const stepsOf = (events: AuthFlowEvent[]) => events.filter((e) => e.type === "steps").at(-1);

const settle = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => { vi.useRealTimers(); });

describe("AgentAuthFlowManager", () => {
  it("runs the method's argv in a PTY and replays steps + output + done to a late subscriber", async () => {
    const { manager, ptys } = setup({ stdout: '{"loggedIn":true,"authMethod":"claude.ai"}', stderr: "", exitCode: 0 });
    const started = manager.start("claude-code", "claude.claudeai");
    if (!started.ok) throw new Error("start failed");
    expect(ptys[0].args).toEqual(["auth", "login"]);
    // The CLI prints its link ONCE, before anyone subscribed, then exits.
    ptys[0].print("If the browser didn't open, visit:\r\nhttps://claude.ai/oauth/authorize?x=1\r\n");
    ptys[0].exit(0);
    await settle(); await settle();
    const events: AuthFlowEvent[] = [];
    manager.subscribe(started.flowId, (e) => events.push(e));
    expect(events[0]).toEqual({ type: "steps", steps: [{ kind: "open_url", id: "open_url", url: "https://claude.ai/oauth/authorize?x=1" }] });
    expect(events[1]).toEqual({ type: "output", data: "If the browser didn't open, visit:\r\nhttps://claude.ai/oauth/authorize?x=1\r\n" });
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
    expect(outputOf(events)).toBe("Paste code here if prompted > ");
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

  it("refuses unknown methods and a missing CLI", () => {
    const { manager } = setup();
    expect(manager.start("fx", "nope")).toMatchObject({ ok: false, status: 400 });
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

  describe("ask_text (paste a code)", () => {
    const CLAUDE_PTY = fixture("claude-code/__fixtures__/login-claudeai.pty.txt");

    it("shows the link and the code box together, types the code with Enter, and masks its echo", async () => {
      const { manager, ptys, audit } = setup(LOGGED_OUT);
      const started = manager.start("claude-code", "claude.claudeai");
      if (!started.ok) throw new Error();
      const events: AuthFlowEvent[] = [];
      manager.subscribe(started.flowId, (e) => events.push(e));
      for (let i = 0; i < CLAUDE_PTY.length; i += 11) ptys[0].print(CLAUDE_PTY.slice(i, i + 11));
      expect(stepsOf(events)).toEqual({
        type: "steps",
        steps: [
          { kind: "open_url", id: "open_url", url: "https://claude.ai/oauth/authorize?FIXTURE_query_0123" },
          { kind: "ask_text", id: "ask_text", label: "Authorization code from the sign-in page", secret: false },
        ],
      });
      expect(await manager.input(started.flowId, "ask_text", "  SECRETCODE#state-123 \n")).toEqual({ ok: true });
      expect(ptys[0].written).toEqual(["SECRETCODE#state-123\r"]);
      // The CLI echoes it (recorded), split across chunks.
      ptys[0].print("SECRETC");
      ptys[0].print("ODE#state-123\r\r\nSigning in…\r\n");
      ptys[0].exit(1);
      await settle(); await settle();
      expect(outputOf(events)).not.toContain("SECRETC");
      expect(outputOf(events)).toContain("••••••");
      expect(outputOf(events)).toContain("Signing in…");
      // Nor in the replay for a late subscriber, nor in the audit.
      const late: AuthFlowEvent[] = [];
      manager.subscribe(started.flowId, (e) => late.push(e));
      expect(JSON.stringify(late)).not.toContain("SECRETC");
      expect(JSON.stringify(audit.mock.calls)).not.toContain("SECRETC");
      expect(audit.mock.calls.map((c) => c[0].event)).toEqual(["started", "input", "failed"]);
      expect(audit.mock.calls[1][0]).toMatchObject({ step: "ask_text" });
    });

    it("an echo split by a long pause still never reaches events or the replay", async () => {
      vi.useFakeTimers();
      const { manager, ptys } = setup(LOGGED_OUT);
      const started = manager.start("claude-code", "claude.claudeai");
      if (!started.ok) throw new Error();
      ptys[0].print(CLAUDE_PTY);
      await manager.input(started.flowId, "ask_text", "XYZ123");
      const events: AuthFlowEvent[] = [];
      manager.subscribe(started.flowId, (e) => events.push(e));
      ptys[0].print("Paste XYZ");
      await vi.advanceTimersByTimeAsync(5_000);
      ptys[0].print("123\r\n");
      expect(outputOf(events.slice(2))).toBe("Paste ••••••\r\n");
      const late: AuthFlowEvent[] = [];
      manager.subscribe(started.flowId, (e) => late.push(e));
      expect(JSON.stringify(late)).not.toMatch(/XYZ/);
    });

    it("a held tail that later output shows is not the secret is released; one still open at exit is masked", async () => {
      const { manager, ptys } = setup(LOGGED_OUT);
      const started = manager.start("claude-code", "claude.claudeai");
      if (!started.ok) throw new Error();
      ptys[0].print(CLAUDE_PTY);
      await manager.input(started.flowId, "ask_text", "XYZ123");
      const events: AuthFlowEvent[] = [];
      manager.subscribe(started.flowId, (e) => events.push(e));
      ptys[0].print("Error at XY");
      expect(outputOf(events.slice(2))).toBe("Error at ");
      ptys[0].print("!\r\nbye XYZ1");
      expect(outputOf(events.slice(2))).toBe("Error at XY!\r\nbye ");
      ptys[0].exit(1);
      await settle(); await settle();
      expect(outputOf(events.slice(2))).toBe("Error at XY!\r\nbye ••••••");
    });

    it("refuses input for a step the flow does not show, a multi-line value, and after the end", async () => {
      const { manager, ptys } = setup(LOGGED_OUT);
      const started = manager.start("claude-code", "claude.claudeai");
      if (!started.ok) throw new Error();
      expect(await manager.input(started.flowId, "ask_text", "x")).toMatchObject({ ok: false, status: 409, code: "no_input_step" });
      ptys[0].print(CLAUDE_PTY);
      expect(await manager.input(started.flowId, "ask_text", "a\nb")).toMatchObject({ ok: false, status: 400 });
      expect(await manager.input(started.flowId, "open_url", "x")).toMatchObject({ ok: false, status: 409 });
      expect(await manager.input("nope", "ask_text", "x")).toMatchObject({ ok: false, status: 404 });
      ptys[0].exit(1);
      await settle(); await settle();
      expect(await manager.input(started.flowId, "ask_text", "x")).toMatchObject({ ok: false, status: 409, code: "flow_ended" });
      expect(ptys[0].written).toEqual([]);
    });
  });

  describe("loopback_paste (browser callback to the machine's localhost)", () => {
    const FX_CODEX_PTY = fixture("fx/__fixtures__/login-codex.pty.txt");
    const GOOD = "http://localhost:1455/auth/callback?code=AUTHCODE&scope=x&state=STATE_fixture_0123456789";

    function started() {
      const ctx = setup(LOGGED_OUT);
      const r = ctx.manager.start("fx", "fx.codex");
      if (!r.ok) throw new Error();
      ctx.ptys[0].print(FX_CODEX_PTY);
      return { ...ctx, flowId: r.flowId };
    }

    it("presents the link and the paste box with the port, never the state", () => {
      const { manager, flowId } = started();
      const events: AuthFlowEvent[] = [];
      manager.subscribe(flowId, (e) => events.push(e));
      const steps = (events[0] as Extract<AuthFlowEvent, { type: "steps" }>).steps;
      expect(steps.map((s) => s.kind)).toEqual(["open_url", "loopback_paste"]);
      expect(steps[1]).toEqual({ kind: "loopback_paste", id: "loopback", port: 1455 });
    });

    it.each([
      ["a wrong state", GOOD.replace("STATE_fixture_0123456789", "forged")],
      ["a wrong port", GOOD.replace(":1455", ":1456")],
      ["a non-localhost host", GOOD.replace("localhost", "attacker.example")],
      ["another path on the port", "http://localhost:1455/shutdown?state=STATE_fixture_0123456789"],
    ])("refuses %s without making any request", async (_n, value) => {
      const { manager, flowId, deliverCallback } = started();
      expect(await manager.input(flowId, "loopback", value)).toMatchObject({ ok: false, status: 400, code: "invalid_callback" });
      expect(deliverCallback).not.toHaveBeenCalled();
    });

    it("delivers a matching callback exactly once, on the declared origin", async () => {
      const { manager, flowId, deliverCallback, audit } = started();
      expect(await manager.input(flowId, "loopback", GOOD.replace("localhost", "127.0.0.1"))).toEqual({ ok: true, httpStatus: 200 });
      expect(deliverCallback).toHaveBeenCalledTimes(1);
      expect(deliverCallback).toHaveBeenCalledWith(GOOD);
      expect(await manager.input(flowId, "loopback", GOOD)).toMatchObject({ ok: false, status: 409, code: "callback_already_sent" });
      expect(deliverCallback).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(audit.mock.calls)).not.toContain("AUTHCODE");
    });

    it("a second paste while the first is in flight is refused", async () => {
      const { manager, flowId, deliverCallback } = started();
      let answer!: (v: { status: number }) => void;
      deliverCallback.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
      const first = manager.input(flowId, "loopback", GOOD);
      expect(await manager.input(flowId, "loopback", GOOD)).toMatchObject({ ok: false, code: "callback_already_sent" });
      answer({ status: 302 });
      expect(await first).toEqual({ ok: true, httpStatus: 302 });
    });

    it("a callback the CLI refused (fx: 400, still waiting) may be pasted again", async () => {
      const { manager, flowId, deliverCallback } = started();
      deliverCallback.mockResolvedValueOnce({ status: 400 });
      expect(await manager.input(flowId, "loopback", GOOD)).toEqual({ ok: true, httpStatus: 400 });
      expect(await manager.input(flowId, "loopback", GOOD)).toEqual({ ok: true, httpStatus: 200 });
      expect(await manager.input(flowId, "loopback", GOOD)).toMatchObject({ ok: false, code: "callback_already_sent" });
    });

    it("Codex: a 302 to its /success page leaves the CLI waiting; the status is re-read and the flow ends as signed in", async () => {
      vi.useFakeTimers();
      const statuses = [LOGGED_OUT, LOGGED_IN];
      const ctx = setup(LOGGED_OUT, { callbackConfirmIntervalMs: 1_000 });
      ctx.runStatus.mockImplementation(async () => statuses.shift() ?? LOGGED_IN);
      ctx.deliverCallback.mockResolvedValueOnce({ status: 302 });
      const r = ctx.manager.start("codex", "codex.browser");
      if (!r.ok) throw new Error();
      ctx.ptys[0].print(fixture("codex/__fixtures__/login-browser.pty.txt"));
      const events: AuthFlowEvent[] = [];
      ctx.manager.subscribe(r.flowId, (e) => events.push(e));
      const cb = "http://127.0.0.1:1455/auth/callback?code=c&state=STATE_fixture_0123456789";
      expect(await ctx.manager.input(r.flowId, "loopback", cb)).toEqual({ ok: true, httpStatus: 302 });
      expect(ctx.deliverCallback).toHaveBeenCalledTimes(1);
      // The CLI does not exit by itself (it waits for /success).
      await vi.advanceTimersByTimeAsync(1_000); // first re-read: not yet
      expect(events.some((e) => e.type === "done")).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000); // second: ok → the CLI is ended
      await vi.advanceTimersByTimeAsync(0);
      expect(events.at(-1)).toMatchObject({ type: "done", result: "succeeded", status: { state: "ok" } });
      expect(ctx.deliverCallback).toHaveBeenCalledTimes(1);
    });

    it("a refused callback does not start the re-reads", async () => {
      vi.useFakeTimers();
      const { manager, flowId, deliverCallback, runStatus } = started();
      deliverCallback.mockResolvedValueOnce({ status: 400 });
      await manager.input(flowId, "loopback", GOOD);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runStatus).not.toHaveBeenCalled();
    });

    it("an unreachable callback server may be retried", async () => {
      const { manager, flowId, deliverCallback } = started();
      deliverCallback.mockRejectedValueOnce(new Error("ECONNREFUSED"));
      expect(await manager.input(flowId, "loopback", GOOD)).toMatchObject({ ok: false, status: 502, code: "callback_unreachable" });
      expect(await manager.input(flowId, "loopback", GOOD)).toEqual({ ok: true, httpStatus: 200 });
    });
  });

  describe("API keys (secretInput)", () => {
    const PROMPT = fixture("fx/__fixtures__/login-vercel-api-key.pty.txt");

    it("requires the key for a key method and refuses one for any other method", () => {
      const { manager } = setup();
      expect(manager.start("fx", "fx.vercel-key")).toMatchObject({ ok: false, status: 400, code: "secret_required" });
      expect(manager.start("fx", "fx.vercel-key", { secret: "two\nlines" })).toMatchObject({ ok: false, code: "secret_required" });
      expect(manager.start("fx", "fx.vercel-device", { secret: "k" })).toMatchObject({ ok: false, code: "unexpected_secret" });
    });

    it("PTY: types the key only once fx's hidden prompt is up, and never shows it", async () => {
      const { manager, ptys, audit } = setup({ stdout: '{"auth":"stored API key (profile file)"}', stderr: "", exitCode: 0 });
      const started = manager.start("fx", "fx.vercel-key", { secret: "vck_SECRETKEY_42" });
      if (!started.ok) throw new Error();
      expect(ptys[0].args).toEqual(["login", "vercel", "--api-key"]);
      const events: AuthFlowEvent[] = [];
      manager.subscribe(started.flowId, (e) => events.push(e));
      expect(events[0]).toEqual({ type: "steps", steps: [] });
      expect(ptys[0].written).toEqual([]);
      ptys[0].print(PROMPT);
      expect(ptys[0].written).toEqual(["vck_SECRETKEY_42\r"]);
      ptys[0].print("vck_SECRETKEY_42\r\nSaved API key to profile file.\r\n");
      ptys[0].exit(0);
      await settle(); await settle();
      expect(events.at(-1)).toMatchObject({ type: "done", result: "succeeded" });
      expect(JSON.stringify(events)).not.toContain("SECRETKEY");
      expect(JSON.stringify(audit.mock.calls)).not.toContain("SECRETKEY");
    });

    it("PTY: no prompt within the window → the terminal, and the key is never typed blind", async () => {
      vi.useFakeTimers();
      const { manager, ptys } = setup(LOGGED_OUT);
      const started = manager.start("fx", "fx.google-key", { secret: "AIzaKEY" });
      if (!started.ok) throw new Error();
      const events: AuthFlowEvent[] = [];
      manager.subscribe(started.flowId, (e) => events.push(e));
      await vi.advanceTimersByTimeAsync(MATCH_FALLBACK_MS);
      expect(stepsOf(events)).toEqual({ type: "steps", steps: [{ kind: "raw_terminal", id: "terminal" }] });
      ptys[0].print("Paste Gemini API key (input hidden): ");
      expect(ptys[0].written).toEqual([]);
    });

    it("an old login on the machine does not pass a key that was never written as saved", async () => {
      const { manager, ptys } = setup({ stdout: '{"auth":"stored API key (profile file)"}', stderr: "", exitCode: 0 });
      const started = manager.start("fx", "fx.google-key", { secret: "AIzaNEWKEY" });
      if (!started.ok) throw new Error();
      const events: AuthFlowEvent[] = [];
      manager.subscribe(started.flowId, (e) => events.push(e));
      ptys[0].print("error: profile is locked\r\n");
      ptys[0].exit(1);
      await settle(); await settle();
      expect(ptys[0].written).toEqual([]);
      expect(events.at(-1)).toMatchObject({ type: "done", result: "failed", message: expect.stringContaining("never asked for it") });
    });

    it("a written key the CLI then fails on is not saved, even with an old login present", async () => {
      const { manager, ptys } = setup({ stdout: '{"auth":"stored API key (profile file)"}', stderr: "", exitCode: 0 });
      const started = manager.start("fx", "fx.vercel-key", { secret: "vck_NEW" });
      if (!started.ok) throw new Error();
      const events: AuthFlowEvent[] = [];
      manager.subscribe(started.flowId, (e) => events.push(e));
      ptys[0].print(PROMPT);
      expect(ptys[0].written).toEqual(["vck_NEW\r"]);
      ptys[0].print("\r\nerror: could not write the profile file\r\n");
      ptys[0].exit(1);
      await settle(); await settle();
      expect(events.at(-1)).toMatchObject({ type: "done", result: "failed", message: expect.stringContaining("wasn't saved") });
    });

    it("no prompt → terminal: a key the user types there, a clean exit and an ok status count as saved", async () => {
      vi.useFakeTimers();
      const { manager, ptys } = setup({ stdout: '{"auth":"stored API key (profile file)"}', stderr: "", exitCode: 0 });
      const started = manager.start("fx", "fx.google-key", { secret: "AIzaKEY" });
      if (!started.ok) throw new Error();
      const events: AuthFlowEvent[] = [];
      manager.subscribe(started.flowId, (e) => events.push(e));
      await vi.advanceTimersByTimeAsync(MATCH_FALLBACK_MS);
      ptys[0].print("Gemini key please: ");
      manager.write(started.flowId, "AIzaTYPED\r");
      expect(ptys[0].written).toEqual(["AIzaTYPED\r"]);
      ptys[0].print("Saved\r\n");
      ptys[0].exit(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(events.at(-1)).toMatchObject({ type: "done", result: "succeeded" });
    });

    it("no prompt → terminal, nothing typed: still not a saved key", async () => {
      vi.useFakeTimers();
      const { manager, ptys } = setup({ stdout: '{"auth":"stored API key (profile file)"}', stderr: "", exitCode: 0 });
      const started = manager.start("fx", "fx.google-key", { secret: "AIzaKEY" });
      if (!started.ok) throw new Error();
      const events: AuthFlowEvent[] = [];
      manager.subscribe(started.flowId, (e) => events.push(e));
      await vi.advanceTimersByTimeAsync(MATCH_FALLBACK_MS);
      ptys[0].exit(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(events.at(-1)).toMatchObject({ type: "done", result: "failed" });
    });

    it("killed by a signal after the key was written (node-pty: exitCode 0, signal 15), with an old login: not saved", async () => {
      const { manager, ptys } = setup({ stdout: '{"auth":"stored API key (profile file)"}', stderr: "", exitCode: 0 });
      const started = manager.start("fx", "fx.vercel-key", { secret: "vck_NEW" });
      if (!started.ok) throw new Error();
      const events: AuthFlowEvent[] = [];
      manager.subscribe(started.flowId, (e) => events.push(e));
      ptys[0].print(PROMPT);
      expect(ptys[0].written).toEqual(["vck_NEW\r"]);
      ptys[0].exit(0, 15);
      await settle(); await settle();
      expect(events.at(-1)).toMatchObject({ type: "done", result: "failed" });
    });

    it("a write that throws (the CLI already gone) is not a saved key", async () => {
      const { manager, ptys } = setup({ stdout: '{"auth":"stored API key (profile file)"}', stderr: "", exitCode: 0 });
      const started = manager.start("fx", "fx.vercel-key", { secret: "vck_NEW" });
      if (!started.ok) throw new Error();
      const events: AuthFlowEvent[] = [];
      manager.subscribe(started.flowId, (e) => events.push(e));
      ptys[0].write = () => { throw new Error("EIO"); };
      ptys[0].print(PROMPT);
      ptys[0].exit(0);
      await settle(); await settle();
      expect(events.at(-1)).toMatchObject({ type: "done", result: "failed" });
    });

    it("pipe (codex --with-api-key refuses a TTY): key + newline, then end of input", () => {
      const { manager, ptys, pipes } = setup();
      const started = manager.start("codex", "codex.api-key", { secret: "sk-SECRET" });
      if (!started.ok) throw new Error();
      expect(ptys).toHaveLength(0);
      expect(pipes[0].args).toEqual(["login", "--with-api-key"]);
      expect(pipes[0].written).toEqual(["sk-SECRET\n"]);
      expect(pipes[0].ended).toBe(true);
    });

    it("a key just entered is always saved, even when already signed in", async () => {
      const { manager } = setup();
      expect(await manager.alreadySignedIn("codex", "codex.api-key")).toBeNull();
      expect(await manager.alreadySignedIn("codex", "codex.device")).toMatchObject({ state: "ok" });
    });
  });
});
