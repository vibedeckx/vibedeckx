/**
 * Worker-side agent login flows (design: .dev/agent-login-design.md §4).
 *
 * Runs an AuthMethod's CLI command in a PTY on this machine, as the worker's
 * own user and environment — the same identity the agent processes run under.
 *
 * Steps: a method without matchers presents one `raw_terminal` step (the UI
 * shows the PTY). A method with matchers starts with no steps; its matchers
 * read the ANSI-stripped output and, once one recognises the link and code,
 * the flow presents `open_url`. If none has matched after
 * MATCH_FALLBACK_MS the flow falls back to `raw_terminal` — and still
 * upgrades to `open_url` should the CLI print it later (a slow `npx` start).
 *
 * Secrecy: PTY bytes are device codes, authorization links and pasted codes.
 * They live only in the flow's in-memory state (output buffer, steps snapshot) (for the first subscriber, who
 * may connect after the CLI printed its one-time code) and on the channel —
 * never in logs, the DB or any session transcript.
 *
 * Success is decided by re-running the agent's status command after the
 * process exits (`state === "ok"`), never by the exit code or output.
 */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import type { AgentType } from "../agent-types.js";
import { normalizePtyText, type AgentAuthSpec, type AuthFlowEvent, type AuthFlowResult, type AuthMethod, type AuthStatus, type AuthStep, type CliOutput } from "../protocol/agent-auth.js";
import { killProcessTree } from "../utils/process-tree.js";

export const FLOW_TIMEOUT_MS = 15 * 60 * 1000;
/** How long a finished flow stays readable for a late subscriber. */
export const FLOW_RETAIN_AFTER_DONE_MS = 60 * 1000;
export const MAX_FLOWS_PER_MACHINE = 3;
/** After SIGTERM, how long before SIGKILL; and again before the flow is closed without an exit. */
export const KILL_GRACE_MS = 5 * 1000;
const STATUS_TIMEOUT_MS = 30 * 1000;
/** Without a matcher hit by then, a flow with matchers shows the terminal. */
export const MATCH_FALLBACK_MS = 10 * 1000;
/** Replay buffer cap; a login prints a few KB. Keeps the tail. */
const MAX_OUTPUT_CHARS = 256 * 1024;

const TERMINAL_STEP: AuthStep = { kind: "raw_terminal", id: "terminal" };

/** The slice of node-pty this module uses — injectable for tests. */
export interface PtyLike {
  pid: number;
  onData(listener: (data: string) => void): unknown;
  onExit(listener: (e: { exitCode: number; signal?: number }) => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}

export type PtySpawner = (file: string, args: string[], opts: { cwd: string; env: Record<string, string>; cols: number; rows: number }) => PtyLike;
export type StatusRunner = (file: string, args: string[], env: Record<string, string>) => Promise<CliOutput>;

export interface FlowManagerDeps {
  getSpec(agentType: AgentType): AgentAuthSpec;
  /**
   * How to launch the agent's CLI on this machine — the same resolution the
   * agent sessions use (native binary, else the `npx` fallback where one
   * exists). `args` is prepended to the method's argv. Null: not installed.
   */
  resolveCommand(agentType: AgentType): CliCommand | null;
  spawnPty?: PtySpawner;
  runStatus?: StatusRunner;
  /** Audit line (no input or output content). */
  audit?(entry: { flowId: string; agentType: AgentType; methodId: string; event: "started" | AuthFlowResult }): void;
  now?: () => number;
  timeoutMs?: number;
  retainMs?: number;
  matchFallbackMs?: number;
}

export interface CliCommand {
  file: string;
  args: string[];
}

export type FlowListener = (event: AuthFlowEvent) => void;

interface Flow {
  id: string;
  agentType: AgentType;
  method: AuthMethod;
  pty: PtyLike;
  steps: AuthStep[];
  output: string;
  /** A matcher recognised the output; steps are final. */
  matched: boolean;
  matchFallback: ReturnType<typeof setTimeout> | null;
  done: Extract<AuthFlowEvent, { type: "done" }> | null;
  /** Set by cancel/timeout before the kill, so the exit reports why. */
  endReason: "cancelled" | "timeout" | null;
  listeners: Set<FlowListener>;
  timeout: ReturnType<typeof setTimeout> | null;
  discard: ReturnType<typeof setTimeout> | null;
  /** SIGKILL escalation / forced finish after a kill that did not end the process. */
  killTimers: Array<ReturnType<typeof setTimeout>>;
  /** True from the first finish() call — exit and a forced finish may race. */
  finishing: boolean;
}

export type StartFlowResult =
  | { ok: true; flowId: string }
  /** `flowId` on a 409: the flow already running for this agent, so its owner can re-attach or cancel. */
  | { ok: false; status: 400 | 404 | 409 | 429; error: string; code: string; flowId?: string };

export class AgentAuthFlowManager {
  private flows = new Map<string, Flow>();

