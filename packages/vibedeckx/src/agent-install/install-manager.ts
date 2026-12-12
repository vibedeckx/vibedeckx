/**
 * Worker-side agent CLI install flows (design: .dev/agent-install-design.md §5).
 *
 * Runs one of an agent's declared install methods on this machine, as the
 * worker's own user — the identity the agent processes run under. The
 * request names only a method id; what runs is the spec's fixed `run`.
 *
 * Over plain pipes, not a PTY, and without a controlling terminal: with a
 * terminal the installers turn interactive (Codex's ends with "Start Codex
 * now? [y/N]" read from the TTY and waits until the timeout). Without one all
 * three run to the end unattended (measured, design §1.1).
 *
 * Success is decided by reading the install status after the installer
 * exited (the CLI is found AND reports a version), never by its exit code:
 * `curl … | bash` exits 0 when curl fails. Once installed, the login status
 * is read too, so the UI knows whether a sign-in comes next.
 */
import { homedir } from "node:os";
import type { AgentType } from "../agent-types.js";
import type { AgentInstallSpec, AgentInstallStatus, InstallFlowEvent, InstallFlowResult, InstallMethod } from "../protocol/agent-install.js";
import { ptyEnv } from "../agent-auth/flow-manager.js";
import { PtyFlowCore, type CoreFlow, type PtySpawner } from "../agent-auth/pty-flow-core.js";

export const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
export const MAX_INSTALLS_PER_MACHINE = 3;

export interface InstallManagerDeps {
  getSpec(agentType: AgentType): AgentInstallSpec;
  platform: NodeJS.Platform;
  /** Is a command on this machine (fresh lookup)? */
  hasCommand(name: string): boolean;
  /** Starts the installer over pipes, in its own process group (no controlling terminal). */
  spawn: PtySpawner;
  /** The machine's install status, with the login status once installed. */
  readStatus(agentType: AgentType): Promise<AgentInstallStatus>;
  /** A sign-in for this agent on the machine: an install waits for it. */
  otherFlowFor?(agentType: AgentType): { kind: string; flowId: string } | null;
  /** Audit line: identifiers only, never output. */
  audit?(entry: { flowId: string; agentType: AgentType; methodId: string; event: "started" | InstallFlowResult }): void;
  timeoutMs?: number;
  retainMs?: number;
}

type InstallDone = Extract<InstallFlowEvent, { type: "done" }>;

interface InstallFields {
  agentType: AgentType;
  method: InstallMethod;
}

type Flow = CoreFlow<InstallFields, InstallDone>;

export type StartInstallResult =
  | { ok: true; flowId: string }
  | {
      ok: false;
      status: 400 | 409 | 429;
      error: string;
      code: string;
      /** On `install_in_progress`: the running install, to re-attach to or cancel. */
      flowId?: string;
      /** On `method_unavailable`: what the machine lacks. */
      missing?: string[];
    };

export class AgentInstallManager {
  private readonly core: PtyFlowCore<InstallFields, InstallFlowEvent, InstallDone>;

  constructor(private readonly deps: InstallManagerDeps) {
    this.core = new PtyFlowCore({ label: "AgentInstall", retainMs: deps.retainMs });
  }

  /** The live install for an agent on this machine, if any. */
  runningFor(agentType: AgentType): string | null {
    return this.core.live().find((f) => f.agentType === agentType)?.id ?? null;
  }

