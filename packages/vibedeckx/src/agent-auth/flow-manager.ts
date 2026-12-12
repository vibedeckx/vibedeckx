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
 * Several steps can be active at once: a browser sign-in shows `open_url`
 * together with `ask_text` (paste the code the page shows) or
 * `loopback_paste` (paste the localhost address the browser landed on). Each
 * matcher's first hit is kept; steps grow as more matchers hit.
 *
 * Secrecy: PTY bytes are device codes, authorization links and pasted codes.
 * They live only in the flow's in-memory state (output buffer, steps
 * snapshot — for the first subscriber, who may connect after the CLI printed
 * its one-time code) and on the channel — never in logs, the DB or any
 * session transcript. Values the user submits (a pasted code, an API key, a
 * callback URL) are kept only as long as needed to write or deliver them,
 * and are masked out of the CLI's output (it may echo them) before that
 * output is buffered or sent (see redact.ts).
 *
 * Success is decided by re-running the agent's status command after the
 * process exits (`state === "ok"`), never by the exit code or output.
 */
import { execFile, spawn } from "node:child_process";
import http from "node:http";
import { homedir } from "node:os";
import type { AgentType } from "../agent-types.js";
import {
  cleanTextInput,
  normalizePtyText,
  validateLoopbackCallback,
  type AgentAuthSpec,
  type AuthFlowEvent,
  type AuthFlowResult,
  type AuthMethod,
  type AuthStatus,
  type AuthStep,
  type CliOutput,
  type LoopbackExpectation,
  type StepMatch,
} from "../protocol/agent-auth.js";
import { treeSpawnOptions } from "../utils/process-tree.js";
import { SecretRedactor } from "./redact.js";
import { PtyFlowCore, type CoreFlow, type PtySpawner } from "./pty-flow-core.js";

export const FLOW_TIMEOUT_MS = 15 * 60 * 1000;
export { FLOW_RETAIN_AFTER_DONE_MS, KILL_GRACE_MS } from "./pty-flow-core.js";
export type { PtyLike, PtySpawner } from "./pty-flow-core.js";
export const MAX_FLOWS_PER_MACHINE = 3;
const STATUS_TIMEOUT_MS = 30 * 1000;
/** Without a matcher hit by then, a flow with matchers shows the terminal. */
export const MATCH_FALLBACK_MS = 10 * 1000;
/**
 * After the CLI accepted a pasted callback, how often / how many times its
 * status is re-read. Codex answers the callback with a 302 to its own
 * `/success` page and keeps waiting for that request (never sent: redirects
 * are not followed), so a login that is already saved would otherwise hang
 * until the flow timeout.
 */
export const CALLBACK_CONFIRM_INTERVAL_MS = 2 * 1000;
const CALLBACK_CONFIRM_ATTEMPTS = 15;
/** A pasted callback is delivered with one GET; the CLI may exchange the code before it answers. */
export const CALLBACK_TIMEOUT_MS = 30 * 1000;

const TERMINAL_STEP: AuthStep = { kind: "raw_terminal", id: "terminal" };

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
  /** For `pty: false` methods: plain pipes. Default: child_process. */
  spawnPipe?: PtySpawner;
  runStatus?: StatusRunner;
  /** Deliver a validated loopback callback: ONE GET, redirects not followed. */
  deliverCallback?(url: string): Promise<{ status: number }>;
  /**
   * Another flow that runs this agent's CLI setup on the machine (an
   * install): a sign-in waits for it. Null when there is none.
   */
  otherFlowFor?(agentType: AgentType): { kind: string; flowId: string } | null;
  /** Audit line (no input or output content). */
  audit?(entry: { flowId: string; agentType: AgentType; methodId: string; event: "started" | "input" | AuthFlowResult; step?: AuthStep["kind"] }): void;
  now?: () => number;
  timeoutMs?: number;
  retainMs?: number;
  matchFallbackMs?: number;
  callbackConfirmIntervalMs?: number;
}

export interface CliCommand {
  file: string;
  args: string[];
}

export type FlowListener = (event: AuthFlowEvent) => void;

type AuthDone = Extract<AuthFlowEvent, { type: "done" }>;