  constructor(private readonly deps: FlowManagerDeps) {}

  start(agentType: AgentType, methodId: string): StartFlowResult {
    const spec = this.deps.getSpec(agentType);
    const method = spec.methods.find((m) => m.id === methodId);
    if (!method) return { ok: false, status: 400, code: "unknown_method", error: `Unknown login method: ${methodId}` };
    if (method.needsLoopbackCallback) {
      return { ok: false, status: 400, code: "method_unavailable", error: `${method.label} cannot be completed in a terminal yet.` };
    }
    const live = [...this.flows.values()].filter((f) => !f.done);
    const running = live.find((f) => f.agentType === agentType);
    if (running) {
      return { ok: false, status: 409, code: "flow_in_progress", error: "A sign-in for this agent is already in progress on this machine.", flowId: running.id };
    }
    if (live.length >= MAX_FLOWS_PER_MACHINE) {
      return { ok: false, status: 429, code: "too_many_flows", error: "Too many sign-ins in progress on this machine." };
    }
    const command = this.deps.resolveCommand(agentType);
    if (!command) return { ok: false, status: 404, code: "cli_missing", error: `The ${agentType} CLI is not installed on this machine.` };

    const env = this.env(method.env);
    const launch = windowsShimLaunch(command.file, [...command.args, ...method.argv]);
    const pty = this.spawn()(launch.file, launch.args, { cwd: homedir(), env, cols: 100, rows: 30 });
    const flow: Flow = {
      id: randomUUID(),
      agentType,
      method,
      pty,
      steps: method.matchers.length ? [] : [TERMINAL_STEP],
      output: "",
      matched: false,
      matchFallback: null,
      done: null,
      endReason: null,
      listeners: new Set(),
      timeout: null,
      discard: null,
      killTimers: [],
      finishing: false,
    };
    this.flows.set(flow.id, flow);
    this.deps.audit?.({ flowId: flow.id, agentType, methodId, event: "started" });

    pty.onData((data) => {
      if (flow.done) return;
      flow.output = (flow.output + data).slice(-MAX_OUTPUT_CHARS);
      this.emit(flow, { type: "output", data });
      this.runMatchers(flow);
    });
    pty.onExit(() => {
      void this.finish(flow, command, spec);
    });
    flow.timeout = setTimeout(() => {
      flow.endReason ??= "timeout";
      this.kill(flow);
    }, this.deps.timeoutMs ?? FLOW_TIMEOUT_MS);
    flow.timeout.unref?.();
    if (method.matchers.length) {
      flow.matchFallback = setTimeout(() => {
        flow.matchFallback = null;
        if (flow.done || flow.matched) return;
        flow.steps = [TERMINAL_STEP];
        this.emit(flow, { type: "steps", steps: flow.steps });
      }, this.deps.matchFallbackMs ?? MATCH_FALLBACK_MS);
      flow.matchFallback.unref?.();
    }
    return { ok: true, flowId: flow.id };
  }

  /**
   * The agent's status when it is ALREADY signed in on this machine, else
   * null — so "Sign in" can skip the login when the user signed in elsewhere
   * (another session's card, a terminal). Null too for an unknown method or a
   * missing CLI: start() then reports those. Only `state === "ok"` skips;
   * missing, expired and unknown all run the login.
   */
  async alreadySignedIn(agentType: AgentType, methodId: string): Promise<AuthStatus | null> {
    const spec = this.deps.getSpec(agentType);
    if (!spec.methods.some((m) => m.id === methodId)) return null;
    const command = this.deps.resolveCommand(agentType);
    if (!command) return null;
    try {
      const status = spec.status.parse(await this.status()(command.file, [...command.args, ...spec.status.argv], this.env()));
      return status.state === "ok" ? status : null;
    } catch {
      return null;
    }
  }

