import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentInstallManager, INSTALL_TIMEOUT_MS, type InstallManagerDeps } from "./install-manager.js";
import { getInstallSpec } from "../protocol/install-specs.js";
import type { AgentInstallStatus, InstallFlowEvent } from "../protocol/agent-install.js";
import type { PtyLike } from "../agent-auth/pty-flow-core.js";

vi.mock("../utils/process-tree.js", () => ({ killProcessTree: vi.fn(() => false) }));

class FakePty implements PtyLike {
  pid = 4242;
  written: string[] = [];
  private dataListeners: Array<(d: string) => void> = [];
  private exitListeners: Array<(e: { exitCode: number; signal?: number }) => void> = [];
  constructor(public file: string, public args: string[], public env: Record<string, string>) {}
  onData(l: (d: string) => void) { this.dataListeners.push(l); }
  onExit(l: (e: { exitCode: number; signal?: number }) => void) { this.exitListeners.push(l); }
  write(d: string) { this.written.push(d); }
  resize() {}
  kill() { this.exit(0, 15); }
  print(d: string) { for (const l of this.dataListeners) l(d); }
  exit(code = 0, signal?: number) { for (const l of this.exitListeners) l({ exitCode: code, ...(signal ? { signal } : {}) }); }
}

const NOT_INSTALLED: AgentInstallStatus = { installed: false, methods: [], docsUrl: "d" };
const INSTALLED: AgentInstallStatus = {
  installed: true,
  binary: { path: "/home/u/.local/bin/codex", version: "0.177.3" },
  methods: [],
  docsUrl: "d",
  auth: { state: "missing" },
};