/** The login's own state; the core adds the process, output and lifecycle. */
interface LoginFields {
  agentType: AgentType;
  method: AuthMethod;
  steps: AuthStep[];
  /** Per matcher, its first hit (kept as is: an expiry is dated from that moment). */
  hits: Array<StepMatch | null>;
  /** From the loopback_paste hit: what a pasted callback must match. */
  loopback: LoopbackExpectation | null;
  /** "delivering" while a GET is in flight; "delivered" once the CLI accepted one (2xx/3xx). */
  callback: "none" | "delivering" | "delivered";
  /** An API key waiting for the CLI's prompt; dropped once written or when the flow falls back. */
  pendingSecret: string | null;
  /**
   * The API key reached the CLI: typed at its prompt or piped by the worker,
   * or — after a fallback to the terminal — typed there by the user.
   */
  secretWritten: boolean;
  redactor: SecretRedactor;
  /** Status re-reads after an accepted callback (see CALLBACK_CONFIRM_INTERVAL_MS). */
  confirmTimer: ReturnType<typeof setTimeout> | null;
  matchFallback: ReturnType<typeof setTimeout> | null;
}

type Flow = CoreFlow<LoginFields, AuthDone>;

export type FlowInputResult =
  | { ok: true; httpStatus?: number }
  | { ok: false; status: 400 | 404 | 409 | 502; error: string; code: string };

export type StartFlowResult =
  | { ok: true; flowId: string }
  /** `flowId` on a 409: the flow already running for this agent, so its owner can re-attach or cancel. */
  | { ok: false; status: 400 | 404 | 409 | 429; error: string; code: string; flowId?: string };

export class AgentAuthFlowManager {
  private readonly core: PtyFlowCore<LoginFields, AuthFlowEvent, AuthDone>;

  constructor(private readonly deps: FlowManagerDeps) {
    this.core = new PtyFlowCore({ label: "AgentAuth", retainMs: deps.retainMs });
  }

  /** The live sign-in for an agent on this machine, if any. */
  runningFor(agentType: AgentType): string | null {
    return this.core.live().find((f) => f.agentType === agentType)?.id ?? null;
  }