  has(flowId: string): boolean {
    return this.flows.has(flowId);
  }

  /** False when the flow is unknown (never existed, or discarded). */
  cancel(flowId: string): boolean {
    const flow = this.flows.get(flowId);
    if (!flow) return false;
    if (flow.done) return true;
    flow.endReason ??= "cancelled";
    this.kill(flow);
    return true;
  }

  /**
   * Subscribe: the listener first receives the replay — current steps, the
   * PTY output so far, and `done` if finished — then live events. Returns
   * null for an unknown flow.
   */
  subscribe(flowId: string, listener: FlowListener): (() => void) | null {
    const flow = this.flows.get(flowId);
    if (!flow) return null;
    listener({ type: "steps", steps: flow.steps });
    if (flow.output) listener({ type: "output", data: flow.output });
    if (flow.done) {
      listener(flow.done);
      return () => {};
    }
    flow.listeners.add(listener);
    return () => { flow.listeners.delete(listener); };
  }

  write(flowId: string, data: string): void {
    const flow = this.flows.get(flowId);
    if (!flow || flow.done) return;
    try { flow.pty.write(data); } catch { /* exited */ }
  }

  resize(flowId: string, cols: number, rows: number): void {
    const flow = this.flows.get(flowId);
    if (!flow || flow.done) return;
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 10 || rows < 2 || cols > 500 || rows > 200) return;
    try { flow.pty.resize(cols, rows); } catch { /* exited */ }
  }

  /** Kill every live flow (worker shutdown). */
  shutdown(): void {
    for (const flow of this.flows.values()) {
      if (!flow.done) { flow.endReason ??= "cancelled"; this.kill(flow); }
      if (flow.timeout) clearTimeout(flow.timeout);
      if (flow.matchFallback) clearTimeout(flow.matchFallback);
      if (flow.discard) clearTimeout(flow.discard);
      for (const t of flow.killTimers) clearTimeout(t);
    }
  }

  private async finish(flow: Flow, command: CliCommand, spec: AgentAuthSpec): Promise<void> {
    if (flow.done || flow.finishing) return;
    flow.finishing = true;
    if (flow.timeout) { clearTimeout(flow.timeout); flow.timeout = null; }
    if (flow.matchFallback) { clearTimeout(flow.matchFallback); flow.matchFallback = null; }
    for (const t of flow.killTimers) clearTimeout(t);
    flow.killTimers = [];
    let status: AuthStatus;
    try {
      status = spec.status.parse(await this.status()(command.file, [...command.args, ...spec.status.argv], this.env()));
    } catch (err) {
      status = { state: "unknown", detail: err instanceof Error ? err.message : String(err) };
    }
    let result: AuthFlowResult;
    let message: string | undefined;
    if (status.state === "ok") {
      // Even a cancelled flow may have completed the login first; the status
      // is the only truth.
      result = "succeeded";
    } else if (flow.endReason) {
      result = flow.endReason;
      message = flow.endReason === "timeout" ? "Sign-in timed out after 15 minutes." : "Sign-in was cancelled.";
    } else {
      result = "failed";
      message = status.detail ? `Still not signed in: ${status.detail}` : "Still not signed in.";
    }
    flow.done = { type: "done", result, status, ...(message ? { message } : {}) };
    this.deps.audit?.({ flowId: flow.id, agentType: flow.agentType, methodId: flow.method.id, event: result });
    this.emit(flow, flow.done);
    flow.listeners.clear();
    flow.discard = setTimeout(() => this.flows.delete(flow.id), this.deps.retainMs ?? FLOW_RETAIN_AFTER_DONE_MS);
    flow.discard.unref?.();
  }

