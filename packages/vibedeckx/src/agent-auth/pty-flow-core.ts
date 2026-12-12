/**
 * The part every worker-side PTY flow shares (agent login, agent install —
 * .dev/agent-install-design.md §5): one process per flow, its output buffered
 * for a late subscriber and streamed live, cancel with SIGKILL escalation and
 * a forced close, a timeout, and a short retention after the flow is done.
 *
 * What a flow *means* — when it succeeded, what its events carry besides
 * output — belongs to the manager that owns the core (flow-manager.ts,
 * install-manager.ts). The core asks it through hooks.
 */
import { randomUUID } from "node:crypto";
import { killProcessTree } from "../utils/process-tree.js";

/** How long a finished flow stays readable for a late subscriber. */
export const FLOW_RETAIN_AFTER_DONE_MS = 60 * 1000;
/** After SIGTERM, how long before SIGKILL; and again before the flow is closed without an exit. */
export const KILL_GRACE_MS = 5 * 1000;
/** Replay buffer cap. Keeps the tail. */
export const MAX_OUTPUT_CHARS = 256 * 1024;

/** The slice of node-pty a flow uses — injectable for tests. */
export interface PtyLike {
  pid: number;
  onData(listener: (data: string) => void): unknown;
  onExit(listener: (e: { exitCode: number; signal?: number }) => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  /** Close stdin (pipe mode only — a PTY has no end-of-input). */
  endInput?(): void;
}

export type PtySpawner = (file: string, args: string[], opts: { cwd: string; env: Record<string, string>; cols: number; rows: number }) => PtyLike;

export type OutputEvent = { type: "output"; data: string };
export type DoneEventBase = { type: "done" };

/** The core's own fields; a manager's flow is this plus its own (`X`). */
export interface CoreFlowFields<D> {
  readonly id: string;
  readonly pty: PtyLike;
  output: string;
  done: D | null;
  /** Set by cancel/timeout before the kill, so the exit reports why. */
  endReason: "cancelled" | "timeout" | null;
  /** How the process exited; null when it never reported (forced close). */
  exit: { exitCode: number; signal?: number } | null;
  /** True from the first finish() call — exit and a forced finish may race. */
  finishing: boolean;
}

export type CoreFlow<X, D> = CoreFlowFields<D> & X;

export interface PtyFlowHooks<X, E, D> {
  /** Events a subscriber gets before the output replay (login: the current steps). */
  replayPrefix?(flow: CoreFlow<X, D>): E[];
  /** A raw PTY chunk → what is buffered and sent (login: secrets masked). */
  transformOutput?(flow: CoreFlow<X, D>, data: string): string;
  /** After a piece of output was appended (login: matchers, prompted secrets). */
  afterOutput?(flow: CoreFlow<X, D>): void;
  /** Clear the manager's own timers; on finish and on shutdown. */
  clearTimers?(flow: CoreFlow<X, D>): void;
  /**
   * The process is gone (or was force-closed): decide the result. Runs once.
   * May still append output (a held tail) through the core.
   */
  complete(flow: CoreFlow<X, D>): Promise<D>;
}

interface Internal {
  listeners: Set<(event: unknown) => void>;
  timeout: ReturnType<typeof setTimeout> | null;
  discard: ReturnType<typeof setTimeout> | null;
  /** SIGKILL escalation / forced finish after a kill that did not end the process. */
  killTimers: Array<ReturnType<typeof setTimeout>>;
}

export interface PtyFlowCoreOptions {
  /** For the forced-close warning. */
  label: string;
  retainMs?: number;
}

export class PtyFlowCore<X extends object, E extends { type: string }, D extends E & DoneEventBase> {
  private flows = new Map<string, CoreFlow<X, D>>();
  private internals = new WeakMap<object, Internal>();
  private hooksOf = new WeakMap<object, PtyFlowHooks<X, E, D>>();

  constructor(private readonly opts: PtyFlowCoreOptions) {}

  /**
   * Adopt a spawned process as a flow. `ext` are the manager's own fields;
   * `timeoutMs` ends the flow with `endReason: "timeout"`.
   */
  add(pty: PtyLike, ext: X, hooks: PtyFlowHooks<X, E, D>, timeoutMs: number): CoreFlow<X, D> {
    const core: CoreFlowFields<D> = { id: randomUUID(), pty, output: "", done: null, endReason: null, exit: null, finishing: false };
    const flow = Object.assign(ext, core) as CoreFlow<X, D>;
    const internal: Internal = { listeners: new Set(), timeout: null, discard: null, killTimers: [] };
    this.internals.set(flow, internal);
    this.hooksOf.set(flow, hooks);
    this.flows.set(flow.id, flow);

    pty.onData((data) => {
      if (flow.done) return;
      this.append(flow, hooks.transformOutput ? hooks.transformOutput(flow, data) : data);
    });
    pty.onExit((e) => {
      flow.exit = { exitCode: e?.exitCode, ...(e?.signal ? { signal: e.signal } : {}) };
      void this.finish(flow);
    });
    internal.timeout = setTimeout(() => {
      flow.endReason ??= "timeout";
      this.kill(flow);
    }, timeoutMs);
    internal.timeout.unref?.();
    return flow;
  }