  /**
   * `secret`: the API key for a `secretInput` method (required there, refused
   * elsewhere). Held in memory only until written to the CLI.
   */
  start(agentType: AgentType, methodId: string, opts: { secret?: unknown } = {}): StartFlowResult {
    const spec = this.deps.getSpec(agentType);
    const method = spec.methods.find((m) => m.id === methodId);
    if (!method) return { ok: false, status: 400, code: "unknown_method", error: `Unknown login method: ${methodId}` };
    let secret: string | null = null;
    if (method.secretInput) {
      secret = cleanTextInput(opts.secret);
      if (!secret) return { ok: false, status: 400, code: "secret_required", error: `Enter the ${method.secretInput.label}.` };
    } else if (opts.secret !== undefined) {
      return { ok: false, status: 400, code: "unexpected_secret", error: `${method.label} does not take a key.` };
    }
    const live = this.core.live();
    const running = live.find((f) => f.agentType === agentType);
    if (running) {
      return { ok: false, status: 409, code: "flow_in_progress", error: "A sign-in for this agent is already in progress on this machine.", flowId: running.id };
    }
    if (this.deps.otherFlowFor?.(agentType)) {
      return { ok: false, status: 409, code: "install_in_progress", error: "This agent is being installed on this machine. Sign in once the install has finished." };
    }
    if (live.length >= MAX_FLOWS_PER_MACHINE) {
      return { ok: false, status: 429, code: "too_many_flows", error: "Too many sign-ins in progress on this machine." };
    }
    const command = this.deps.resolveCommand(agentType);
    if (!command) return { ok: false, status: 404, code: "cli_missing", error: `The ${agentType} CLI is not installed on this machine.` };

    const env = this.env(method.env);
    const launch = windowsShimLaunch(command.file, [...command.args, ...method.argv]);
    const spawner = method.pty ? this.spawn() : (this.deps.spawnPipe ?? pipeSpawner);
    const pty = spawner(launch.file, launch.args, { cwd: homedir(), env, cols: 100, rows: 30 });
    const redactor = new SecretRedactor();
    if (secret) redactor.add(secret);
    const fields: LoginFields = {
      agentType,
      method,
      // Structured methods start with nothing to show ("starting"); an
      // API-key method shows no steps at all unless it falls back.
      steps: method.matchers.length || method.secretInput ? [] : [TERMINAL_STEP],
      hits: method.matchers.map(() => null),
      loopback: null,
      callback: "none",
      pendingSecret: secret,
      secretWritten: false,
      redactor,
      confirmTimer: null,
      matchFallback: null,
    };
    const flow = this.core.add(pty, fields, {
      replayPrefix: (f) => [{ type: "steps", steps: f.steps }],
      // A tail that may be the start of a secret stays held until later
      // output decides it — never released on a timer (redact.ts).
      transformOutput: (f, data) => f.redactor.push(data),
      afterOutput: (f) => {
        this.runMatchers(f);
        this.writeSecretIfPrompted(f);
      },
      clearTimers: (f) => {
        if (f.matchFallback) { clearTimeout(f.matchFallback); f.matchFallback = null; }
        if (f.confirmTimer) { clearTimeout(f.confirmTimer); f.confirmTimer = null; }
      },
      complete: (f) => this.complete(f, command, spec),
    }, this.deps.timeoutMs ?? FLOW_TIMEOUT_MS);
    this.deps.audit?.({ flowId: flow.id, agentType, methodId, event: "started" });

    if (!method.pty && flow.pendingSecret !== null) {
      // Pipe mode (`codex login --with-api-key`): the key, then end-of-input.
      try {
        pty.write(`${flow.pendingSecret}\n`);
        pty.endInput?.();
        flow.secretWritten = true;
      } catch { /* exited; complete() reports it */ }
      flow.pendingSecret = null;
    } else {
      this.writeSecretIfPrompted(flow);
    }
    if (method.pty && (method.matchers.length || flow.pendingSecret !== null)) {
      flow.matchFallback = setTimeout(() => {
        flow.matchFallback = null;
        if (flow.done || flow.hits.some(Boolean) || (method.secretInput && flow.pendingSecret === null)) return;
        // An API-key prompt that never came: the key is not typed blind.
        flow.pendingSecret = null;
        flow.steps = [TERMINAL_STEP];
        this.core.emit(flow, { type: "steps", steps: flow.steps });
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
    const method = spec.methods.find((m) => m.id === methodId);
    // An API key the user just entered is meant to be saved: never skipped.
    if (!method || method.secretInput) return null;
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
    return this.core.has(flowId);
  }

  /** False when the flow is unknown (never existed, or discarded). */
  cancel(flowId: string): boolean {
    return this.core.cancel(flowId);
  }

  /**
   * Subscribe: the listener first receives the replay — current steps, the
   * PTY output so far, and `done` if finished — then live events. Returns
   * null for an unknown flow.
   */
  subscribe(flowId: string, listener: FlowListener): (() => void) | null {
    return this.core.subscribe(flowId, listener);
  }

  /**
   * Structured input for an active step: `ask_text` types the value into the
   * CLI (plus Enter); `loopback_paste` validates the pasted callback URL
   * against this flow's authorize URL and delivers it with one GET. The value
   * is never logged; the audit records only that input happened.
   */
  async input(flowId: string, stepId: unknown, raw: unknown): Promise<FlowInputResult> {
    const flow = this.core.get(flowId);
    if (!flow) return { ok: false, status: 404, code: "not_found", error: "Sign-in not found" };
    if (flow.done || flow.finishing) return { ok: false, status: 409, code: "flow_ended", error: "This sign-in has already ended." };
    const step = flow.steps.find((s) => s.id === stepId);
    if (!step || (step.kind !== "ask_text" && step.kind !== "loopback_paste")) {
      return { ok: false, status: 409, code: "no_input_step", error: "This sign-in has no step that takes input; type into the terminal instead." };
    }
    if (step.kind === "ask_text") {
      const value = cleanTextInput(raw);
      if (!value) return { ok: false, status: 400, code: "invalid_input", error: "Paste the code as a single line." };
      flow.redactor.add(value);
      try { flow.pty.write(`${value}\r`); } catch { /* exited; complete() reports it */ }
      this.auditInput(flow, step.kind);
      return { ok: true };
    }
    if (!flow.loopback) return { ok: false, status: 409, code: "no_input_step", error: "This sign-in has no callback to deliver." };
    if (flow.callback !== "none") {
      return { ok: false, status: 409, code: "callback_already_sent", error: "The address was already delivered to the sign-in on the machine." };
    }
    if (typeof raw !== "string") return { ok: false, status: 400, code: "invalid_callback", error: "Paste the address from the browser's address bar." };
    const checked = validateLoopbackCallback(raw, flow.loopback);
    if (!checked.ok) return { ok: false, status: 400, code: "invalid_callback", error: checked.error };
    flow.callback = "delivering";
    this.auditInput(flow, step.kind);
    try {
      const res = await (this.deps.deliverCallback ?? deliverLoopbackCallback)(checked.target);
      // Accepted (2xx/3xx): done — no second delivery. Refused (fx answers a
      // bad or stale code with 400 and keeps waiting): another paste may follow.
      flow.callback = res.status >= 200 && res.status < 400 ? "delivered" : "none";
      if (flow.callback === "delivered") this.confirmAfterCallback(flow, CALLBACK_CONFIRM_ATTEMPTS);
      return { ok: true, httpStatus: res.status };
    } catch {
      // Nothing answered (the CLI's local server is gone, or not yet up): may be retried.
      flow.callback = "none";
      return { ok: false, status: 502, code: "callback_unreachable", error: "The sign-in on the machine didn't answer. It may have ended — start the sign-in again." };
    }
  }

  write(flowId: string, data: string): void {
    const flow = this.core.get(flowId);
    if (!flow || flow.done) return;
    // An API-key method that fell back to the terminal: the user typed the
    // key there. The clean exit and the status still have to confirm it.
    if (this.core.write(flowId, data) && flow.method.secretInput && flow.pendingSecret === null && data.length > 0) {
      flow.secretWritten = true;
    }
  }

  resize(flowId: string, cols: number, rows: number): void {
    this.core.resize(flowId, cols, rows);
  }

  /** Kill every live flow (worker shutdown). */
  shutdown(): void {
    this.core.shutdown();
  }

  private async complete(flow: Flow, command: CliCommand, spec: AgentAuthSpec): Promise<AuthDone> {
    // Held output that may still be part of a secret is masked, not released.
    this.core.append(flow, flow.redactor.flush());
    flow.pendingSecret = null;
    // node-pty reports a SIGTERM kill as { exitCode: 0, signal: 15 }: not clean.
    const cleanExit = flow.exit?.exitCode === 0 && !flow.exit.signal;
    let status: AuthStatus;
    try {
      status = spec.status.parse(await this.status()(command.file, [...command.args, ...spec.status.argv], this.env()));
    } catch (err) {
      status = { state: "unknown", detail: err instanceof Error ? err.message : String(err) };
    }
    let result: AuthFlowResult;
    let message: string | undefined;
    // An API key counts only when THIS run took it: the key reached the CLI
    // and the CLI exited cleanly. An older login on the machine also reads as
    // ok, and must not pass a key that was never saved as saved.
    const keyNotSaved = flow.method.secretInput !== undefined && !(flow.secretWritten && cleanExit);
    if (status.state === "ok" && !keyNotSaved) {
      // Even a cancelled flow may have completed the login first; the status
      // is the only truth.
      result = "succeeded";
    } else if (flow.endReason) {
      result = flow.endReason;
      message = flow.endReason === "timeout" ? "Sign-in timed out after 15 minutes." : "Sign-in was cancelled.";
    } else if (keyNotSaved) {
      result = "failed";
      message = flow.secretWritten
        ? "The key wasn't saved — see the agent's output below."
        : "The key wasn't saved: the agent never asked for it. See its output below.";
    } else {
      result = "failed";
      message = status.detail ? `Still not signed in: ${status.detail}` : "Still not signed in.";
    }
    this.deps.audit?.({ flowId: flow.id, agentType: flow.agentType, methodId: flow.method.id, event: result });
    return { type: "done", result, status, ...(message ? { message } : {}) };
  }

  /**
   * Re-read the whole output (a link and its code arrive in separate chunks,
   * an escape sequence can straddle two). A matcher's first hit is kept; the
   * steps are every hit so far, in matcher order, re-sent when one is added.
   */
  private runMatchers(flow: Flow): void {
    const matchers = flow.method.matchers;
    if (!matchers.length || flow.hits.every(Boolean)) return;
    const text = normalizePtyText(flow.output);
    const ctx = { now: this.now() };
    let added = false;
    matchers.forEach((matcher, i) => {
      if (flow.hits[i]) return;
      try {
        const hit = matcher(text, ctx);
        if (hit) { flow.hits[i] = hit; added = true; }
      } catch { /* a broken matcher only costs the structured view */ }
    });
    if (!added) return;
    if (flow.matchFallback) { clearTimeout(flow.matchFallback); flow.matchFallback = null; }
    const hits = flow.hits.filter((h): h is StepMatch => h !== null);
    flow.steps = hits.map((h) => h.step);
    flow.loopback = hits.find((h) => h.loopback)?.loopback ?? null;
    this.core.emit(flow, { type: "steps", steps: flow.steps });
  }

  /** PTY API-key methods: type the key once the CLI's (hidden-input) prompt is up. */
  private writeSecretIfPrompted(flow: Flow): void {
    if (flow.pendingSecret === null || !flow.method.pty || flow.done) return;
    const prompt = flow.method.secretInput?.prompt;
    if (prompt && !prompt.test(normalizePtyText(flow.output))) return;
    const secret = flow.pendingSecret;
    flow.pendingSecret = null;
    if (flow.matchFallback) { clearTimeout(flow.matchFallback); flow.matchFallback = null; }
    try {
      flow.pty.write(`${secret}\r`);
      flow.secretWritten = true;
    } catch { /* exited; complete() reports it */ }
  }

  /**
   * After an accepted callback, re-read the status a few times; once it is
   * ok, end the CLI, which may still be waiting for a follow-up request that
   * will never come (Codex: its `/success` page). complete() then reports
   * success from the status, as for any exit.
   */
  private confirmAfterCallback(flow: Flow, attemptsLeft: number): void {
    if (flow.done || flow.finishing || attemptsLeft <= 0) return;
    flow.confirmTimer = setTimeout(async () => {
      flow.confirmTimer = null;
      if (flow.done || flow.finishing) return;
      const command = this.deps.resolveCommand(flow.agentType);
      const spec = this.deps.getSpec(flow.agentType);
      let ok = false;
      if (command) {
        try {
          ok = spec.status.parse(await this.status()(command.file, [...command.args, ...spec.status.argv], this.env())).state === "ok";
        } catch { /* try again */ }
      }
      if (flow.done || flow.finishing) return;
      if (ok) this.core.kill(flow);
      else this.confirmAfterCallback(flow, attemptsLeft - 1);
    }, this.deps.callbackConfirmIntervalMs ?? CALLBACK_CONFIRM_INTERVAL_MS);
    flow.confirmTimer.unref?.();
  }

  private auditInput(flow: Flow, step: AuthStep["kind"]): void {
    this.deps.audit?.({ flowId: flow.id, agentType: flow.agentType, methodId: flow.method.id, event: "input", step });
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private env(extra?: Record<string, string>): Record<string, string> {
    return ptyEnv(extra);
  }

  private spawn(): PtySpawner {
    if (this.deps.spawnPty) return this.deps.spawnPty;
    throw new Error("AgentAuthFlowManager: no PTY spawner");
  }

  private status(): StatusRunner {
    return this.deps.runStatus ?? runStatusCommand;
  }
}

/** The worker's environment for a CLI in a PTY. */
export function ptyEnv(extra?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") env[k] = v;
  return { ...env, TERM: "xterm-256color", ...extra };
}

/**
 * The one request a pasted loopback callback causes: GET, no redirects
 * followed (node:http never follows them), body discarded. `url` was rebuilt
 * on the origin the CLI's own authorize URL declared.
 */
export function deliverLoopbackCallback(url: string): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: CALLBACK_TIMEOUT_MS }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0 });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

/** `pty: false` methods: the CLI over plain pipes, stdout and stderr merged into the output. */
export const pipeSpawner: PtySpawner = (file, args, opts) => {
  const child = spawn(file, args, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"], ...treeSpawnOptions() });
  const dataListeners: Array<(d: string) => void> = [];
  const exitListeners: Array<(e: { exitCode: number }) => void> = [];
  let exited = false;
  const onData = (chunk: Buffer) => { for (const l of dataListeners) l(chunk.toString("utf8")); };
  const onExit = (code: number | null) => {
    if (exited) return;
    exited = true;
    for (const l of exitListeners) l({ exitCode: code ?? 1 });
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  child.stdin?.on("error", () => { /* the CLI exited before reading */ });
  child.on("error", () => onExit(null));
  child.on("close", (code) => onExit(code));
  return {
    pid: child.pid ?? -1,
    onData: (l) => { dataListeners.push(l); },
    onExit: (l) => { exitListeners.push(l); },
    write: (data) => { child.stdin?.write(data); },
    endInput: () => { child.stdin?.end(); },
    resize: () => {},
    kill: (signal) => { child.kill((signal as NodeJS.Signals | undefined) ?? "SIGTERM"); },
  };
};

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