function setup(status: AgentInstallStatus = INSTALLED, extra: Partial<InstallManagerDeps> = {}) {
  const ptys: FakePty[] = [];
  const audit = vi.fn();
  const readStatus = vi.fn(async () => status);
  const manager = new AgentInstallManager({
    getSpec: getInstallSpec,
    platform: "linux",
    hasCommand: () => true,
    spawn: (file, args, opts) => { const p = new FakePty(file, args, opts.env); ptys.push(p); return p; },
    readStatus,
    audit,
    retainMs: 60_000,
    ...extra,
  });
  return { manager, ptys, audit, readStatus };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

function startOk(manager: AgentInstallManager, agent: Parameters<AgentInstallManager["start"]>[0] = "codex", method = "codex.standalone-sh"): string {
  const started = manager.start(agent, method);
  if (!started.ok) throw new Error(`start failed: ${started.code}`);
  return started.flowId;
}

afterEach(() => { vi.useRealTimers(); });

describe("AgentInstallManager", () => {
  it("runs the spec's fixed command and replays output + done (with the login status) to a late subscriber", async () => {
    const { manager, ptys } = setup();
    const flowId = startOk(manager);
    expect(ptys[0].file).toBe("sh");
    expect(ptys[0].args).toEqual(["-c", "curl -fsSL https://chatgpt.com/codex/install.sh | sh"]);
    expect(ptys[0].env.TERM).toBe("xterm-256color");
    // Pipe output has bare newlines; the terminal view gets CR LF.
    ptys[0].print("Installing codex…\n");
    ptys[0].exit(0);
    await settle(); await settle();
    const events: InstallFlowEvent[] = [];
    manager.subscribe(flowId, (e) => events.push(e));
    expect(events).toEqual([
      { type: "output", data: "Installing codex…\r\n" },
      { type: "done", result: "succeeded", binary: INSTALLED.binary, auth: { state: "missing" }, exitCode: 0 },
    ]);
  });

  it("success is the status, not the exit code: `curl | sh` exiting 0 without a binary failed", async () => {
    const { manager, ptys } = setup(NOT_INSTALLED);
    const flowId = startOk(manager);
    const events: InstallFlowEvent[] = [];
    manager.subscribe(flowId, (e) => events.push(e));
    ptys[0].print("curl: (7) Failed to connect\r\n");
    ptys[0].exit(0);
    await settle(); await settle();
    expect(events.at(-1)).toEqual({ type: "done", result: "failed", exitCode: 0, message: "The installer finished, but codex wasn't found afterwards." });
  });

  it("a non-zero exit that installed anyway succeeded; one that left a broken binary failed", async () => {
    const ok = setup();
    const id = startOk(ok.manager);
    const events: InstallFlowEvent[] = [];
    ok.manager.subscribe(id, (e) => events.push(e));
    ok.ptys[0].exit(1);
    await settle(); await settle();
    expect(events.at(-1)).toMatchObject({ result: "succeeded", exitCode: 1 });

    const broken = setup({ installed: false, binary: { path: "/h/.local/bin/codex", version: null }, methods: [], docsUrl: "d" });
    const id2 = startOk(broken.manager);
    const events2: InstallFlowEvent[] = [];
    broken.manager.subscribe(id2, (e) => events2.push(e));
    broken.ptys[0].exit(7);
    await settle(); await settle();
    expect(events2.at(-1)).toEqual({
      type: "done",
      result: "failed",
      binary: { path: "/h/.local/bin/codex", version: null },
      exitCode: 7,
      message: "The installer exited with code 7, but /h/.local/bin/codex didn't report a version.",
    });
  });

  it("an update succeeds only once the version is no longer below the minimum", async () => {
    const outdated: AgentInstallStatus = { installed: true, binary: { path: "/h/.local/bin/fx", version: "0.0.16" }, methods: [], docsUrl: "d", outdated: { minVersion: "0.0.17" } };
    const { manager, ptys, readStatus } = setup(outdated);
    const id = startOk(manager, "fx", "fx.setup-sh");
    const events: InstallFlowEvent[] = [];
    manager.subscribe(id, (e) => events.push(e));
    ptys[0].exit(0);
    await settle(); await settle();
    expect(events.at(-1)).toMatchObject({
      result: "failed",
      binary: outdated.binary,
      message: "The installer finished, but /h/.local/bin/fx is still 0.0.16; 0.0.17 or newer is needed.",
    });

    readStatus.mockResolvedValue({ ...outdated, binary: { path: "/h/.local/bin/fx", version: "0.0.20" }, outdated: undefined });
    const id2 = startOk(manager, "fx", "fx.setup-sh");
    const events2: InstallFlowEvent[] = [];
    manager.subscribe(id2, (e) => events2.push(e));
    ptys[1].exit(0);
    await settle(); await settle();
    expect(events2.at(-1)).toMatchObject({ result: "succeeded", binary: { version: "0.0.20" } });
  });

  it("refuses unknown methods, methods for another agent or platform, and missing tools", () => {
    const { manager, ptys } = setup(INSTALLED, { hasCommand: (n) => n !== "curl" });
    expect(manager.start("codex", "nope")).toMatchObject({ ok: false, status: 400, code: "unknown_method" });
    expect(manager.start("codex", "fx.setup-sh")).toMatchObject({ ok: false, status: 400, code: "unknown_method" });
    expect(manager.start("codex", "codex.standalone-sh")).toMatchObject({ ok: false, status: 409, code: "method_unavailable", missing: ["curl"] });
    const win = setup(INSTALLED, { platform: "win32" });
    expect(win.manager.start("fx", "fx.setup-sh")).toMatchObject({ ok: false, status: 409, code: "method_unavailable" });
    expect(ptys).toHaveLength(0);
    expect(win.ptys).toHaveLength(0);
  });

  it("one install per agent (the 409 names it), another agent may run; a sign-in for the agent blocks it", () => {
    const login = { current: null as string | null };
    const { manager } = setup(INSTALLED, { otherFlowFor: (t) => (t === "fx" && login.current ? { kind: "login", flowId: login.current } : null) });
    const first = startOk(manager);
    expect(manager.runningFor("codex")).toBe(first);
    expect(manager.start("codex", "codex.standalone-sh")).toMatchObject({ ok: false, status: 409, code: "install_in_progress", flowId: first });
    login.current = "login-1";
    expect(manager.start("fx", "fx.setup-sh")).toMatchObject({ ok: false, status: 409, code: "login_in_progress" });
    login.current = null;
    expect(manager.start("fx", "fx.setup-sh").ok).toBe(true);
  });

  it("cancel reports cancelled unless the install completed anyway, and frees the slot", async () => {
    const { manager, ptys, readStatus } = setup(NOT_INSTALLED);
    const flowId = startOk(manager);
    const events: InstallFlowEvent[] = [];
    manager.subscribe(flowId, (e) => events.push(e));
    expect(manager.cancel(flowId)).toBe(true);
    await settle(); await settle();
    expect(events.at(-1)).toMatchObject({ type: "done", result: "cancelled", exitCode: null, message: "The install was cancelled." });
    expect(manager.runningFor("codex")).toBeNull();

    readStatus.mockResolvedValue(INSTALLED);
    const again = startOk(manager);
    const events2: InstallFlowEvent[] = [];
    manager.subscribe(again, (e) => events2.push(e));
    manager.cancel(again);
    await settle(); await settle();
    expect(events2.at(-1)).toMatchObject({ result: "succeeded" });
    expect(ptys).toHaveLength(2);
    expect(manager.cancel("nope")).toBe(false);
  });

  it("times out after 10 minutes and is discarded 60s after done", async () => {
    vi.useFakeTimers();
    const { manager } = setup(NOT_INSTALLED);
    const flowId = startOk(manager);
    const events: InstallFlowEvent[] = [];
    manager.subscribe(flowId, (e) => events.push(e));
    await vi.advanceTimersByTimeAsync(INSTALL_TIMEOUT_MS);
    expect(events.at(-1)).toMatchObject({ result: "timeout", message: "The install timed out after 10 minutes." });
    expect(manager.has(flowId)).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(manager.has(flowId)).toBe(false);
  });

  it("forwards terminal input (an installer may ask y/n)", () => {
    const { manager, ptys } = setup();
    const flowId = startOk(manager);
    manager.write(flowId, "y\r");
    expect(ptys[0].written).toEqual(["y\r"]);
  });

  it("audits identifiers only, never output", async () => {
    const { manager, ptys, audit } = setup();
    const flowId = startOk(manager);
    ptys[0].print("token=SECRET\r\n");
    ptys[0].exit(0);
    await settle(); await settle();
    expect(audit.mock.calls.map((c) => c[0])).toEqual([
      { flowId, agentType: "codex", methodId: "codex.standalone-sh", event: "started" },
      { flowId, agentType: "codex", methodId: "codex.standalone-sh", event: "succeeded" },
    ]);
    expect(JSON.stringify(audit.mock.calls)).not.toContain("SECRET");
  });
});
