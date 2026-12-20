/**
 * The drain gate of a worker about to restart into an upgrade
 * (.dev/worker-auto-upgrade-design.md §5.3). While it is closed, requests
 * that could start work — a new agent spawn or message, an executor, a
 * terminal, an agent install or sign-in — get a retryable 503 instead, so
 * nothing new begins between the last idle check and the restart. Reads stay
 * open: they start nothing.
 *
 * Deliberately coarse (every mutating request and every WebSocket open, not
 * a list of spawning routes): the gate is closed for a few seconds at most,
 * and a list would silently go stale as routes are added. A socket opened
 * before the drain never passes the hook again, so the agent stream's
 * `user_message` handler checks the gate itself.
 */
import type { FastifyInstance } from "fastify";

export const WORKER_DRAINING_CODE = "worker_draining";
/** Seconds a client should wait before retrying; the restart takes about this long. */
const RETRY_AFTER_SECONDS = 15;

export class WorkerDrainGate {
  private draining = false;

  get isDraining(): boolean {
    return this.draining;
  }

  begin(): void {
    this.draining = true;
  }

  end(): void {
    this.draining = false;
  }
}

declare module "fastify" {
  interface FastifyInstance {
    /** Set on a reverse-connect worker only. */
    workerDrain?: WorkerDrainGate;
  }
}

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Whether a request is turned away while the worker drains. */
export function blockedWhileDraining(method: string, upgradeHeader: string | undefined): boolean {
  if (upgradeHeader?.toLowerCase() === "websocket") return true;
  return !READ_METHODS.has(method.toUpperCase());
}

/** The retryable refusal, as both the HTTP body and a WebSocket frame. */
export function drainingRefusal(): { error: string; code: string; retryable: true } {
  return {
    error: "This machine is restarting to finish an update. Try again in a few seconds.",
    code: WORKER_DRAINING_CODE,
    retryable: true,
  };
}

export function registerWorkerDrainGate(server: FastifyInstance, gate: WorkerDrainGate = new WorkerDrainGate()): WorkerDrainGate {
  server.decorate("workerDrain", gate);
  server.addHook("onRequest", (req, reply, done) => {
    if (!gate.isDraining || !blockedWhileDraining(req.method, req.headers.upgrade)) return done();
    reply
      .code(503)
      .header("retry-after", String(RETRY_AFTER_SECONDS))
      .send(drainingRefusal());
  });
  return gate;
}
