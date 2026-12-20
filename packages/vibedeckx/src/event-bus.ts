import { EventEmitter } from "events";

// Event payload types
export type GlobalEvent =
  | { type: "session:status"; projectId: string; branch: string | null; sessionId: string; status: "running" | "stopped" | "error"; agentType?: string }
  | { type: "session:process"; projectId: string; branch: string | null; sessionId: string; alive: boolean }
  | { type: "session:title"; projectId: string; branch: string | null; sessionId: string; title: string | null }
  | { type: "session:finished"; projectId: string; branch: string | null; sessionId: string; duration_ms?: number; cost_usd?: number; agentType?: string }
  | { type: "session:taskCompleted"; projectId: string; branch: string | null; sessionId: string; duration_ms?: number; cost_usd?: number; input_tokens?: number; output_tokens?: number; summaryText?: string; turnEndEntryIndex?: number; workflowSuppressed?: boolean }
  | { type: "branch:activity"; projectId: string; branch: string | null; activity: "idle" | "working" | "completed" | "stopped" | "main-running" | "main-waiting" | "main-completed"; since: number; sessionId?: string }
  | { type: "task:created"; projectId: string; task: Record<string, unknown> }
  | { type: "task:updated"; projectId: string; task: Record<string, unknown> }
  | { type: "task:deleted"; projectId: string; taskId: string }
  | { type: "executor:started"; projectId: string; executorId: string; processId: string; target?: string }
  | { type: "executor:stopped"; projectId: string; executorId: string; processId: string; exitCode: number; target?: string; tailOutput?: string; finalResult?: string }
  // A remote start whose request was lost is being re-delivered by the hub, or
  // that delivery ended (refused, given up; a delivered one is executor:started).
  // Drives the "retrying" state the Executor tab and Main Chat show.
  | { type: "executor:delivery"; projectId: string; delivery: import("./remote-executor-starts.js").ExecutorDelivery }
  // Commander created an executor (its createExecutor tool, after the user
  // confirmed the card). The Executor panel owns its list and applies its own
  // edits locally, so only a change made elsewhere needs announcing: the panel
  // refetches on it. `branch` is the workspace the executor belongs to.
  | { type: "executor:changed"; projectId: string; branch: string | null; executorId: string; change: "created" }
  | { type: "merge-target:updated"; projectId: string; branch: string }
  // The Files tab wrote to a workspace's working tree. No commit is involved,
  // so nothing else announces it — surfaces that show working-tree state (the
  // sidebar's dirty marker) would otherwise wait out their backstop poll, and
  // the window-focus trigger never fires because the user never left the tab.
  // Emitted hub-side for both local writes and ones proxied to a worker, so
  // the worker needs no change. `branch` is the workspace written to; null is
  // the root workspace.
  | { type: "files:changed"; projectId: string; branch: string | null; change: "deleted" | "uploaded" }
  // A shell was opened for a workspace — by the Terminal tab or by Main Chat's
  // openTerminal tool. Terminal tabs list their shells only on workspace
  // change, so one opened from elsewhere shows up through this.
  | { type: "terminal:opened"; projectId: string; branch: string | null; terminal: import("./utils/workspace-terminals.js").OpenedTerminal }
  // A schedule was created, edited or removed. Consumers of the project's
  // schedule list refetch on it, so a schedule created from a surface that
  // doesn't own that list (the agent window's propose_schedule card) still
  // shows up everywhere without a reload — and so do other tabs and devices.
  | { type: "schedule:changed"; projectId: string; scheduleId: string; change: "created" | "updated" | "deleted" }
  | { type: "schedule:run-started"; projectId: string; scheduleId: string; runId: string }
  | { type: "schedule:run-finished"; projectId: string; scheduleId: string; runId: string; status: string; exitCode: number | null }
  | { type: "workflow:run-updated"; projectId: string; branch: string | null; run: import("./storage/types.js").WorkflowRun }
  // A durable attention milestone just landed in the inbox. Low-latency signal
  // only — the browser's source of truth is GET /api/notifications, so a missed
  // SSE frame costs freshness, not the notification. `projectId` stays at the
  // top level so the existing per-tenant SSE project filter applies unchanged
  // (a second authorization layer over the row's own user_id).
  | { type: "notification:created"; projectId: string; notification: import("./storage/types.js").Notification }
  // A reverse-connect worker came online / went offline. Fanned out once per
  // project linked to that server so the per-tenant SSE project filter applies
  // unchanged; consumers refetch /api/remote-servers on it instead of polling.
  | { type: "remote-server:status"; projectId: string; remoteServerId: string; status: "online" | "offline" }
  // The owner's project list changed (another tab/machine created, edited or
  // deleted a project); consumers refetch /api/projects. `ownerId` routes the
  // event without a DB lookup — a deleted project's owner can no longer be
  // resolved — and is stripped before the event goes over the wire.
  | { type: "project:changed"; projectId: string; change: "created" | "updated" | "deleted"; ownerId?: string };

export class EventBus {
  private emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(100);
  }

  emit(event: GlobalEvent): void {
    if (event.type === "executor:started" || event.type === "executor:stopped") {
      console.log(`[EventBus] ${event.type} executor=${event.executorId} process=${event.processId} target=${event.target ?? "local"} project=${event.projectId}${event.type === "executor:stopped" ? ` exitCode=${event.exitCode}` : ""}`);
    }
    if (event.type === "executor:delivery") {
      const d = event.delivery;
      console.log(`[EventBus] executor:delivery ${d.state} executor=${d.executorId} process=${d.processId} target=${d.remoteServerId} attempts=${d.attempts}${d.error ? ` error=${d.error}` : ""}`);
    }
    this.emitter.emit("event", event);
  }

  subscribe(listener: (event: GlobalEvent) => void): () => void {
    this.emitter.on("event", listener);
    return () => {
      this.emitter.off("event", listener);
    };
  }
}