  start(agentType: AgentType, methodId: string): StartInstallResult {
    const spec = this.deps.getSpec(agentType);
    const method = spec.methods.find((m) => m.id === methodId);
    if (!method) return { ok: false, status: 400, code: "unknown_method", error: `Unknown install method: ${methodId}` };
    if (!method.platforms.includes(this.deps.platform)) {
      return { ok: false, status: 409, code: "method_unavailable", error: `${method.label} isn't available on ${this.deps.platform}.`, missing: [] };
    }
    const missing = method.requires.filter((name) => !this.deps.hasCommand(name));
    if (missing.length) {
      return { ok: false, status: 409, code: "method_unavailable", error: `This install needs ${missing.join(", ")}, not found on this machine.`, missing };
    }
    const live = this.core.live();
    const running = live.find((f) => f.agentType === agentType);
    if (running) {
      return { ok: false, status: 409, code: "install_in_progress", error: "This agent is already being installed on this machine.", flowId: running.id };
    }
    if (this.deps.otherFlowFor?.(agentType)) {
      return { ok: false, status: 409, code: "login_in_progress", error: "A sign-in for this agent is in progress on this machine. Finish or cancel it first." };
    }
    if (live.length >= MAX_INSTALLS_PER_MACHINE) {
      return { ok: false, status: 429, code: "too_many_flows", error: "Too many installs in progress on this machine." };
    }

    const pty = this.deps.spawn(method.run.file, method.run.args, {
      cwd: homedir(),
      env: ptyEnv(method.run.env),
      cols: 100,
      rows: 24,
    });
    const flow = this.core.add(pty, { agentType, method }, {
      // Pipe output has bare newlines; the card's terminal needs CR LF.
      transformOutput: (_f, data) => data.replace(/\r?\n/g, "\r\n"),
      complete: (f) => this.complete(f),
    }, this.deps.timeoutMs ?? INSTALL_TIMEOUT_MS);
    this.deps.audit?.({ flowId: flow.id, agentType, methodId, event: "started" });
    return { ok: true, flowId: flow.id };
  }

  has(flowId: string): boolean {
    return this.core.has(flowId);
  }

  cancel(flowId: string): boolean {
    return this.core.cancel(flowId);
  }

  /** Replays the output so far (and `done` if finished), then live events. Null: unknown flow. */
  subscribe(flowId: string, listener: (event: InstallFlowEvent) => void): (() => void) | null {
    return this.core.subscribe(flowId, listener);
  }

  /** Written to the installer's stdin (a `curl | sh` script reads the pipe, so this is rarely used). */
  write(flowId: string, data: string): void {
    this.core.write(flowId, data);
  }

  resize(flowId: string, cols: number, rows: number): void {
    this.core.resize(flowId, cols, rows);
  }

  shutdown(): void {
    this.core.shutdown();
  }

  private async complete(flow: Flow): Promise<InstallDone> {
    const spec = this.deps.getSpec(flow.agentType);
    const exitCode = flow.exit ? (flow.exit.signal ? null : flow.exit.exitCode) : null;
    let status: AgentInstallStatus | null = null;
    try {
      status = await this.deps.readStatus(flow.agentType);
    } catch { /* reported as not found */ }
    let result: InstallFlowResult;
    let message: string | undefined;
    if (status?.installed && !status.outdated) {
      // The status is the only truth: even a cancelled installer may have
      // finished first.
      result = "succeeded";
    } else if (status?.installed && status.outdated && !flow.endReason) {
      // An update that ran to the end and left the old version in place.
      result = "failed";
      message = `The installer finished, but ${status.binary?.path ?? spec.binaryName} is still ${status.binary?.version ?? "an older version"}; ${status.outdated.minVersion} or newer is needed.`;
    } else if (flow.endReason) {
      result = flow.endReason;
      message = flow.endReason === "timeout"
        ? `The install timed out after ${Math.round((this.deps.timeoutMs ?? INSTALL_TIMEOUT_MS) / 60_000)} minutes.`
        : "The install was cancelled.";
    } else {
      result = "failed";
      const ended = exitCode === null ? "The installer ended" : exitCode === 0 ? "The installer finished" : `The installer exited with code ${exitCode}`;
      message = status?.binary
        ? `${ended}, but ${status.binary.path} didn't report a version.`
        : `${ended}, but ${spec.binaryName} wasn't found afterwards.`;
    }
    this.deps.audit?.({ flowId: flow.id, agentType: flow.agentType, methodId: flow.method.id, event: result });
    return {
      type: "done",
      result,
      ...(status?.binary ? { binary: status.binary } : {}),
      ...(status?.installed && status.auth ? { auth: status.auth } : {}),
      exitCode,
      ...(message ? { message } : {}),
    };
  }
}
