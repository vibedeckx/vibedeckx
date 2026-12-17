import type { AgentSessionStatus } from "../conversation-patch.js";
import type { GlobalEvent } from "../event-bus.js";
import type { RemoteSessionInfo } from "../server-types.js";
import type { WorkflowRun } from "../storage/types.js";
import type { ReviewerCandidate } from "../workflow-engine.js";
import { projectIdFromRemoteSessionId } from "../remote-ids.js";

/**
 * If `parsed` is a JsonPatch message from a remote agent session that
 * contains a `/status` op with a valid status string, return the
 * `session:status` event payload to emit on the local EventBus.
 *
 * Returns `null` when the message does not carry a status update.
 *
 * Note: the workspace dot is now driven by `branch:activity` events, not
 * `session:status` — so the previous "first-emit suppression" hack to
 * absorb the remote `subscribe()` handshake's trailing status patch is no
 * longer needed. session:status events still flow for any legacy consumers
 * (e.g. ChatSessionManager); the branch:activity stream is independent.
 */
export function statusEventFromRemotePatch(
  parsed: Record<string, unknown>,
  sessionId: string,
  remoteInfo: RemoteSessionInfo,
): Extract<GlobalEvent, { type: "session:status" }> | null {
  if (!("JsonPatch" in parsed)) return null;
  const ops = parsed.JsonPatch;
  if (!Array.isArray(ops)) return null;
  const statusOp = (ops as Array<{
    op: string;
    path: string;
    value?: { type?: string; content?: unknown };
  }>).find((o) => o.path === "/status");
  if (!statusOp) return null;
  const content = statusOp.value?.content;
  if (content !== "running" && content !== "stopped" && content !== "error") {
    return null;
  }
  return {
    type: "session:status",
    projectId: projectIdFromRemoteSessionId(sessionId, remoteInfo),
    branch: remoteInfo.branch ?? null,
    sessionId,
    status: content as AgentSessionStatus,
  };
}

/**
 * Build the front-server `session:taskCompleted` event from a worker's
 * `{ taskCompleted: {...} }` stream frame. Forwards the turn boundary (needed
 * by the front's event-card Review button) and the workflow-suppression mark
 * (the worker's WorkflowEngine claimed this completion — the front commander
 * must not double-handle it).
 */
export function taskCompletedEventFromRemoteFrame(
  parsed: Record<string, unknown>,
  sessionId: string,
  remoteInfo: RemoteSessionInfo,
): Extract<GlobalEvent, { type: "session:taskCompleted" }> | null {
  if (!("taskCompleted" in parsed)) return null;
  const tc = parsed.taskCompleted as Record<string, unknown> | undefined;
  return {
    type: "session:taskCompleted",
    projectId: projectIdFromRemoteSessionId(sessionId, remoteInfo),
    branch: remoteInfo.branch ?? null,
    sessionId,
    duration_ms: tc?.duration_ms as number | undefined,
    cost_usd: tc?.cost_usd as number | undefined,
    input_tokens: tc?.input_tokens as number | undefined,
    output_tokens: tc?.output_tokens as number | undefined,
    summaryText: tc?.summaryText as string | undefined,
    turnEndEntryIndex: tc?.turnEndEntryIndex as number | undefined,
    workflowSuppressed: tc?.workflowSuppressed === true ? true : undefined,
  };
}

/**
 * Rewrite a worker-local workflow run into the front server's id space: the
 * run id and both participant session ids gain the standard
 * `remote-{serverId}-{projectId}-` prefix (same shape as remote session ids,
 * so the frontend's session-matching predicates keep working), and
 * project_id becomes the front's project id. Branch names are shared
 * vocabulary across machines and pass through untouched.
 */
export function mapRemoteRun<
  T extends {
    id: string; project_id: string; source_session_id: string; reviewer_session_id: string | null; params?: string | null;
    current_step?: { session_id: string } | null;
  },
>(run: T, remoteServerId: string, projectId: string): T {
  const prefix = `remote-${remoteServerId}-${projectId}-`;
  return {
    ...run,
    ...(run.current_step ? { current_step: { ...run.current_step, session_id: `${prefix}${run.current_step.session_id}` } } : {}),
    id: `${prefix}${run.id}`,
    project_id: projectId,
    source_session_id: `${prefix}${run.source_session_id}`,
    reviewer_session_id: run.reviewer_session_id ? `${prefix}${run.reviewer_session_id}` : null,
    ...(run.params ? { params: mapRepeatParamsSessionIds(run.params, prefix) } : {}),
  };
}

/**
 * A repeat loop's params name two more worker sessions — the anchor and the
 * previous iteration (the one a gate's reason is about; the panel links to
 * it). Unparseable params pass through untouched.
 */
function mapRepeatParamsSessionIds(params: string, prefix: string): string {
  try {
    const parsed = JSON.parse(params) as { anchorSessionId?: unknown; prevSessionId?: unknown };
    return JSON.stringify({
      ...parsed,
      ...(typeof parsed.anchorSessionId === "string" ? { anchorSessionId: prefix + parsed.anchorSessionId } : {}),
      ...(typeof parsed.prevSessionId === "string" ? { prevSessionId: prefix + parsed.prevSessionId } : {}),
    });
  } catch {
    return params;
  }
}

export function mapRemoteReviewerCandidate(
  candidate: ReviewerCandidate | null,
  remoteServerId: string,
  projectId: string,
): ReviewerCandidate | null {
  if (!candidate?.sessionId) return candidate;
  return {
    ...candidate,
    sessionId: `remote-${remoteServerId}-${projectId}-${candidate.sessionId}`,
  };
}

/**
 * Build the front-server `workflow:run-updated` event from a worker's
 * `{ workflowRunUpdated: run }` stream frame (mirrored by the worker's
 * WorkflowEngine onto participant streams — spec §Phase 1.5 事件回传).
 */
export function runUpdatedEventFromRemoteFrame(
  parsed: Record<string, unknown>,
  sessionId: string,
  remoteInfo: RemoteSessionInfo,
): Extract<GlobalEvent, { type: "workflow:run-updated" }> | null {
  if (!("workflowRunUpdated" in parsed)) return null;
  const bare = parsed.workflowRunUpdated as WorkflowRun;
  const projectId = projectIdFromRemoteSessionId(sessionId, remoteInfo);
  const run = mapRemoteRun(bare, remoteInfo.remoteServerId, projectId);
  return { type: "workflow:run-updated", projectId, branch: run.branch, run };
}

/**
 * The same mapped run, re-serialized as the agent-stream frame. Local sessions
 * get `{ workflowRunUpdated }` on their stream via broadcastRawToSession; this
 * is the remote-side mirror of that contract — the frame must carry MAPPED
 * (remote- prefixed) ids or the frontend reviewer matcher silently fails.
 */
export function runUpdatedFrameForSubscribers(
  evt: Extract<GlobalEvent, { type: "workflow:run-updated" }>,
): string {
  return JSON.stringify({ workflowRunUpdated: evt.run });
}