  get(flowId: string): CoreFlow<X, D> | undefined {
    return this.flows.get(flowId);
  }

  has(flowId: string): boolean {
    return this.flows.has(flowId);
  }

  /** Flows that have not finished yet. */
  live(): Array<CoreFlow<X, D>> {
    return [...this.flows.values()].filter((f) => !f.done);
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
   * Subscribe: the listener first receives the replay — the manager's prefix
   * events, the output so far, and `done` if finished — then live events.
   * Returns null for an unknown flow.
   */
  subscribe(flowId: string, listener: (event: E) => void): (() => void) | null {
    const flow = this.flows.get(flowId);
    if (!flow) return null;
    for (const event of this.hooksOf.get(flow)?.replayPrefix?.(flow) ?? []) listener(event);
    if (flow.output) listener({ type: "output", data: flow.output } as unknown as E);
    if (flow.done) {
      listener(flow.done);
      return () => {};
    }
    const listeners = this.internals.get(flow)!.listeners;
    const l = listener as (event: unknown) => void;
    listeners.add(l);
    return () => { listeners.delete(l); };
  }

  /** Raw keystrokes into the PTY. False when the flow is unknown, done, or the write failed. */
  write(flowId: string, data: string): boolean {
    const flow = this.flows.get(flowId);
    if (!flow || flow.done) return false;
    try {
      flow.pty.write(data);
      return true;
    } catch {
      return false; // exited
    }
  }

  resize(flowId: string, cols: number, rows: number): void {
    const flow = this.flows.get(flowId);
    if (!flow || flow.done) return;
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 10 || rows < 2 || cols > 500 || rows > 200) return;
    try { flow.pty.resize(cols, rows); } catch { /* exited */ }
  }

  /** Buffer (for replay) and stream an already-transformed piece of output. */
  append(flow: CoreFlow<X, D>, data: string): void {
    if (!data) return;
    flow.output = (flow.output + data).slice(-MAX_OUTPUT_CHARS);
    this.emit(flow, { type: "output", data } as unknown as E);
    this.hooksOf.get(flow)?.afterOutput?.(flow);
  }

  emit(flow: CoreFlow<X, D>, event: E): void {
    for (const listener of this.internals.get(flow)?.listeners ?? []) {
      try { listener(event); } catch { /* a broken subscriber must not stop the flow */ }
    }
  }

  kill(flow: CoreFlow<X, D>): void {
    // The process may have spawned helpers (a local callback server, an
    // installer's curl); take the tree.
    if (!killProcessTree(flow.pty.pid, "SIGTERM")) {
      try { flow.pty.kill(); } catch { /* already gone */ }
    }
    const internal = this.internals.get(flow)!;
    if (internal.killTimers.length) return;
    // A process that ignores SIGTERM must not hold its slot forever:
    // escalate, then close the flow even if no exit is ever reported.
    const escalate = setTimeout(() => {
      if (flow.done || flow.finishing) return;
      if (!killProcessTree(flow.pty.pid, "SIGKILL")) {
        try { flow.pty.kill("SIGKILL"); } catch { /* already gone */ }
      }
    }, KILL_GRACE_MS);
    const force = setTimeout(() => {
      if (flow.done || flow.finishing) return;
      console.warn(`[${this.opts.label}] flow ${flow.id}: no exit after kill; closing it`);
      void this.finish(flow);
    }, KILL_GRACE_MS * 2);
    escalate.unref?.();
    force.unref?.();
    internal.killTimers.push(escalate, force);
  }

  /** Kill every live flow (worker shutdown). */
  shutdown(): void {
    for (const flow of this.flows.values()) {
      if (!flow.done) { flow.endReason ??= "cancelled"; this.kill(flow); }
      const internal = this.internals.get(flow)!;
      if (internal.timeout) clearTimeout(internal.timeout);
      if (internal.discard) clearTimeout(internal.discard);
      for (const t of internal.killTimers) clearTimeout(t);
      this.hooksOf.get(flow)?.clearTimers?.(flow);
    }
  }

  private async finish(flow: CoreFlow<X, D>): Promise<void> {
    if (flow.done || flow.finishing) return;
    flow.finishing = true;
    const internal = this.internals.get(flow)!;
    const hooks = this.hooksOf.get(flow)!;
    if (internal.timeout) { clearTimeout(internal.timeout); internal.timeout = null; }
    for (const t of internal.killTimers) clearTimeout(t);
    internal.killTimers = [];
    hooks.clearTimers?.(flow);
    flow.done = await hooks.complete(flow);
    this.emit(flow, flow.done);
    internal.listeners.clear();
    internal.discard = setTimeout(() => this.flows.delete(flow.id), this.opts.retainMs ?? FLOW_RETAIN_AFTER_DONE_MS);
    internal.discard.unref?.();
  }
}