  /**
   * Re-read the whole output (a link and its code arrive in separate chunks,
   * an escape sequence can straddle two) until the first hit; after that the
   * steps stay as they are.
   */
  private runMatchers(flow: Flow): void {
    if (flow.matched || !flow.method.matchers.length) return;
    const text = normalizePtyText(flow.output);
    const ctx = { now: this.now() };
    const steps: AuthStep[] = [];
    for (const matcher of flow.method.matchers) {
      try {
        const step = matcher(text, ctx);
        if (step) steps.push(step);
      } catch { /* a broken matcher only costs the structured view */ }
    }
    if (!steps.length) return;
    flow.matched = true;
    if (flow.matchFallback) { clearTimeout(flow.matchFallback); flow.matchFallback = null; }
    flow.steps = steps;
    this.emit(flow, { type: "steps", steps });
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private emit(flow: Flow, event: AuthFlowEvent): void {
    for (const listener of flow.listeners) {
      try { listener(event); } catch { /* a broken subscriber must not stop the flow */ }
    }
  }

  private kill(flow: Flow, command?: CliCommand, spec?: AgentAuthSpec): void {
    // The CLI may have spawned helpers (a local callback server); take the tree.
    if (!killProcessTree(flow.pty.pid, "SIGTERM")) {
      try { flow.pty.kill(); } catch { /* already gone */ }
    }
    if (flow.killTimers.length) return;
    // A CLI that ignores SIGTERM must not hold this agent's slot forever:
    // escalate, then close the flow even if no exit is ever reported.
    const escalate = setTimeout(() => {
      if (flow.done || flow.finishing) return;
      if (!killProcessTree(flow.pty.pid, "SIGKILL")) {
        try { flow.pty.kill("SIGKILL"); } catch { /* already gone */ }
      }
    }, KILL_GRACE_MS);
    const force = setTimeout(() => {
      if (flow.done || flow.finishing) return;
      console.warn(`[AgentAuth] flow ${flow.id}: no exit after kill; closing it`);
      void this.finish(flow, command ?? this.deps.resolveCommand(flow.agentType) ?? { file: "", args: [] }, spec ?? this.deps.getSpec(flow.agentType));
    }, KILL_GRACE_MS * 2);
    escalate.unref?.();
    force.unref?.();
    flow.killTimers.push(escalate, force);
  }

  private env(extra?: Record<string, string>): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") env[k] = v;
    return { ...env, TERM: "xterm-256color", ...extra };
  }

  private spawn(): PtySpawner {
    if (this.deps.spawnPty) return this.deps.spawnPty;
    throw new Error("AgentAuthFlowManager: no PTY spawner");
  }

  private status(): StatusRunner {
    return this.deps.runStatus ?? runStatusCommand;
  }
}

/** Run a status command over pipes; never rejects on a non-zero exit. */
export function runStatusCommand(file: string, args: string[], env: Record<string, string>): Promise<CliOutput> {
  return new Promise((resolve) => {
    if (!file) { resolve({ stdout: "", stderr: "CLI not found", exitCode: null }); return; }
    const launch = windowsShimLaunch(file, args);
    execFile(launch.file, launch.args, { env, timeout: STATUS_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true, cwd: homedir() }, (err, stdout, stderr) => {
      const code = err && typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : err ? null : 0;
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), exitCode: code });
    });
  });
}

/**
 * The agent's CLI as the sessions launch it: the native binary (first line of
 * `where` on Windows, which may list several), else `npx -y <package>` when
 * the agent has an npm fallback.
 */
export function resolveAgentCliCommand(
  nativeBinary: string | null,
  spec: Pick<AgentAuthSpec, "npxPackage">,
  findNpx: () => string | null,
): CliCommand | null {
  const first = (p: string | null) => p?.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? null;
  const native = first(nativeBinary);
  if (native) return { file: native, args: [] };
  if (!spec.npxPackage) return null;
  const npx = first(findNpx());
  return npx ? { file: npx, args: ["-y", spec.npxPackage] } : null;
}

/**
 * Windows: an npm `.cmd`/`.bat` shim cannot be exec'd directly (execFile and
 * node-pty both need a real executable), so it runs through cmd.exe. Native
 * `.exe` files and every other platform pass through unchanged.
 */
export function windowsShimLaunch(file: string, args: string[], platform: NodeJS.Platform = process.platform): CliCommand {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(file)) return { file, args };
  return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", file, ...args] };
}
