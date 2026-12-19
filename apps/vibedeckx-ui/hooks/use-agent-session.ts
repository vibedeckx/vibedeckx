"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { produce } from "immer";
import { toast } from "sonner";
import {
  getWebSocketUrl, getFreshToken, authFetch, createNewAgentSession, ResidentLimitError,
  hasUsableStreamToken, isStreamAuthError, STREAM_AUTH_FAILED_MESSAGE, STREAM_AUTH_REJECTS_BEFORE_ERROR,
  startAgentSession, prepareAgentSession, activateAgentSession, cancelPreparedAgentSession, lifecycleSessionReady,
  type RunningResidentSession, type LifecycleResponse, api,
} from "@/lib/api";
import {
  clearPendingSubmission, readPendingSubmission, sameSubmissionContent, writePendingSubmission,
  type PendingSubmission,
} from "@/lib/pending-submissions";

import { DEFAULT_AGENT_TYPE } from "@/lib/agent-metadata";
import type { AgentType, BackgroundTask, WorkflowRun } from "@/lib/api";
import {
  workspaceKey,
  hasPlaceholder,
  addPlaceholder,
  removePlaceholder,
} from "@/lib/placeholder-workspaces";
import { STREAM_RECONNECTED_EVENT, useGlobalEventStream } from "@/hooks/global-event-stream";
import { peekReveal } from "@/lib/session-reveal";
import type { ModeInteraction } from "@/components/ui/permission-mode-toggle";

// ============ Content Part Types (for image attachments) ============

export type TextPart = { type: "text"; text: string };
export type ImagePart = { type: "image"; mediaType: string; data: string }; // base64
export type ContentPart = TextPart | ImagePart;

// ============ Types ============

export type AgentMessage =
  // origin marks machine-authored user turns (workflow-injected prompts);
  // the UI renders them as markdown under a distinct header.
  | { type: "user"; content: string | ContentPart[]; timestamp: number; origin?: "workflow" }
  | { type: "assistant"; content: string; partial?: boolean; agentType?: AgentType; timestamp: number }
  | { type: "tool_use"; tool: string; input: unknown; toolUseId?: string; timestamp: number }
  | { type: "tool_result"; tool: string; output: string; toolUseId?: string; timestamp: number }
  | { type: "thinking"; content: string; timestamp: number }
  // `auth`: the agent CLI is not logged in on the session's machine — the UI
  // offers an in-window sign-in (AgentLoginCard).
  // `install`: the agent CLI is not installed on the session's machine.
  // `detail`: the CLI's original text when `message` is our own wording.
  | { type: "error"; message: string; timestamp: number; auth?: { agentType: AgentType; suggestedMethodId?: string }; install?: { agentType: AgentType }; detail?: string }
  | { type: "system"; content: string; timestamp: number }
  | { type: "approval_request"; requestType: "command" | "fileChange"; requestId: string; command?: string; cwd?: string; changes?: Array<{path: string; diff?: string; kind: string}>; timestamp: number }
  | { type: "turn_end"; timestamp: number; durationMs?: number; outcome?: "completed" | "failed" | "stopped" | "process_exit" | "server_restart" };

export type AgentSessionStatus = "running" | "stopped" | "error";

export interface AgentSession {
  id: string;
  projectId: string;
  branch: string | null;
  status: AgentSessionStatus;
  permissionMode?: "plan" | "edit";
  agentType?: AgentType;
  model?: string | null;
  processAlive?: boolean;
  /**
   * Present only when the row is not a plain active session — in practice
   * `activation_uncertain`: the first instruction was persisted but its
   * delivery could not be proven (crash mid-activation). The conversation
   * renders a persistent warning; nothing is ever auto-resent.
   */
  lifecycleState?: string;
  activationErrorCode?: string | null;
  /**
   * Session this one was branched from (already remote-prefixed for remote
   * targets), or absent for non-branches, pre-feature branches, and remote
   * parents the hub cannot map. Presence gates the send-back divider button.
   */
  branchedFromSessionId?: string | null;
  /** False once the parent session has been reclaimed by retention. */
  branchedFromAvailable?: boolean;
  /**
   * The turn_end entry index the branch copy ended at. Dividers at or below
   * it are inherited history; only dividers beyond it get send-back.
   */
  branchedFromEntryIndex?: number | null;
}

export interface AgentWorkspaceIdentity {
  projectId: string;
  branch: string | null;
  agentMode: string | null;
  explicitSessionId: string | null;
}

export function createAgentWorkspaceIdentity(
  projectId: string | null,
  branch: string | null,
  agentMode: string | null | undefined,
  explicitSessionId: string | null | undefined,
): AgentWorkspaceIdentity | null {
  if (!projectId) return null;
  return {
    projectId,
    branch,
    // An omitted mode (project record not loaded yet) and the legacy literal
    // "local" are the same workspace identity — keyed by one sentinel.
    agentMode: agentMode || "local",
    explicitSessionId: explicitSessionId ?? null,
  };
}

export interface EnsuredAgentSession {
  session: AgentSession;
  origin: AgentWorkspaceIdentity;
  /** Whether the workspace that requested the create is currently displayed. */
  adopted: boolean;
}

/**
 * The sender's hook into the moment its first send created a session. Runs
 * synchronously before the session is set as state, so it lands ahead of the
 * first render that shows the new id — unlike code after the sender's await.
 */
export type FirstSendCreatedCallback = (sessionId: string) => void;

/**
 * A prepared (not yet activated) first send: an identity the server holds
 * invisibly — no process, no list presence — so pastes can be uploaded
 * against it before the first instruction activates it (design §10.1).
 */
export interface PreparedConversation {
  operationId: string;
  sessionId: string;
  origin: AgentWorkspaceIdentity;
  /** Legacy remote worker: the session spawned at prepare and is already visible. */
  legacy: boolean;
}

export function sameAgentWorkspace(
  left: AgentWorkspaceIdentity,
  right: AgentWorkspaceIdentity,
): boolean {
  return left.projectId === right.projectId
    && left.branch === right.branch
    && left.agentMode === right.agentMode
    && left.explicitSessionId === right.explicitSessionId;
}

// ============ JSON Patch Types (RFC 6902) ============

type PatchOperation = "add" | "replace" | "remove";

interface PatchEntry {
  op: PatchOperation;
  path: string;
  value?: PatchValue;
}

type Patch = PatchEntry[];

type PatchValue =
  | { type: "ENTRY"; content: AgentMessage }
  | { type: "STATUS"; content: AgentSessionStatus }
  | { type: "READY"; content: true }
  | { type: "FINISHED"; content: true };

export type RemoteConnectionStatus = "connected" | "reconnecting" | "disconnected";

// WebSocket message types
type AgentWsMessage =
  | { JsonPatch: Patch }
  | { HistorySync: { historyEpoch: number; reset: boolean } }
  | { Ready: true; historyEpoch?: number }
  | { finished: true }
  | { error: string }
  | { taskCompleted: { duration_ms?: number; cost_usd?: number; input_tokens?: number; output_tokens?: number } }
  | { processAlive: { alive: boolean } }
  | { remoteStatus: RemoteConnectionStatus; attempt?: number }
  | { titleUpdated: { title: string } }
  // The last two fields are optional ON THE WIRE: a worker at v0.3.27 sends
  // only `tasks` and `turnParked`. Kept optional here so the normalization
  // below is not something a future edit can quietly skip.
  | { backgroundTasks: { tasks: BackgroundTask[]; turnParked: boolean; parkDeadlineAt?: number | null; canStopTasks?: boolean } }
  | { workflowRunUpdated: WorkflowRun }
  // Server liveness frame, every 30s. Carries no state — its only job is to
  // give the silence watchdog something to observe on an idle session.
  | { keepalive: number };

// Container for patch target
/**
 * The live entry buffer, and whose entries they are. A JSON Patch carries only
 * `/entries/<index>` — nothing that names a conversation — so without
 * `sessionId` the only way to decide whether an arriving frame belongs here is
 * to ask a proxy question ("is this the current socket?", "is the buffer
 * empty?") and hope it tracks the real one.
 */
interface PatchContainer {
  sessionId: string | null;
  entries: Record<number, AgentMessage>;
  status: AgentSessionStatus;
}

export interface WindowedAgentEntry {
  entryIndex: number;
  message: AgentMessage;
}

interface SessionHistoryWindow {
  historyEpoch: number;
  latestEntryIndex: number | null;
  lastTurnEndEntryIndex: number | null;
  entries: WindowedAgentEntry[];
  previousCursor: number | null;
  hasMore: boolean;
  status: AgentSessionStatus;
  session?: AgentSession;
}

interface SessionHistoryHead {
  historyEpoch: number;
  latestEntryIndex: number | null;
  lastTurnEndEntryIndex: number | null;
  status: AgentSessionStatus;
}

const INITIAL_HISTORY_TURNS = 5;

// ============ API Functions ============

function getApiBase(): string {
  if (typeof window === "undefined") {
    return "";
  }
  // Local dev mode: frontend on 3000, backend on 5173
  if (window.location.hostname === "localhost" && window.location.port === "3000") {
    return "http://localhost:5173";
  }
  // Production or tunnel access: use relative path
  return "";
}

async function loadExistingSession(
  projectId: string,
  branch: string | null,
  permissionMode?: "plan" | "edit",
  agentType?: AgentType
): Promise<{ session: AgentSession | null; messages: AgentMessage[]; historyWindow?: SessionHistoryWindow }> {
  const response = await authFetch(`${getApiBase()}/api/projects/${projectId}/agent-sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ branch, permissionMode, agentType, historyTurns: INITIAL_HISTORY_TURNS }),
  });

  if (!response.ok) {
    throw (await workerOfflineError(response)) ?? new Error("Failed to load session");
  }

  return response.json();
}

/**
 * The workspace's machine has no worker connected, so its sessions can't be
 * read. Carries the machine id so the hook can retry once it reconnects.
 */
export class WorkerOfflineError extends Error {
  constructor(message: string, readonly remoteServerId: string) {
    super(message);
    this.name = "WorkerOfflineError";
  }
}

async function workerOfflineError(response: Response): Promise<WorkerOfflineError | null> {
  if (response.status !== 503) return null;
  try {
    const body = await response.clone().json() as { errorCode?: string; error?: string; remoteServerId?: string };
    if (body.errorCode !== "worker_offline" || typeof body.remoteServerId !== "string") return null;
    return new WorkerOfflineError(body.error || "The machine running this workspace is offline.", body.remoteServerId);
  } catch {
    return null;
  }
}

// No response doesn't mean the server never got the POST, and a resend from the
// composer is a new message (new key) — so don't promise it was lost or invite
// a blind resend.
export const SEND_NETWORK_ERROR = "Network connection lost — couldn't confirm the message was delivered. Check the conversation before sending again.";

async function sendMessageToSession(
  sessionId: string,
  content: string | ContentPart[],
  /** What the composer is showing; omitted means "no opinion, leave the grants alone". */
  grantedRemoteIds?: string[],
): Promise<void> {
  // One key per send. The browser itself may resend this exact POST when the
  // connection dies before the response arrives (Chrome does so for POSTs on
  // a reused connection, e.g. HTTP/3 falling back to TCP); the worker's
  // keyed delivery turns that resend into a replay instead of a second turn.
  const idempotencyKey = crypto.randomUUID();
  let response: Response;
  try {
    response = await authFetch(`${getApiBase()}/api/agent-sessions/${sessionId}/message`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content, idempotencyKey, ...(grantedRemoteIds ? { grantedRemoteIds } : {}) }),
    });
  } catch (e) {
    // fetch rejects with a TypeError only when no response came back at all
    // (connection dropped, network switched). The browser's own wording
    // ("Failed to fetch") doesn't tell the user it was a network problem.
    if (e instanceof TypeError) {
      console.error(`[AgentSession] /message network error: ${e.message}, sessionId=${sessionId}`);
      throw new Error(SEND_NETWORK_ERROR);
    }
    throw e;
  }

  if (!response.ok) {
    let detail = "";
    try {
      const body = await response.json();
      if (body.errorCode) {
        const parts = [`${body.errorCode}`];
        if (body.attempts) parts.push(`${body.attempts} attempts`);
        if (body.totalDurationMs) parts.push(`${(body.totalDurationMs / 1000).toFixed(1)}s`);
        detail = ` (${parts.join(", ")})`;
      } else if (body.error) {
        detail = ` — ${body.error}`;
      }
    } catch {
      // ignore parse errors
    }
    console.error(`[AgentSession] /message failed: status=${response.status}, sessionId=${sessionId}, detail=${detail}`);
    throw new Error(`Failed to send message [${response.status}]${detail}`);
  }
}

async function discardEmptySessionApi(sessionId: string): Promise<boolean> {
  const response = await authFetch(`${getApiBase()}/api/agent-sessions/${sessionId}/discard-if-empty`, {
    method: "POST",
  });
  if (response.ok) return true;
  // 404 can also mean a remote worker predates discard-if-empty. Never
  // pretend cleanup succeeded and hide a session that may still be alive.
  if (response.status === 404 || response.status === 409) return false;
  throw new Error(`Failed to discard empty session [${response.status}]`);
}

export interface UploadedPaste {
  path: string;
  size: number;
}

async function uploadPasteToSession(
  sessionId: string,
  content: string
): Promise<UploadedPaste> {
  const response = await authFetch(`${getApiBase()}/api/agent-sessions/${sessionId}/paste`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content }),
  });

  if (!response.ok) {
    let detail = "";
    try {
      const body = await response.json();
      if (body.errorCode) {
        const parts = [`${body.errorCode}`];
        if (body.attempts) parts.push(`${body.attempts} attempts`);
        if (body.totalDurationMs) parts.push(`${(body.totalDurationMs / 1000).toFixed(1)}s`);
        detail = ` (${parts.join(", ")})`;
      } else if (body.error) {
        detail = ` — ${body.error}`;
      }
    } catch {
      // ignore parse errors
    }
    console.error(`[AgentSession] /paste failed: status=${response.status}, sessionId=${sessionId}, detail=${detail}`);
    throw new Error(`Failed to upload paste [${response.status}]${detail}`);
  }

  return response.json();
}

export interface UploadedAttachment {
  path: string;
  name: string;
  size: number;
  mediaType: string | null;
}

export interface AttachmentUploadInput {
  name: string;
  mediaType?: string;
  /** Raw bytes as base64 (no data-URL prefix). */
  contentBase64: string;
}

/**
 * Non-image composer attachments go to a temp file on the agent's machine
 * (same shape as pastes); the message then carries a `<vfile/>` marker.
 * Failures surface the server's message verbatim — `worker_unsupported`
 * (old remote worker) and `attachment_too_large` are the actionable ones.
 */
async function uploadAttachmentToSession(
  sessionId: string,
  file: AttachmentUploadInput,
  onProgress?: (fraction: number) => void
): Promise<UploadedAttachment> {
  const url = `${getApiBase()}/api/agent-sessions/${sessionId}/attachment`;
  const body = JSON.stringify(file);

  // XHR rather than fetch: this is the only upload big enough (up to 20MB
  // before base64) for the user to wait on, and `upload.onprogress` is the
  // only way to show how far it got. The 401 retry mirrors `authFetch`.
  const send = (token: string | null): Promise<{ status: number; text: string }> =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", url);
      xhr.setRequestHeader("Content-Type", "application/json");
      if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) {
          onProgress?.(Math.min(1, event.loaded / event.total));
        }
      };
      xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText });
      xhr.onerror = () => reject(new Error(`Failed to upload ${file.name}`));
      xhr.onabort = () => reject(new Error(`Upload of ${file.name} was cancelled`));
      xhr.send(body);
    });

  let response = await send(await getFreshToken());
  if (response.status === 401) response = await send(await getFreshToken({ skipCache: true }));

  if (response.status < 200 || response.status >= 300) {
    let message = `Failed to upload ${file.name} [${response.status}]`;
    try {
      const parsed = JSON.parse(response.text);
      if (typeof parsed?.error === "string" && parsed.error) message = parsed.error;
    } catch {
      // ignore parse errors
    }
    console.error(`[AgentSession] /attachment failed: status=${response.status}, sessionId=${sessionId}, name=${file.name}`);
    throw new Error(message);
  }

  onProgress?.(1);
  return JSON.parse(response.text) as UploadedAttachment;
}

async function restartSessionApi(sessionId: string, agentType?: AgentType): Promise<void> {
  const response = await authFetch(`${getApiBase()}/api/agent-sessions/${sessionId}/restart`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agentType }),
  });

  if (!response.ok) {
    throw new Error("Failed to restart session");
  }
}

async function switchAgentTypeApi(sessionId: string, agentType: AgentType): Promise<void> {
  const response = await authFetch(`${getApiBase()}/api/agent-sessions/${sessionId}/agent-type`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agentType }),
  });

  if (!response.ok) {
    let detail = "";
    try {
      const body = (await response.json()) as { error?: string };
      if (body.error) detail = body.error;
    } catch {
      // ignore parse errors
    }
    throw new Error(detail || `Failed to switch agent [${response.status}]`);
  }
}

async function setModelApi(sessionId: string, model: string | null): Promise<string | null> {
  const response = await authFetch(`${getApiBase()}/api/agent-sessions/${sessionId}/model`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model }),
  });

  if (!response.ok) {
    let detail = "";
    try {
      const body = (await response.json()) as { error?: string };
      if (body.error) detail = body.error;
    } catch {
      // ignore parse errors
    }
    throw new Error(detail || `Failed to set model [${response.status}]`);
  }

  // The server normalizes (a blank name is the CLI default), so the stored
  // value is what the chip must show — not the string that was sent.
  const body = (await response.json().catch(() => ({}))) as { model?: string | null };
  return body.model ?? null;
}

async function stopSessionApi(sessionId: string): Promise<void> {
  const response = await authFetch(`${getApiBase()}/api/agent-sessions/${sessionId}/stop`, {
    method: "POST",
  });
  if (!response.ok) {
    throw new Error("Failed to stop session");
  }
}

type ModeChoice = { mode: "plan" | "edit"; interaction: ModeInteraction };
type PendingMode = ModeChoice & { done: Promise<boolean> };

async function switchModeApi(sessionId: string, { mode, interaction }: ModeChoice): Promise<void> {
  const response = await authFetch(`${getApiBase()}/api/agent-sessions/${sessionId}/switch-mode`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode, interaction }),
  });

  if (!response.ok) {
    throw new Error("Failed to switch mode");
  }
}

async function acceptPlanApi(sessionId: string, planContent: string): Promise<void> {
  const response = await authFetch(`${getApiBase()}/api/agent-sessions/${sessionId}/accept-plan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ planContent }),
  });

  if (!response.ok) {
    throw new Error("Failed to accept plan");
  }
}

// ============ Session Cache ============
// A small, page-lifetime LRU. A stopped snapshot is reused after a lightweight
// head check; changed or running sessions fetch only the latest bounded window.
// The WebSocket then reconciles the active tail after the last sealed turn.
//
// This deliberately is not localStorage: transcripts can contain large tool
// output, images, and sensitive source code. Keeping it in memory bounds both
// persistence and exposure.
interface CachedSessionSnapshot {
  session: AgentSession;
  history: SessionHistoryWindow;
}

const MAX_SESSION_CACHE_KEYS = 16;
const sessionCache = new Map<string, CachedSessionSnapshot>();
const historyFetches = new Map<string, Promise<SessionHistoryWindow>>();

function getCacheKey(projectId: string, branch: string | null, sessionId?: string | null): string {
  return `${projectId}:${branch ?? ""}:${sessionId ?? "latest"}`;
}

/**
 * Liveness is not cacheable. A snapshot is revalidated by `history-head`
 * (epoch, status, turn boundary) — none of which says anything about whether
 * the agent process is still up, and the head payload does not carry
 * `processAlive` at all. So a session cached while it was hot would keep
 * `processAlive: true` for the life of the tab, long after its process exited
 * (resident-pool eviction, Stop, a review taking its slot). `handleSessionStarted`
 * reads exactly that field to decide whether to seed a sidebar row, so
 * re-selecting such a session grew a phantom row under the workspace, carrying
 * the seed's placeholder name ("New Session") — a row `/alive` never lists and
 * therefore never corrects.
 *
 * Stripped on the way OUT of the cache rather than at the three consumption
 * points, because `applyWarmPreview` feeds the snapshot straight into
 * `sessionRef`, which `persistCurrentSnapshot` writes back — a per-call-site
 * fix would let the stale value re-enter through the preview. Absent means
 * unknown: only a fresh fetch or the live `processAlive` frame may assert it.
 */
function forgetCachedLiveness(snapshot: CachedSessionSnapshot): CachedSessionSnapshot {
  if (snapshot.session.processAlive === undefined) return snapshot;
  const session = { ...snapshot.session };
  delete session.processAlive;
  return {
    session,
    // The explicit-`?session=` path reads `history.session`, not `session`.
    history: snapshot.history.session ? { ...snapshot.history, session } : snapshot.history,
  };
}

function readSessionCache(key: string): CachedSessionSnapshot | undefined {
  const cached = sessionCache.get(key);
  if (!cached) return undefined;
  // Map insertion order is our LRU order.
  sessionCache.delete(key);
  sessionCache.set(key, cached);
  return forgetCachedLiveness(cached);
}

// Most-recently-used snapshot for a workspace, whatever session id it was
// keyed under. A branch-only arrival asks for `<pid>:<branch>:latest`, but a
// previous visit pinned to ?session=<id> persisted only sid-shaped keys — an
// exact-key miss there does not mean the workspace is cold. The previewed
// session may differ from what latest-for-branch resolves to; startSession
// revalidates and replaces it. Prefix matching is unambiguous: git ref names
// cannot contain ":".
function readLatestWorkspaceSnapshot(projectId: string, branch: string | null): CachedSessionSnapshot | undefined {
  const prefix = `${projectId}:${branch ?? ""}:`;
  let latestKey: string | undefined;
  for (const key of sessionCache.keys()) {
    if (key.startsWith(prefix)) latestKey = key;
  }
  return latestKey ? readSessionCache(latestKey) : undefined;
}

function writeSessionCache(key: string, snapshot: CachedSessionSnapshot): void {
  sessionCache.delete(key);
  sessionCache.set(key, snapshot);
  while (sessionCache.size > MAX_SESSION_CACHE_KEYS) {
    const oldest = sessionCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    sessionCache.delete(oldest);
  }
}

function cacheSessionSnapshot(
  projectId: string,
  branch: string | null,
  requestedSessionId: string | null,
  session: AgentSession,
  history: SessionHistoryWindow,
): void {
  const snapshot = { session, history: { ...history, entries: [...history.entries] } };
  writeSessionCache(getCacheKey(projectId, branch, requestedSessionId), snapshot);
  writeSessionCache(getCacheKey(projectId, branch, session.id), snapshot);
}

function deleteCachedSessionSnapshot(
  projectId: string,
  branch: string | null,
  requestedSessionId: string | null,
  sessionId: string,
): void {
  const requestedKey = getCacheKey(projectId, branch, requestedSessionId);
  if (sessionCache.get(requestedKey)?.session.id === sessionId) sessionCache.delete(requestedKey);
  sessionCache.delete(getCacheKey(projectId, branch, sessionId));
}

function updateCachedSessionMetadata(
  projectId: string,
  branch: string | null,
  requestedSessionId: string | null,
  session: AgentSession,
): void {
  const cached = readSessionCache(getCacheKey(projectId, branch, session.id))
    ?? readSessionCache(getCacheKey(projectId, branch, requestedSessionId));
  if (!cached) return;
  cacheSessionSnapshot(projectId, branch, requestedSessionId, session, cached.history);
}

// Only a 404 means the session is gone. Anything else (a 5xx, or a Cloudflare
// 52x when the origin handshake fails mid-restart) is transient and must not
// read as a missing session.
function sessionLoadError(sessionId: string, status: number): Error {
  return new Error(status === 404
    ? `Session ${sessionId} not found`
    : `Failed to load session ${sessionId} (HTTP ${status})`);
}

async function getHistoryWindow(
  sessionId: string,
  before?: number | null,
  /** Reach back to this entry's turn in one read (content-search reveal). */
  from?: number | null,
  signal?: AbortSignal,
): Promise<SessionHistoryWindow> {
  const params = new URLSearchParams({ turns: String(INITIAL_HISTORY_TURNS) });
  if (before !== undefined && before !== null) params.set("before", String(before));
  if (from !== undefined && from !== null) params.set("from", String(from));
  const response = await authFetch(`${getApiBase()}/api/agent-sessions/${sessionId}/history-window?${params}`, signal ? { signal } : undefined);
  if (!response.ok) throw (await workerOfflineError(response)) ?? sessionLoadError(sessionId, response.status);
  const data = await response.json() as Partial<SessionHistoryWindow> & {
    messages?: AgentMessage[];
    session?: AgentSession;
  };
  if (Array.isArray(data.entries)) return data as SessionHistoryWindow;
  // Test doubles and pre-window servers may answer with the legacy detail
  // shape. Normalize it here; production remote fallback is normally handled
  // by the hub so the browser still receives a bounded response.
  const messages = data.messages ?? [];
  return {
    historyEpoch: 0,
    latestEntryIndex: messages.length > 0 ? messages.length - 1 : null,
    lastTurnEndEntryIndex: messages.reduce<number | null>(
      (last, message, index) => message.type === "turn_end" ? index : last,
      null,
    ),
    entries: messages.map((message, entryIndex) => ({ entryIndex, message })),
    previousCursor: null,
    hasMore: false,
    status: data.session?.status ?? "stopped",
    session: data.session,
  };
}

function getLatestHistoryWindow(sessionId: string): Promise<SessionHistoryWindow> {
  const existing = historyFetches.get(sessionId);
  if (existing) return existing;
  const request = getHistoryWindow(sessionId).finally(() => historyFetches.delete(sessionId));
  historyFetches.set(sessionId, request);
  return request;
}

async function getHistoryHead(sessionId: string): Promise<SessionHistoryHead> {
  const response = await authFetch(`${getApiBase()}/api/agent-sessions/${sessionId}/history-head`);
  if (!response.ok) throw sessionLoadError(sessionId, response.status);
  const data = await response.json() as Partial<SessionHistoryHead> & {
    messages?: AgentMessage[];
    session?: AgentSession;
  };
  if (typeof data.historyEpoch === "number") return data as SessionHistoryHead;
  const messages = data.messages ?? [];
  return {
    historyEpoch: 0,
    latestEntryIndex: messages.length > 0 ? messages.length - 1 : null,
    lastTurnEndEntryIndex: messages.reduce<number | null>(
      (last, message, index) => message.type === "turn_end" ? index : last,
      null,
    ),
    status: data.session?.status ?? "stopped",
  };
}

function entriesRecord(entries: WindowedAgentEntry[]): Record<number, AgentMessage> {
  return Object.fromEntries(entries.map(({ entryIndex, message }) => [entryIndex, message]));
}

function denseEntries(container: PatchContainer): WindowedAgentEntry[] {
  return Object.entries(container.entries)
    .map(([entryIndex, message]) => ({ entryIndex: Number(entryIndex), message }))
    .sort((a, b) => a.entryIndex - b.entryIndex);
}

/**
 * Timestamp of the newest `turn_end` the container holds. It is the same
 * server-clock value as the `created_at` of that turn's session milestone
 * (both are the turn's `endedAt`), so comparing the two needs no clock sync.
 */
function latestTurnEndAt(container: PatchContainer): number | null {
  const entries = denseEntries(container);
  for (let i = entries.length - 1; i >= 0; i--) {
    const message = entries[i].message;
    if (message.type === "turn_end") return message.timestamp;
  }
  return null;
}

export interface StreamFinished {
  sessionId: string;
  /** Browser clock when the stream delivered the finished state. */
  at: number;
  /** Server clock: the newest `turn_end` on screen then (see latestTurnEndAt). */
  turnEndAt: number | null;
}

function emptyHistory(session: AgentSession): SessionHistoryWindow {
  return {
    historyEpoch: 0,
    latestEntryIndex: null,
    lastTurnEndEntryIndex: null,
    entries: [],
    previousCursor: null,
    hasMore: false,
    status: session.status,
    session,
  };
}

/**
 * A history window is a snapshot of the server's store taken when the request
 * left. The WebSocket may have applied newer entries while it was in flight —
 * committing the window verbatim then deletes a tail the window never saw, and
 * nothing replays it: the stream is already connected, so `connectWebSocket`
 * early-returns instead of re-syncing. That is how a finished turn loses its
 * closing assistant message and its `turn_end` divider permanently.
 *
 * Keeping the live tail is only sound when both sides name the same
 * conversation. A warm preview may hold a DIFFERENT session than the one the
 * REST call resolves to (see `readLatestWorkspaceSnapshot`), and a new
 * `historyEpoch` renames the entire index space. In either case the window wins
 * whole — merging by index would splice two unrelated transcripts together.
 *
 * `latestEntryIndex`/`lastTurnEndEntryIndex` are recomputed from the merged set
 * rather than inherited: they are the reconnect cursor (`?after=`), and a cursor
 * above what the browser actually holds loses those entries for good. Recomputing
 * can only err low, which costs a harmless re-replay. `hasMore`/`previousCursor`
 * describe the head, which only the window knows, so they pass through.
 */
function commitWindowOverLiveTail(
  restWindow: SessionHistoryWindow,
  live: PatchContainer,
  isSameConversation: boolean,
): SessionHistoryWindow {
  if (!isSameConversation) return restWindow;
  const liveEntries = denseEntries(live);
  const liveTail = liveEntries.at(-1)?.entryIndex ?? null;
  if (liveTail === null) return restWindow;
  if (restWindow.latestEntryIndex !== null && restWindow.latestEntryIndex >= liveTail) return restWindow;

  const merged = new Map<number, AgentMessage>();
  for (const entry of restWindow.entries) merged.set(entry.entryIndex, entry.message);
  // The stream is authoritative for every index it has already applied.
  for (const entry of liveEntries) merged.set(entry.entryIndex, entry.message);
  const entries = [...merged].sort((a, b) => a[0] - b[0])
    .map(([entryIndex, message]) => ({ entryIndex, message }));

  return {
    ...restWindow,
    entries,
    latestEntryIndex: entries.at(-1)?.entryIndex ?? null,
    lastTurnEndEntryIndex: [...entries].reverse()
      .find((entry) => entry.message.type === "turn_end")?.entryIndex ?? null,
  };
}

// ============ Patch Application ============

/**
 * Apply a JSON Patch to the container using Immer for structural sharing
 */
function applyPatch(container: PatchContainer, patch: Patch): PatchContainer {
  return produce(container, (draft) => {
    for (const entry of patch) {
      const { op, path, value } = entry;

      // Handle special clearAll patch (path is "/entries" with replace)
      if (path === "/entries" && op === "replace") {
        // Check if it's the special clearAll marker
        if (value?.type === "ENTRY" && value.content?.type === "system" && value.content?.content === "__CLEAR_ALL__") {
          console.log("[JsonPatch] Received clearAll signal - clearing all entries");
          draft.entries = {};
          continue;
        }
      }

      // Parse path: /entries/0 or /status
      if (path.startsWith("/entries/")) {
        const indexStr = path.replace("/entries/", "");
        const index = parseInt(indexStr, 10);

        if (isNaN(index)) {
          console.warn(`[JsonPatch] Invalid index in path: ${path}`);
          continue;
        }

        if (value?.type !== "ENTRY") {
          console.warn(`[JsonPatch] Expected ENTRY type for entries path`);
          continue;
        }

        switch (op) {
          case "add":
            // Ensure array is large enough
            draft.entries[index] = value.content;
            break;

          case "replace":
            if (draft.entries[index] !== undefined) {
              draft.entries[index] = value.content;
            } else {
              console.warn(`[JsonPatch] Replace index out of bounds: ${index}`);
            }
            break;

          case "remove":
            delete draft.entries[index];
            break;
        }
      } else if (path === "/status") {
        if (value?.type === "STATUS") {
          console.log("[AgentSession] /status patch →", value.content);
          draft.status = value.content;
        }
      }
    }
  });
}

/**
 * Deduplicate patches by path - last operation for each path wins
 */
function deduplicatePatches(patches: Patch[]): Patch {
  const lastByPath = new Map<string, PatchEntry>();

  for (const patch of patches) {
    for (const entry of patch) {
      lastByPath.set(entry.path, entry);
    }
  }

  return Array.from(lastByPath.values());
}

// ============ Hook ============

interface UseAgentSessionOptions {
  sessionId?: string | null; // Explicit session to load; when undefined/null -> latest-for-branch behavior
  // True while the caller is mid-navigation and the (branch, sessionId) pair is
  // not final yet (cross-project session jump: branch is nulled until the target
  // project's worktrees load). Blocks auto-start so we never fetch — and flash —
  // the default branch's latest session for a workspace the user didn't pick.
  suspended?: boolean;
  onTaskCompleted?: () => void;
  onSessionStarted?: (session: AgentSession) => void;
  onTitleUpdated?: (title: string, sessionId: string | null) => void;
}

export function useAgentSession(projectId: string | null, branch: string | null, agentMode?: string, agentType?: AgentType, options?: UseAgentSessionOptions) {
  const explicitSessionId = options?.sessionId ?? null;
  const suspended = options?.suspended ?? false;
  const [session, setSession] = useState<AgentSession | null>(null);
  // The ref arbitrates synchronous clicks. Render a snapshot so the toggle can
  // show the latest choice without writing unconfirmed metadata to the cache.
  const modeSwitches = useRef(new Map<string, PendingMode>());
  const [pendingModes, setPendingModes] = useState<ReadonlyMap<string, PendingMode>>(new Map());
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [status, setStatus] = useState<AgentSessionStatus>("stopped");
  const [isConnected, setIsConnected] = useState(false);
  const [isInitialized, setIsInitialized] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isCachePreview, setIsCachePreview] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [remoteStatus, setRemoteStatus] = useState<RemoteConnectionStatus | null>(null);
  const [workflowRunUpdate, setWorkflowRunUpdate] = useState<WorkflowRun | null>(null);
  // Full snapshot, replaced wholesale — the server sends the complete live set
  // on every change and once at subscribe time, so there is nothing to merge.
  // `turnParked` rides along because it cannot be derived here: the local
  // `turnInFlight` means "no turn_end yet", which is exactly what a parked
  // completion withholds.
  const [backgroundTasks, setBackgroundTasks] = useState<{ tasks: BackgroundTask[]; turnParked: boolean; parkDeadlineAt: number | null; canStopTasks: boolean }>(
    { tasks: [], turnParked: false, parkDeadlineAt: null, canStopTasks: false },
  );
  // Bumped once per completed subscribe (every `Ready`). Out-of-band frames
  // like `workflowRunUpdated` are fire-and-forget: `broadcastRaw` writes to the
  // subscribers alive at that instant, and `subscribe()` replays entry patches
  // but never re-sends them. So any consumer of such a frame needs a
  // reconciliation point that doesn't depend on having been connected — this
  // counter is it. Consumers put it in their fetch effect's deps to re-read the
  // authoritative REST state on every (re)connect.
  const [streamEpoch, setStreamEpoch] = useState(0);
  // When the session stream last delivered a finished (non-running) status,
  // and for which session. Only the stream sets it — a warm-cache preview or a
  // failed revalidation restores a `status` too, but one that may predate a
  // turn finished elsewhere. Consumers asking "has the user been shown this
  // result" (notification auto-read) compare `at` against the result's time,
  // or — for a turn's own milestone — `turnEndAt`, which shares its clock.
  const [streamFinished, setStreamFinished] = useState<StreamFinished | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const wsSessionIdRef = useRef<string | null>(null);
  /**
   * The session the stream is *supposed* to be on, claimed synchronously by
   * `connectWebSocket` before its token hop. `wsSessionIdRef` only catches up
   * once `openSocket` runs, so it cannot arbitrate between two connects that
   * are both in flight.
   */
  const desiredSessionIdRef = useRef<string | null>(null);
  // Sockets already warned about for dropping frames — one line each, not one
  // per frame. Weak so a closed socket is not retained for the warning's sake.
  const reportedRetiredDropRef = useRef<WeakSet<WebSocket>>(new WeakSet());
  const openSocketRef = useRef<(sessionId: string) => void>(() => {});
  const connectWebSocketRef = useRef<(sessionId: string, forceRefresh?: boolean) => void>(() => {});
  const replaceSilentSocketRef = useRef<(socket: WebSocket) => void>(() => {});
  const reconnectTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const reconnectAttemptRef = useRef(0);
  // Token-wait retries (no usable token to open with) and server auth rejections.
  // Both are kept off reconnectAttemptRef / the short-lived detector: a network
  // blip must neither exhaust the reconnect budget nor get the session recreated.
  const tokenRetryAttemptRef = useRef(0);
  const authRejectsRef = useRef(0);
  const authRejectedSocketRef = useRef<WebSocket | null>(null);
  const containerRef = useRef<PatchContainer>({ sessionId: null, entries: {}, status: "stopped" });
  const historyRef = useRef<SessionHistoryWindow | null>(null);
  const [hasEarlierHistory, setHasEarlierHistory] = useState(false);
  const [isLoadingEarlier, setIsLoadingEarlier] = useState(false);
  const sessionRef = useRef<AgentSession | null>(null);
  const finishedRef = useRef(false);
  const shouldAutoStartRef = useRef(true); // Auto-start on mount and worktree switch
  const connectionStartTimeRef = useRef<number | null>(null);
  const stabilityTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const shortLivedConnectionsRef = useRef(0);
  const isReplayingRef = useRef(false); // True during history replay (before Ready signal)
  const silenceTimerRef = useRef<NodeJS.Timeout | null>(null); // Zombie-socket watchdog (see SILENCE_TIMEOUT_MS)
  const sessionGenerationRef = useRef(0); // Incremented on branch/project change to discard stale API responses
  const lastStartFailedRef = useRef(false); // Prevents auto-restart loop after session creation failure
  // Set when the last load failed because this machine's worker was offline;
  // its reconnect (remote-server:status online) retries the load.
  const offlineRemoteIdRef = useRef<string | null>(null);
  // A status recheck after an offline failure may retry once; if that retry
  // is offline again (the hub's row said online but the tunnel is not up),
  // wait for a real status event instead of looping.
  const offlineRecheckSpentRef = useRef(false);
  /** Re-reads the offline machine's status; assigned after startSession. */
  const recheckOfflineRemoteRef = useRef<() => Promise<void>>(async () => {});
  const startingRef = useRef(false); // Reentrancy guard for startSession
  // Which startSession call owns `startingRef`: a call that a workspace switch
  // superseded must not clear the flag for the call that replaced it.
  const startOwnerRef = useRef(0);
  const cachePreviewRef = useRef(false);
  // Read via ref in the reset effect: suspension lifting must NOT re-run the
  // reset (it would tear down the freshly-started target session).
  const suspendedRef = useRef(suspended);
  // Serializes model changes so they reach the server in the order picked and
  // the last reply to land is the last pick (see setModel).
  const modelChangeChain = useRef<Promise<void>>(Promise.resolve());
  // Placeholder mode ("user clicked New Conversation, no session in DB yet")
  // is module-level state in `lib/placeholder-workspaces.ts`. Mirrored to
  // localStorage so the intent survives reloads and project switches; cleared
  // when the user picks a history session or sends the first message.
  const onTaskCompletedRef = useRef(options?.onTaskCompleted);
  const onSessionStartedRef = useRef(options?.onSessionStarted);
  const onTitleUpdatedRef = useRef(options?.onTitleUpdated);
  // connectWebSocket has [] deps so its WS handlers freeze projectId/branch/
  // explicitSessionId at first render. Reading these via refs ensures cache
  // invalidation in the handlers targets the CURRENT cache key, not a stale
  // one (which silently leaked entries and caused a connect/disconnect loop
  // on "Session not found" — handler deleted a never-existing key, leaving
  // the real entry behind for the next auto-start to cache-hit on).
  const projectIdRef = useRef(projectId);
  const branchRef = useRef(branch);
  const explicitSessionIdRef = useRef(explicitSessionId);
  const workspaceIdentityRef = useRef<AgentWorkspaceIdentity | null>(
    createAgentWorkspaceIdentity(projectId, branch, agentMode, explicitSessionId),
  );
  // Promise continuations can run between a render and its passive effects.
  // Keep the identity used for adoption synchronous with the rendered props.
  workspaceIdentityRef.current = createAgentWorkspaceIdentity(
    projectId,
    branch,
    agentMode,
    explicitSessionId,
  );

  // Keep callback + identity refs in sync with latest props (avoids stale
  // closures in WebSocket handler — see comment above).
  useEffect(() => {
    onTaskCompletedRef.current = options?.onTaskCompleted;
    onSessionStartedRef.current = options?.onSessionStarted;
    onTitleUpdatedRef.current = options?.onTitleUpdated;
    projectIdRef.current = projectId;
    branchRef.current = branch;
    explicitSessionIdRef.current = explicitSessionId;
    sessionRef.current = session;
    suspendedRef.current = suspended;
  });

  // Durable completion notifications are a latency hint: while the user is
  // looking elsewhere, refresh any warm window for the completed session.
  // A missed SSE is harmless because startSession always revalidates the
  // bounded server window before displaying it.
  useGlobalEventStream((data) => {
    if (data.type !== "notification:created") return;
    const notification = (data as {
      notification?: { kind?: string; session_id?: string | null };
    }).notification;
    const sessionId = notification?.session_id;
    if (!sessionId || (notification.kind !== "session_result_ready" && notification.kind !== "session_failed")) return;
    const warm = [...sessionCache.entries()].filter(([, value]) => value.session.id === sessionId);
    if (warm.length === 0) return;
    void getLatestHistoryWindow(sessionId)
      .then((history) => {
        for (const [key, value] of warm) {
          const nextSession = history.session ?? { ...value.session, status: history.status };
          writeSessionCache(key, { session: nextSession, history });
        }
      })
      .catch((error) => console.warn(`[AgentSession] completion prefetch failed for ${sessionId}:`, error));
  });

  // WebSocket reconnection constants
  const MIN_STABLE_CONNECTION_MS = 5000;  // Connection must be stable for 5s before resetting backoff
  const MAX_RECONNECT_DELAY_MS = 30000;   // Maximum reconnect delay (30s)
  const MAX_RECONNECT_ATTEMPTS = 10;      // Stop trying after this many attempts
  const MAX_SHORT_LIVED_CONNECTIONS = 3;  // After 3 short connections, assume session is invalid

  // Zombie-socket watchdog. When the device sleeps or the network switches, the
  // TCP connection dies without a close handshake: readyState stays OPEN, no
  // `onclose` fires, and no reconnect is ever scheduled — so every patch the
  // server broadcasts from then on is lost and the conversation freezes
  // mid-turn while the sidebar (fed by SSE) keeps updating. The server sends a
  // `keepalive` frame every 30s, so three missed intervals means the socket is
  // gone; retire it and immediately open a replacement. Do not wait for the
  // dead socket's close handshake: a half-open connection can remain CLOSING
  // indefinitely and never deliver the `onclose` that used to schedule recovery.
  // Browsers never expose pong events to JS, which is why this watches for
  // application-level frames rather than the protocol-level heartbeat.
  const SILENCE_TIMEOUT_MS = 95000;

  const clearSilenceTimer = useCallback(() => {
    if (silenceTimerRef.current) {
      clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
  }, []);

  /** Restart the silence countdown for `ws`; called on every inbound frame. */
  const armSilenceTimer = useCallback((ws: WebSocket) => {
    if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
    silenceTimerRef.current = setTimeout(() => {
      silenceTimerRef.current = null;
      if (ws.readyState !== WebSocket.OPEN) return;
      console.warn(`[AgentSession] No frames for ${SILENCE_TIMEOUT_MS}ms — assuming dead socket, forcing reconnect`);
      replaceSilentSocketRef.current(ws);
    }, SILENCE_TIMEOUT_MS);
  }, []);

  // Calculate reconnect delay with jitter
  const getReconnectDelay = (attempt: number): number => {
    const baseDelay = Math.min(MAX_RECONNECT_DELAY_MS, 1000 * Math.pow(2, attempt));
    const jitter = baseDelay * Math.random() * 0.25;  // 0-25% jitter
    return baseDelay + jitter;
  };

  // Token-refreshing entry point. Every (re)connect first fetches a
  // guaranteed-valid token (cache-hit = no network) so the WS upgrade never
  // carries an expired JWT. Actual socket setup is in `openSocket`, reached via
  // a ref to keep this callback's deps empty.
  // `forceRefresh` forces a network token mint (skipCache) — used when reconnecting
  // after the server closed the socket, which may be an expired/rejected token.
  // Bounded, because the token hop is the one step with no failure path of its
  // own: `getFreshToken` swallows its own errors, but if Clerk's getToken()
  // *hangs* (network stall) the `.then` below never runs — no socket, no error,
  // no reconnect, and the session silently has no stream for the rest of its
  // life. On timeout we open anyway with the last known token; if the server
  // rejects it, `onclose` reconnects with `skipCache` — a loop that recovers,
  // unlike a promise that never settles. When even the last known token is dead
  // (the mint failed or stalled past its expiry), opening would only earn an
  // "Invalid authentication token" rejection, so we wait and mint again instead.
  const TOKEN_WAIT_TIMEOUT_MS = 5000;
  const connectWebSocket = useCallback((sessionId: string, forceRefresh = false) => {
    // Claim the stream, and retire a socket belonging to another session now
    // rather than in `openSocket`. Not for its frames — `onmessage` guards
    // those — but because `wsRef`/`wsSessionIdRef` are what the silence
    // watchdog and the onclose reconnect read to decide WHERE to reconnect.
    // Left pointing at the outgoing session across the token hop, either one
    // can fire and reclaim the stream for the conversation we just left.
    desiredSessionIdRef.current = sessionId;
    if (wsRef.current && wsSessionIdRef.current !== sessionId) {
      console.log(`[AgentSession] Retiring WS for ${wsSessionIdRef.current}, claiming ${sessionId}`);
      wsRef.current.close(1000, "session-switch");
      wsRef.current = null;
      wsSessionIdRef.current = null;
    }
    void Promise.race([
      getFreshToken(forceRefresh ? { skipCache: true } : undefined),
      new Promise<void>((resolve) => setTimeout(resolve, TOKEN_WAIT_TIMEOUT_MS)),
    ])
      .catch(() => undefined)
      .then(() => {
        // Two token hops can settle out of order (cache hit vs. network mint,
        // or the 5s timeout arm). A continuation for a session we have since
        // moved off must not open a socket: `openSocket` would close the live
        // one and subscribe the view back to the conversation it left.
        if (desiredSessionIdRef.current !== sessionId) {
          console.log(`[AgentSession] Dropping stale connect for ${sessionId} (now ${desiredSessionIdRef.current})`);
          return;
        }
        if (!hasUsableStreamToken()) {
          const delay = getReconnectDelay(Math.min(tokenRetryAttemptRef.current, 4));
          tokenRetryAttemptRef.current++;
          console.log(`[AgentSession] No usable auth token (network?) — retrying connect in ${Math.round(delay)}ms`);
          if (reconnectTimeoutRef.current) clearTimeout(reconnectTimeoutRef.current);
          reconnectTimeoutRef.current = setTimeout(() => {
            reconnectTimeoutRef.current = null;
            if (desiredSessionIdRef.current === sessionId && !finishedRef.current) {
              connectWebSocketRef.current(sessionId, true);
            }
          }, delay);
          return;
        }
        tokenRetryAttemptRef.current = 0;
        openSocketRef.current(sessionId);
      });
  }, []);

  // Connect WebSocket to session
  const openSocket = useCallback((sessionId: string) => {
    // Helper: invalidate cache entries for the current workspace context.
    // Reads identity from refs because openSocket has [] deps and would
    // otherwise close over stale projectId/branch/explicitSessionId values.
    const invalidateSessionCache = () => {
      const pid = projectIdRef.current;
      if (!pid) return;
      const br = branchRef.current;
      sessionCache.delete(getCacheKey(pid, br, explicitSessionIdRef.current));
      const sid = wsSessionIdRef.current;
      if (sid) sessionCache.delete(getCacheKey(pid, br, sid));
      // The workspace ("latest") key too. A session created without an explicit
      // id is cached under BOTH keys, but by the time it stops the user has
      // usually selected it by id — leaving the latest key holding a snapshot
      // frozen at `status: "running"`. A later cache hit would hand that stale
      // status to onSessionStarted, which seeds the sidebar dot from it.
      sessionCache.delete(getCacheKey(pid, br, null));
    };

    const persistCurrentSnapshot = () => {
      const pid = projectIdRef.current;
      const currentSession = sessionRef.current;
      if (!pid || !currentSession || currentSession.id !== sessionId) return;
      const nextSession = currentSession.status === containerRef.current.status
        ? currentSession
        : { ...currentSession, status: containerRef.current.status };
      sessionRef.current = nextSession;
      const existingHistory = historyRef.current;
      if (!existingHistory) return;
      const windowEntries = denseEntries(containerRef.current);
      const latestEntryIndex = windowEntries.at(-1)?.entryIndex ?? null;
      const lastTurnEndEntryIndex = [...windowEntries].reverse()
        .find((entry) => entry.message.type === "turn_end")?.entryIndex
        ?? existingHistory.lastTurnEndEntryIndex;
      const nextHistory = {
        ...existingHistory,
        status: containerRef.current.status,
        latestEntryIndex,
        lastTurnEndEntryIndex,
        entries: windowEntries,
      };
      historyRef.current = nextHistory;
      cacheSessionSnapshot(
        pid,
        branchRef.current,
        explicitSessionIdRef.current,
        nextSession,
        nextHistory,
      );
    };

    // If WS is open/connecting for a DIFFERENT session, close it first
    if (wsRef.current && wsSessionIdRef.current !== sessionId) {
      console.log(`[AgentSession] Closing stale WS for ${wsSessionIdRef.current}, switching to ${sessionId}`);
      wsRef.current.close(1000, "session-switch");
      wsRef.current = null;
      wsSessionIdRef.current = null;
    }

    // Prevent duplicate connections to the SAME session
    if (wsRef.current?.readyState === WebSocket.OPEN ||
        wsRef.current?.readyState === WebSocket.CONNECTING) {
      return;
    }

    // The buffer is reusable only if it already holds THIS conversation —
    // typically entries a REST window just put there. Emptiness used to stand
    // in for that question and answered it wrong whenever another session's
    // transcript was still loaded.
    if (containerRef.current.sessionId !== sessionId) {
      containerRef.current = { sessionId, entries: {}, status: "running" };
    }
    finishedRef.current = false;
    isReplayingRef.current = true; // Buffer patches until Ready signal

    const history = historyRef.current;
    const syncParams = new URLSearchParams();
    if (history?.lastTurnEndEntryIndex !== null && history?.lastTurnEndEntryIndex !== undefined) {
      syncParams.set("after", String(history.lastTurnEndEntryIndex));
      syncParams.set("epoch", String(history.historyEpoch));
    }
    const suffix = syncParams.size > 0 ? `?${syncParams}` : "";
    // Log the path, not the URL: getWebSocketUrl appends the auth token.
    const wsPath = `/api/agent-sessions/${sessionId}/stream${suffix}`;
    console.log("[AgentSession] Connecting to WebSocket:", wsPath);

    const ws = new WebSocket(getWebSocketUrl(wsPath));
    wsRef.current = ws;
    wsSessionIdRef.current = sessionId;

    // A retired socket may deliver events long after its replacement is live.
    // Only the socket currently owned by wsRef may mutate shared React/ref state.
    const isCurrentSocket = () => wsRef.current === ws;

    ws.onopen = () => {
      if (!isCurrentSocket()) return;
      console.log("[AgentSession] WebSocket connected");
      setIsConnected(true);
      // The hub socket opening says nothing about the worker: keep a pending
      // machine-offline error up until the load that clears it succeeds.
      if (!offlineRemoteIdRef.current) setError(null);
      setRemoteStatus(null);

      // Track connection start time
      connectionStartTimeRef.current = Date.now();
      armSilenceTimer(ws);

      // Only reset backoff counter after connection has been stable
      if (stabilityTimeoutRef.current) {
        clearTimeout(stabilityTimeoutRef.current);
      }
      stabilityTimeoutRef.current = setTimeout(() => {
        if (!isCurrentSocket()) return;
        console.log("[AgentSession] Connection stable, resetting backoff counter");
        reconnectAttemptRef.current = 0;
        shortLivedConnectionsRef.current = 0;
      }, MIN_STABLE_CONNECTION_MS);
    };

    ws.onmessage = (event) => {
      // Two questions, and neither guard answers the other's.
      // `isCurrentSocket()` asks whether this socket is still the live one for
      // its session — the only thing that can separate a watchdog-retired
      // socket from the replacement that took over the SAME session, because
      // their ids are equal. The buffer's id asks whether these entries belong
      // to the conversation on screen, which socket currency cannot answer
      // while a connect is in flight and `wsRef` has not moved yet.
      if (!isCurrentSocket() || containerRef.current.sessionId !== sessionId) {
        // Silently dropping conversation frames is indistinguishable from the
        // server never sending them. Say it once per retired socket so the next
        // "content vanished" report is attributable without guesswork.
        if (!reportedRetiredDropRef.current.has(ws)) {
          reportedRetiredDropRef.current.add(ws);
          console.warn(
            `[AgentSession] Dropping frames from retired socket for ${sessionId}` +
            (containerRef.current.sessionId === sessionId ? "" : `; buffer holds ${containerRef.current.sessionId}`),
          );
        }
        return;
      }
      // Any frame proves the socket is alive, whatever it turns out to be.
      armSilenceTimer(ws);
      try {
        const msg = JSON.parse(event.data) as AgentWsMessage;

        // Anything but an error frame means the server accepted our token.
        if (!("error" in msg)) authRejectsRef.current = 0;

        // Liveness-only frame — already accounted for above.
        if ("keepalive" in msg) return;

        if ("HistorySync" in msg) {
          if (msg.HistorySync.reset || (historyRef.current && historyRef.current.historyEpoch !== msg.HistorySync.historyEpoch)) {
            containerRef.current = { sessionId, entries: {}, status: containerRef.current.status };
            historyRef.current = historyRef.current
              ? {
                  ...historyRef.current,
                  historyEpoch: msg.HistorySync.historyEpoch,
                  latestEntryIndex: null,
                  lastTurnEndEntryIndex: null,
                  entries: [],
                  previousCursor: null,
                  hasMore: false,
                }
              : null;
            setHasEarlierHistory(false);
          }
          return;
        }

        // Handle JsonPatch messages
        if ("JsonPatch" in msg) {
          const patch = msg.JsonPatch;

          // Apply patch to container (always)
          containerRef.current = applyPatch(containerRef.current, patch);

          // During replay, skip React state updates to avoid scroll jump
          if (!isReplayingRef.current) {
            const nextMessages = denseEntries(containerRef.current).map((entry) => entry.message);
            setMessages(nextMessages);
            console.log("[AgentSession] setStatus(live) →", containerRef.current.status);
            setStatus(containerRef.current.status);
            const liveStatus = containerRef.current.status;
            const turnEndAt = latestTurnEndAt(containerRef.current);
            setStreamFinished((prev) => {
              if (liveStatus === "running") return null;
              if (prev?.sessionId !== sessionId) return { sessionId, at: Date.now(), turnEndAt };
              // `at` stays put for this finished state; `turnEndAt` follows a
              // turn_end that lands while stopped (e.g. a Stop on a cold turn).
              return prev.turnEndAt === turnEndAt ? prev : { ...prev, turnEndAt };
            });
            persistCurrentSnapshot();
          } else {
            console.log("[AgentSession] /status patch applied during replay (no setStatus), container.status =", containerRef.current.status);
          }
          return;
        }

        // Handle Ready signal - history replay complete, flush state
        if ("Ready" in msg) {
          console.log(
            `[AgentSession] Received Ready signal for ${sessionId} - history complete, ` +
            `status=${containerRef.current.status}, tail=${denseEntries(containerRef.current).at(-1)?.entryIndex ?? "-"}`,
          );
          isReplayingRef.current = false;
          // Flush accumulated state to React in a single update
          setMessages(denseEntries(containerRef.current).map((entry) => entry.message));
          setStatus(containerRef.current.status);
          // The replay is current as of now, so a finished status here covers
          // every result the server had.
          setStreamFinished(
            containerRef.current.status === "running"
              ? null
              : { sessionId, at: Date.now(), turnEndAt: latestTurnEndAt(containerRef.current) },
          );
          setIsInitialized(true);
          persistCurrentSnapshot();
          // The stream is now caught up on everything that replays. Signal the
          // reconciliation point for the state that doesn't (see streamEpoch).
          setStreamEpoch((epoch) => epoch + 1);
          return;
        }

        // Handle finished signal. Keep the final snapshot: stopped history is
        // exactly the content users most often switch back to.
        if ("finished" in msg) {
          console.log("[AgentSession] Received finished signal, preserving cached snapshot");
          finishedRef.current = true;
          persistCurrentSnapshot();
          ws.close(1000, "finished");
          return;
        }

        // Handle task completed - show toast
        if ("taskCompleted" in msg) {
          // Remote sessions: the front's remotePatchCache keeps every
          // taskCompleted frame the worker ever sent and replays ALL cached
          // frames to each new subscriber (websocket-routes.ts only cursors
          // /entries patches). Those are turns that finished long ago — not
          // news. Without this guard each replayed frame re-toasts and
          // re-fires onTaskCompleted (→ one /tasks refetch per historical
          // turn every time the session is opened). Live frames arrive after
          // Ready, when isReplayingRef is already false.
          if (isReplayingRef.current) return;
          const { duration_ms, cost_usd, input_tokens, output_tokens } = msg.taskCompleted;
          const parts: string[] = [];
          if (duration_ms != null) {
            const secs = (duration_ms / 1000).toFixed(1);
            parts.push(`${secs}s`);
          }
          if (cost_usd != null) {
            parts.push(`$${cost_usd.toFixed(4)}`);
          } else if (input_tokens != null || output_tokens != null) {
            const total = (input_tokens ?? 0) + (output_tokens ?? 0);
            const formatted = total > 1000 ? `${(total / 1000).toFixed(1)}K` : String(total);
            parts.push(`${formatted} tokens`);
          }
          toast.success("Task completed", {
            description: parts.length > 0 ? parts.join(" · ") : undefined,
          });
          onTaskCompletedRef.current?.();
          return;
        }

        // Handle remote connection status (for remote sessions)
        if ("remoteStatus" in msg) {
          setRemoteStatus(msg.remoteStatus);
          return;
        }

        // The only live liveness signal this hook gets. Reinforcement, not a
        // guarantee: frames for a session we are not subscribed to (or that
        // arrive while the socket is down) are simply lost, which is why the
        // cache forgets liveness instead of trusting a last-known value.
        if ("processAlive" in msg) {
          const current = sessionRef.current;
          if (current?.id === sessionId && current.processAlive !== msg.processAlive.alive) {
            const next = { ...current, processAlive: msg.processAlive.alive };
            sessionRef.current = next;
            setSession(next);
          }
          return;
        }

        // Handle session title (set asynchronously after the first user message)
        if ("titleUpdated" in msg) {
          onTitleUpdatedRef.current?.(msg.titleUpdated.title, sessionId);
          return;
        }

        if ("backgroundTasks" in msg) {
          // Normalize the older two-field frame (worker v0.3.27): a missing
          // deadline is "no deadline", and a worker that cannot report the
          // stop capability also has no stop route to call. Left raw, the
          // undefined deadline renders as "NaN:NaN 后自动收尾本轮".
          const { tasks, turnParked, parkDeadlineAt, canStopTasks } = msg.backgroundTasks;
          setBackgroundTasks({
            tasks,
            turnParked,
            parkDeadlineAt: parkDeadlineAt ?? null,
            canStopTasks: canStopTasks ?? false,
          });
          return;
        }

        if ("workflowRunUpdated" in msg) {
          setWorkflowRunUpdate(msg.workflowRunUpdated);
        }

        // Handle error
        if ("error" in msg) {
          console.error("[AgentSession] Server error:", msg.error);
          // Token rejected: the server closes next and onclose reconnects with a
          // fresh mint. Usually the token expired during a network blip — not
          // worth alarming the user over unless fresh tokens keep failing.
          if (isStreamAuthError(msg.error)) {
            authRejectedSocketRef.current = ws;
            authRejectsRef.current++;
            if (authRejectsRef.current >= STREAM_AUTH_REJECTS_BEFORE_ERROR) {
              setError(STREAM_AUTH_FAILED_MESSAGE);
            }
            return;
          }
          setError(msg.error);

          // If session not found, invalidate cache and clear state so auto-start creates a fresh session
          if (msg.error === "Session not found") {
            console.log("[AgentSession] Session invalid, invalidating cache, will create new session");
            invalidateSessionCache();
            finishedRef.current = true;
            setSession(null);
            setStatus("stopped");
            setIsInitialized(false);
            shouldAutoStartRef.current = true;
          }
          return;
        }
      } catch (e) {
        console.error("[AgentSession] Failed to parse message:", e);
      }
    };

    ws.onclose = (event) => {
      if (!isCurrentSocket()) return;
      console.log("[AgentSession] WebSocket disconnected", event.code, event.reason);
      wsRef.current = null;
      setIsConnected(false);
      clearSilenceTimer();

      // Clear stability timeout if connection closed before stability threshold
      if (stabilityTimeoutRef.current) {
        clearTimeout(stabilityTimeoutRef.current);
        stabilityTimeoutRef.current = null;
      }

      // Log if connection was short-lived
      const connectionDuration = connectionStartTimeRef.current
        ? Date.now() - connectionStartTimeRef.current
        : 0;
      connectionStartTimeRef.current = null;

      // An auth rejection says nothing about the session itself: keep it out of
      // the short-lived detector (which would recreate the session) and out of
      // the reconnect budget, and retry with a freshly minted token.
      if (authRejectedSocketRef.current === ws) {
        authRejectedSocketRef.current = null;
        if (finishedRef.current) return;
        const delay = getReconnectDelay(Math.min(authRejectsRef.current - 1, 4));
        console.log(`[AgentSession] Auth token rejected — reconnecting with a fresh token in ${Math.round(delay)}ms`);
        reconnectTimeoutRef.current = setTimeout(() => {
          reconnectTimeoutRef.current = null;
          const currentSessionId = wsSessionIdRef.current;
          if (currentSessionId && !finishedRef.current) connectWebSocket(currentSessionId, true);
        }, delay);
        return;
      }

      if (connectionDuration > 0 && connectionDuration < MIN_STABLE_CONNECTION_MS) {
        shortLivedConnectionsRef.current++;
        console.log(`[AgentSession] Short-lived connection (${connectionDuration}ms), count: ${shortLivedConnectionsRef.current}, backoff attempt: ${reconnectAttemptRef.current}`);

        // If we've had multiple short-lived connections, the session is likely invalid
        if (shortLivedConnectionsRef.current >= MAX_SHORT_LIVED_CONNECTIONS) {
          console.log("[AgentSession] Multiple short-lived connections detected, session likely invalid - will recreate");
          // Don't auto-restart if the last session creation failed (prevents infinite loop)
          if (lastStartFailedRef.current) {
            console.log("[AgentSession] Skipping auto-restart: last session creation failed");
            setError("Unable to connect to remote server. Please check the server configuration.");
            return;
          }
          // Invalidate cache so auto-start does a full REST call
          invalidateSessionCache();
          // Clear current session to trigger new session creation
          setSession(null);
          setError(null);
          reconnectAttemptRef.current = 0;
          shortLivedConnectionsRef.current = 0;
          shouldAutoStartRef.current = true;
          return; // Don't schedule reconnect, let auto-start create new session
        }
      } else if (connectionDuration >= MIN_STABLE_CONNECTION_MS) {
        // Reset short-lived counter on stable connection
        shortLivedConnectionsRef.current = 0;
      }

      // Don't reconnect if finished or intentionally closed
      if (finishedRef.current || event.code === 1000) {
        return;
      }

      // Check if we've exceeded max attempts
      if (reconnectAttemptRef.current >= MAX_RECONNECT_ATTEMPTS) {
        console.log("[AgentSession] Max reconnect attempts reached");
        setError("Unable to connect to server. Please check if the backend is running.");
        return;
      }

      // Exponential backoff with jitter
      const delay = getReconnectDelay(reconnectAttemptRef.current);
      console.log(`[AgentSession] Reconnecting in ${Math.round(delay)}ms (attempt ${reconnectAttemptRef.current + 1})`);
      reconnectAttemptRef.current++;

      reconnectTimeoutRef.current = setTimeout(() => {
        const currentSessionId = wsSessionIdRef.current;
        if (currentSessionId && !finishedRef.current) {
          // Server-initiated close — mint a fresh token so a reconnect storm after
          // a server restart never re-sends the expired JWT that triggered it.
          connectWebSocket(currentSessionId, true);
        }
      }, delay);
    };

    ws.onerror = (error) => {
      if (!isCurrentSocket()) return;
      console.error("[AgentSession] WebSocket error:", error);
    };
  }, [connectWebSocket, armSilenceTimer, clearSilenceTimer]);

  // Keep the ref pointed at the latest openSocket so connectWebSocket (stable
  // deps) reaches the current closure after refreshing the token.
  useEffect(() => {
    openSocketRef.current = openSocket;
  }, [openSocket]);
  useEffect(() => {
    connectWebSocketRef.current = connectWebSocket;
  }, [connectWebSocket]);

  // A silence timeout proves the old socket can no longer be trusted. Detach it
  // from shared state before calling close(), then reconnect immediately. This
  // deliberately does not depend on the old socket ever reaching CLOSED.
  useEffect(() => {
    replaceSilentSocketRef.current = (silentSocket: WebSocket) => {
      if (wsRef.current !== silentSocket) return;
      const sessionId = wsSessionIdRef.current;
      wsRef.current = null;
      setIsConnected(false);

      if (stabilityTimeoutRef.current) {
        clearTimeout(stabilityTimeoutRef.current);
        stabilityTimeoutRef.current = null;
      }
      connectionStartTimeRef.current = null;

      // Code 4000 remains useful in browser diagnostics if the close event is
      // eventually emitted. Its handler is harmless because socket identity
      // guards prevent it from touching the replacement connection.
      try { silentSocket.close(4000, "silence watchdog"); } catch { /* already gone */ }

      if (sessionId && !finishedRef.current) {
        connectWebSocket(sessionId, true);
      }
    };
    return () => {
      replaceSilentSocketRef.current = () => {};
    };
  }, [connectWebSocket]);

  // Start or get existing session - returns the session for immediate use
  const startSession = useCallback(async (permissionMode?: "plan" | "edit"): Promise<AgentSession | null> => {
    if (!projectId) return null;

    if (startingRef.current) {
      console.log("[AgentSession] startSession already in progress, skipping");
      return null;
    }
    startingRef.current = true;
    const startOwner = ++startOwnerRef.current;

    // Capture generation at call time to detect stale responses
    const generation = sessionGenerationRef.current;

    setError(null);
    setRemoteStatus(null);
    if (!cachePreviewRef.current) setIsInitialized(false);
    lastStartFailedRef.current = false;
    offlineRemoteIdRef.current = null;

    // A cache hit avoids rendering and parsing the old full transcript, but is
    // not shown until the bounded server window confirms its current head.
    const cacheKey = getCacheKey(projectId, branch, explicitSessionId);
    const cached = readSessionCache(cacheKey);
    setIsLoading(true);

    // The empty "New Conversation" state for this workspace: no session, no
    // history, initialized so the empty-state UI (not a spinner) shows.
    const settlePlaceholder = () => {
      console.log(`[AgentSession] No existing session for ${projectId}/${branch ?? "<null>"} — placeholder`);
      setSession(null);
      setStatus("stopped");
      setMessages([]);
      containerRef.current = { sessionId: null, entries: {}, status: "stopped" };
      historyRef.current = null;
      setHasEarlierHistory(false);
      setIsInitialized(true);
    };

    try {
      // A first send interrupted by a refresh (or a lost response) is still
      // pending under its stable key: replay it BEFORE looking at the latest
      // session, so the user gets the session they started — not a second
      // one, and not the branch's previous session. This is also the only
      // way in for a persisted placeholder ("New Conversation"): the
      // auto-start effect lets a placeholder through precisely when a pending
      // submission exists (design §10.1).
      if (!explicitSessionId) {
        const pendingKey = workspaceKey(projectId, branch, agentMode);
        const pending = readPendingSubmission(pendingKey);
        if (pending?.content) {
          const replayed = await replayPendingSubmissionRef.current?.(pending, generation);
          if (replayed?.adopted) return replayed.session;
          if (sessionGenerationRef.current !== generation) return null;
          if (hasPlaceholder(pendingKey)) {
            // No session came out of the replay (retryable failure, eviction
            // declined): stay on the placeholder the user chose. The
            // submission is still pending; the next send retries the same key.
            settlePlaceholder();
            return null;
          }
        }
      }
      console.log(`[AgentSession] Starting REST call: projectId=${projectId}, branch=${branch}, sessionId=${explicitSessionId ?? "latest"}, agentType=${agentType}, generation=${generation}`);
      let newSession: AgentSession | null;
      let initialMessages: AgentMessage[];
      let historyWindow: SessionHistoryWindow | undefined;
      if (explicitSessionId) {
        // The head only validates the cached snapshot; if it fails, fall
        // through to a full window fetch instead of failing the open.
        // Opened from a content-search hit the cache does not hold: the
        // first and only history request reaches back to the hit's turn, so
        // the transcript lands contiguous from there to the latest entry
        // (one worker read, not five turns and then a second fill).
        const reveal = peekReveal(explicitSessionId);
        const revealMissingFromCache = reveal !== null
          && !cached?.history.entries.some((entry) => entry.entryIndex === reveal.entryIndex);
        const head = cached && !revealMissingFromCache ? await getHistoryHead(explicitSessionId).catch(() => null) : null;
        const cacheIsCurrent = cached && head
          && head.status === "stopped"
          && head.historyEpoch === cached.history.historyEpoch
          && head.lastTurnEndEntryIndex === cached.history.lastTurnEndEntryIndex;
        if (cacheIsCurrent) {
          historyWindow = { ...cached.history, status: head.status, latestEntryIndex: head.latestEntryIndex };
        } else if (reveal) {
          // A stale cache is replaced anyway: fetch from the hit's turn
          // rather than the latest turns plus a second fill. A failed
          // (e.g. very large) reach-back still opens the session normally;
          // the reveal then reports the target as missing.
          historyWindow = await getHistoryWindow(explicitSessionId, null, reveal.entryIndex)
            .catch(() => getLatestHistoryWindow(explicitSessionId));
        } else {
          historyWindow = await getLatestHistoryWindow(explicitSessionId);
        }
        newSession = historyWindow.session ?? cached?.session ?? null;
        initialMessages = historyWindow.entries.map((entry) => entry.message);
      } else if (cached) {
        // Workspace navigation normally omits ?session=. Reuse the warm
        // latest-session snapshot after the same lightweight sealed-head
        // validation used by explicit history navigation. If it changed (or
        // vanished), fall back to resolving the branch's latest session.
        // The cached handle may have expired; the branch lookup below is the
        // authoritative way to discover its current latest session.
        const head: SessionHistoryHead | null = await getHistoryHead(cached.session.id).catch(() => null);
        const cacheIsCurrent = head
          && head.status === "stopped"
          && head.historyEpoch === cached.history.historyEpoch
          && head.lastTurnEndEntryIndex === cached.history.lastTurnEndEntryIndex;
        if (cacheIsCurrent) {
          historyWindow = { ...cached.history, status: head.status, latestEntryIndex: head.latestEntryIndex };
          newSession = { ...cached.session, status: head.status };
          initialMessages = historyWindow.entries.map((entry) => entry.message);
        } else {
          const loaded = await loadExistingSession(projectId, branch, permissionMode, agentType);
          newSession = loaded.session;
          initialMessages = loaded.messages;
          historyWindow = loaded.historyWindow;
        }
      } else {
        const loaded = await loadExistingSession(projectId, branch, permissionMode, agentType);
        newSession = loaded.session;
        initialMessages = loaded.messages;
        historyWindow = loaded.historyWindow;
      }

      // If branch/project changed while the API call was in flight, discard the result
      if (sessionGenerationRef.current !== generation) {
        console.log("[AgentSession] Discarding stale session response (generation mismatch)");
        return null;
      }

      // No existing session for this (projectId, branch) — surface the empty
      // placeholder. A real session is created on first user message via
      // ensureSession() / POST /agent-sessions/new.
      if (!newSession) {
        settlePlaceholder();
        return null;
      }

      console.log(
        `[AgentSession] REST response: sessionId=${newSession.id}, msgCount=${initialMessages?.length ?? 0}, ` +
        `status=${newSession.status}, explicitSessionIdRequested=${explicitSessionId ?? "<null>"}, ` +
        `window=[${historyWindow?.entries[0]?.entryIndex ?? "-"}..${historyWindow?.latestEntryIndex ?? "-"}], ` +
        `streamTail=${denseEntries(containerRef.current).at(-1)?.entryIndex ?? "-"}`,
      );

      // Cache the session for future workspace switches (cache under both the explicit id key and the latest key)
      const normalizedHistory: SessionHistoryWindow = historyWindow ? {
        ...historyWindow,
        status: newSession.status,
        session: newSession,
      } : {
        historyEpoch: 0,
        latestEntryIndex: initialMessages.length > 0 ? initialMessages.length - 1 : null,
        lastTurnEndEntryIndex: initialMessages.reduce<number | null>(
          (last, message, index) => message.type === "turn_end" ? index : last,
          null,
        ),
        entries: initialMessages.map((message, entryIndex) => ({ entryIndex, message })),
        previousCursor: null,
        hasMore: false,
        status: newSession.status,
        session: newSession,
      };
      // Reconcile against whatever the stream already applied BEFORE anything is
      // committed, so `messages`, `containerRef`, `historyRef` and the snapshot
      // cache cannot disagree about the tail (a regressed `historyRef` would hand
      // the next reconnect a cursor below what is on screen, and the next warm
      // preview a snapshot missing the same entries).
      const sameConversation = containerRef.current.sessionId === newSession.id
        && historyRef.current?.historyEpoch === normalizedHistory.historyEpoch;
      const committed = commitWindowOverLiveTail(normalizedHistory, containerRef.current, sameConversation);
      if (committed !== normalizedHistory) {
        console.warn(
          `[AgentSession] Stale history window for ${newSession.id}: window ends at ` +
          `${normalizedHistory.latestEntryIndex}, stream already at ${committed.latestEntryIndex} — keeping live tail`,
        );
      }
      cacheSessionSnapshot(projectId, branch, explicitSessionId, newSession, committed);

      setSession(newSession);
      sessionRef.current = newSession;
      historyRef.current = committed;
      setHasEarlierHistory(committed.hasMore);
      setStatus(newSession.status);

      // Pre-populate the bounded REST window; WebSocket replay only reconciles
      // the active tail after its sealed boundary.
      if (committed.entries.length > 0) {
        setMessages(committed.entries.map((entry) => entry.message));
        containerRef.current = { sessionId: newSession.id, entries: entriesRecord(committed.entries), status: newSession.status };
      }
      setIsInitialized(true);

      // Connect WebSocket for the active tail and subsequent live patches.
      connectWebSocket(newSession.id);

      // Notify caller that session has started (e.g. to refetch workspace statuses)
      onSessionStartedRef.current?.(newSession);

      // Return session for immediate use (avoids React state timing issues)
      return newSession;
    } catch (e) {
      // Always log the error, even if the request was invalidated
      console.error("[AgentSession] startSession error:", e);

      // Don't set error if the request was invalidated by a branch switch
      if (sessionGenerationRef.current !== generation) {
        console.log("[AgentSession] Discarding error (generation mismatch)");
        return null;
      }

      const errorMsg = e instanceof Error ? e.message : "Failed to start session";
      setError(errorMsg);
      lastStartFailedRef.current = true;
      offlineRemoteIdRef.current = e instanceof WorkerOfflineError ? e.remoteServerId : null;
      // The online event may have fired before this response landed.
      if (e instanceof WorkerOfflineError && !offlineRecheckSpentRef.current) {
        offlineRecheckSpentRef.current = true;
        void recheckOfflineRemoteRef.current();
      }
      return null;
    } finally {
      if (startOwnerRef.current === startOwner) startingRef.current = false;
      // Only clear loading if this is still the current generation
      if (sessionGenerationRef.current === generation) {
        setIsLoading(false);
        setIsCachePreview(false);
        cachePreviewRef.current = false;
      }
    }
  }, [projectId, branch, agentMode, agentType, explicitSessionId, connectWebSocket]);

  // Send user message - optionally accepts sessionId for immediate use after session creation
  const sendMessage = useCallback(
    async (
      content: string | ContentPart[],
      sessionId?: string,
      /** Cross-remote machines the composer is showing; applied before delivery. */
      grantedRemoteIds?: string[],
    ): Promise<boolean> => {
      const targetSessionId = sessionId || session?.id;
      if (!targetSessionId) {
        console.warn("[AgentSession] sendMessage: no session ID available (sessionId param:", sessionId, ", session?.id:", session?.id, ")");
        return false;
      }
      // Validate: non-empty string or non-empty array
      if (typeof content === "string" && !content.trim()) return false;
      if (Array.isArray(content) && content.length === 0) return false;

      console.log(`[AgentSession] sendMessage: targetSessionId=${targetSessionId}, source=${sessionId ? 'explicit' : 'state'}`);
      // The hook may be reused for another workspace while the POST is in
      // flight; its outcome must not touch that workspace's state.
      const origin = workspaceIdentityRef.current;
      const isOriginCurrent = () => {
        const current = workspaceIdentityRef.current;
        return !!origin && !!current && sameAgentWorkspace(origin, current);
      };
      try {
        // Don't dispatch a message under the old permissions while a switch
        // is waiting on auth or another request. A failed switch keeps the draft.
        const switching = modeSwitches.current.get(targetSessionId);
        if (switching && !(await switching.done)) return false;
        // Send via REST API (more reliable than WebSocket for important actions)
        const trimmed = typeof content === "string" ? content.trim() : content;
        await sendMessageToSession(targetSessionId, trimmed, grantedRemoteIds);
        // A delivered message supersedes an earlier send failure; otherwise
        // the banner outlives the retry until the socket happens to reconnect.
        if (isOriginCurrent()) setError(null);
        return true;
      } catch (e) {
        const errorMsg = e instanceof Error ? e.message : "Failed to send message";
        console.error("[AgentSession] Failed to send message:", errorMsg);

        // If 404, the session is gone — invalidate cache and clear state for auto-recovery
        if (errorMsg.includes("[404]")) {
          if (projectId) {
            sessionCache.delete(getCacheKey(projectId, branch, explicitSessionId));
            if (session?.id) sessionCache.delete(getCacheKey(projectId, branch, session.id));
          }
          if (isOriginCurrent()) {
            setSession(null);
            setStatus("stopped");
            setIsInitialized(false);
            shouldAutoStartRef.current = true;
          }
        }

        if (isOriginCurrent()) setError(errorMsg);
        toast.error("Failed to send message", { description: errorMsg });
        return false;
      }
    },
    [session?.id, projectId, branch, explicitSessionId]
  );

  // First-send delivery can finish after this hook has been reused for a
  // different workspace. Target the created session explicitly and guard all
  // UI/cache error handling by the captured origin identity.
  const sendEnsuredMessage = useCallback(async (
    ensured: EnsuredAgentSession,
    content: string | ContentPart[],
  ): Promise<boolean> => {
    try {
      const trimmed = typeof content === "string" ? content.trim() : content;
      await sendMessageToSession(ensured.session.id, trimmed);
      const currentIdentity = workspaceIdentityRef.current;
      if (currentIdentity && sameAgentWorkspace(ensured.origin, currentIdentity)) setError(null);
      return true;
    } catch (e) {
      const errorMsg = e instanceof Error ? e.message : "Failed to send message";
      console.error(`[AgentSession] Failed first-send for ${ensured.session.id}:`, errorMsg);

      const currentIdentity = workspaceIdentityRef.current;
      if (!currentIdentity || !sameAgentWorkspace(ensured.origin, currentIdentity)) return false;

      if (errorMsg.includes("[404]")) {
        deleteCachedSessionSnapshot(
          ensured.origin.projectId,
          ensured.origin.branch,
          ensured.origin.explicitSessionId,
          ensured.session.id,
        );
        if (sessionRef.current?.id === ensured.session.id) {
          setSession(null);
          sessionRef.current = null;
          historyRef.current = null;
          setStatus("stopped");
          setIsInitialized(false);
          shouldAutoStartRef.current = true;
        }
      }
      setError(errorMsg);
      toast.error("Failed to send message", { description: errorMsg });
      return false;
    }
  }, []);

  // Compensating action for preprocessing failures after /new succeeded. The
  // server deletes only while the session is still entry-less and serializes
  // this check with /message, so a concurrent first-send cannot be destroyed.
  const discardEnsuredSessionIfEmpty = useCallback(async (
    ensured: EnsuredAgentSession,
  ): Promise<boolean> => {
    let discarded: boolean;
    try {
      discarded = await discardEmptySessionApi(ensured.session.id);
    } catch (e) {
      console.error(`[AgentSession] Failed to discard empty session ${ensured.session.id}:`, e);
      return false;
    }
    if (!discarded) return false;

    deleteCachedSessionSnapshot(
      ensured.origin.projectId,
      ensured.origin.branch,
      ensured.origin.explicitSessionId,
      ensured.session.id,
    );
    const originKey = workspaceKey(
      ensured.origin.projectId,
      ensured.origin.branch,
      ensured.origin.agentMode,
    );
    if (latestCreatedSessionByWorkspaceRef.current.get(originKey) === ensured.session.id) {
      latestCreatedSessionByWorkspaceRef.current.delete(originKey);
      addPlaceholder(originKey);
    }

    const currentIdentity = workspaceIdentityRef.current;
    if (currentIdentity
      && sameAgentWorkspace(ensured.origin, currentIdentity)
      && sessionRef.current?.id === ensured.session.id) {
      if (wsSessionIdRef.current === ensured.session.id) {
        wsRef.current?.close(1000, "discard-empty-session");
        wsRef.current = null;
        wsSessionIdRef.current = null;
      }
      // Not inside the branch above: a connect can be mid token hop, which
      // owns no socket yet. Leaving the claim standing lets its continuation
      // subscribe to a session this view has already dropped.
      desiredSessionIdRef.current = null;
      setSession(null);
      sessionRef.current = null;
      historyRef.current = null;
      setStatus("stopped");
      setIsInitialized(true);
      setMessages([]);
      containerRef.current = { sessionId: null, entries: {}, status: "stopped" };
    }
    return true;
  }, []);

  const uploadPaste = useCallback(
    async (content: string, sessionId?: string): Promise<UploadedPaste> => {
      const targetSessionId = sessionId || session?.id;
      if (!targetSessionId) {
        throw new Error("No session id available for paste upload");
      }
      return uploadPasteToSession(targetSessionId, content);
    },
    [session?.id]
  );

  const uploadAttachment = useCallback(
    async (
      file: AttachmentUploadInput,
      sessionId?: string,
      onProgress?: (fraction: number) => void
    ): Promise<UploadedAttachment> => {
      const targetSessionId = sessionId || session?.id;
      if (!targetSessionId) {
        throw new Error("No session id available for attachment upload");
      }
      return uploadAttachmentToSession(targetSessionId, file, onProgress);
    },
    [session?.id]
  );

  // Stop session - sends stop signal to the running agent process
  const stopSession = useCallback(async () => {
    if (!session?.id) return;
    try {
      await stopSessionApi(session.id);
      // Status update will come via WebSocket patches
    } catch (e) {
      const errorMsg = e instanceof Error ? e.message : "Failed to stop session";
      console.error("[AgentSession] Failed to stop session:", e);
      toast.error("Failed to stop session");
    }
  }, [session?.id]);

  /**
   * Restart the current session, optionally switching to a different agent type.
   *
   * NOTE: In the multi-session-per-workspace world this is NOT the general
   * "new conversation" path — use `startNewConversation` for that, which creates
   * a new sessionId so the old conversation survives as history.
   *
   * This is now narrowed to the agent-type dropdown: it keeps the same
   * sessionId but stops the existing process, clears its entries, and respawns
   * under the new agent type. DESTRUCTIVE — wipes the conversation. The agent
   * switcher no longer uses this; it calls switchAgentType, which preserves
   * history. Kept for programmatic full-reset use cases.
   */
  const restartSession = useCallback(async (agentType?: AgentType) => {
    if (!session?.id) return;

    // Invalidate cache — session will get new state after restart
    if (projectId) {
      sessionCache.delete(getCacheKey(projectId, branch, explicitSessionId));
      sessionCache.delete(getCacheKey(projectId, branch, session.id));
    }

    setIsLoading(true);
    setError(null);

    try {
      await restartSessionApi(session.id, agentType);
      // Update local session state with new agent type
      if (agentType) {
        setSession((prev) => prev ? { ...prev, agentType } : null);
      }
      // The WebSocket will receive the clearAll patch and status update
    } catch (e) {
      const errorMsg = e instanceof Error ? e.message : "Failed to restart session";
      setError(errorMsg);
      console.error("[AgentSession] Failed to restart session:", e);
    } finally {
      setIsLoading(false);
    }
  }, [session?.id, projectId, branch, explicitSessionId]);

  // Switch coding agent (preserves conversation history — the session goes
  // dormant server-side and the next message wakes it under the new agent
  // with a full context replay). Returns null on success, an error message
  // on failure (e.g. 409 while a turn is running).
  const switchAgentType = useCallback(async (agentType: AgentType): Promise<string | null> => {
    if (!session?.id) return "No active session";

    setError(null);

    try {
      await switchAgentTypeApi(session.id, agentType);
      // Update session locally and cache — history is preserved. The server
      // clears the model on an agent switch (a model name is agent-specific,
      // e.g. "opus" is meaningless to Codex), so mirror that here too.
      setSession((prev) => {
        if (!prev) return prev;
        const updated = { ...prev, agentType, model: null };
        if (projectId) {
          updateCachedSessionMetadata(projectId, branch, explicitSessionId, updated);
        }
        return updated;
      });
      return null;
    } catch (e) {
      const errorMsg = e instanceof Error ? e.message : "Failed to switch agent";
      console.error("[AgentSession] Failed to switch agent:", e);
      return errorMsg;
    }
  }, [session?.id, projectId, branch, explicitSessionId]);

  // Change the model of the existing session. The server applies it to the
  // next process the session spawns (retiring an idle one if there is any), so
  // history is preserved. Returns null on success, an error message on failure
  // (e.g. 409 while a turn is running).
  const setModel = useCallback(async (model: string | null): Promise<string | null> => {
    const targetSessionId = session?.id;
    if (!targetSessionId) return "No active session";

    setError(null);

    // One request at a time, in the order the user picked. Firing them
    // concurrently would let the server apply them in either order and let an
    // older reply land last, so the chip could settle on a model the user
    // replaced. A failed change still releases the queue.
    const run = modelChangeChain.current.then(() => setModelApi(targetSessionId, model));
    modelChangeChain.current = run.then(
      () => undefined,
      () => undefined,
    );

    try {
      const stored = await run;
      setSession((prev) => {
        // The reply belongs to the session it was sent for. While it was in
        // flight the user may have switched workspace or conversation, and
        // writing here would stamp one session's model onto another — and
        // cache it under the keys this closure captured, which by then name a
        // different workspace.
        if (!prev || prev.id !== targetSessionId) return prev;
        const updated = { ...prev, model: stored };
        if (projectId) {
          updateCachedSessionMetadata(projectId, branch, explicitSessionId, updated);
        }
        return updated;
      });
      return null;
    } catch (e) {
      const errorMsg = e instanceof Error ? e.message : "Failed to set model";
      console.error("[AgentSession] Failed to set model:", e);
      return errorMsg;
    }
  }, [session?.id, projectId, branch, explicitSessionId]);

  const confirmMode = useCallback((id: string, mode: "plan" | "edit") => {
    setSession((prev) => {
      if (prev?.id !== id) return prev;
      const updated = { ...prev, permissionMode: mode };
      if (projectId) updateCachedSessionMetadata(projectId, branch, explicitSessionId, updated);
      return updated;
    });
  }, [projectId, branch, explicitSessionId]);

  // One request at a time per session. Replace any unsent choice, even when
  // it is a return to the original mode while the first request is in flight.
  const switchMode = useCallback((mode: "plan" | "edit", interaction: ModeInteraction) => {
    if (!session) return;
    const id = session.id;
    const switches = modeSwitches.current;
    const pending = switches.get(id);
    if (mode === (pending?.mode ?? session.permissionMode ?? "edit")) return pending?.done;

    const applyChoices = async (choice: ModeChoice): Promise<boolean> => {
      setError(null);
      try {
        for (;;) {
          try {
            await switchModeApi(id, choice);
            confirmMode(id, choice.mode);
            const latest = switches.get(id)!;
            if (latest.mode === choice.mode) return true;
            choice = latest;
          } catch (error) {
            // A lost response doesn't tell us whether the worker committed.
            // Explicitly request a newer selection even if it matches the old mode.
            const latest = switches.get(id)!;
            if (latest.interaction !== choice.interaction) {
              choice = latest;
              continue;
            }
            if (sessionRef.current?.id === id) {
              setError(error instanceof Error ? error.message : "Failed to switch mode");
            }
            return false;
          }
        }
      } finally {
        switches.delete(id);
        setPendingModes(new Map(switches));
      }
    };

    const done = pending?.done ?? applyChoices({ mode, interaction });
    switches.set(id, { mode, interaction, done });
    setPendingModes(new Map(switches));
    return done;
  }, [session, confirmMode]);

  // Accept plan and restart in edit mode
  const acceptPlan = useCallback(async (planContent: string) => {
    if (!session?.id) return;

    setError(null);

    try {
      await acceptPlanApi(session.id, planContent);
      confirmMode(session.id, "edit");
    } catch (e) {
      const errorMsg = e instanceof Error ? e.message : "Failed to accept plan";
      if (sessionRef.current?.id === session.id) setError(errorMsg);
      console.error("[AgentSession] Failed to accept plan:", e);
      throw e;
    }
  }, [session?.id, confirmMode]);

  // Reset to an empty conversation placeholder. It does NOT stop the prior
  // resident process and does NOT create a new session in the database — that
  // happens on first user message via ensureSession(). Returns null because
  // there's no sessionId to surface yet.
  const startNewConversation = useCallback(async (): Promise<null> => {
    if (!projectId) return null;
    if (session?.id) sessionCache.delete(getCacheKey(projectId, branch, session.id));
    sessionCache.delete(getCacheKey(projectId, branch, explicitSessionId));
    // Tear down the old session's WebSocket and any pending reconnect timer
    // before clearing UI state. Otherwise the subscribe-replay path can
    // re-populate `messages` with the prior session's history (now ending
    // with "Session stopped by user.") while `session` stays null — leaving
    // a "New Session" header above a fully restored old conversation.
    if (wsRef.current) {
      wsRef.current.close(1000, "new-conversation");
      wsRef.current = null;
      wsSessionIdRef.current = null;
    }
    // Outside the branch: `connectWebSocket` retires the old socket before its
    // token hop, so "a connect is pending and no socket exists" is the normal
    // state here, and it is exactly the one that must be revoked.
    desiredSessionIdRef.current = null;
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }
    if (stabilityTimeoutRef.current) {
      clearTimeout(stabilityTimeoutRef.current);
      stabilityTimeoutRef.current = null;
    }
    finishedRef.current = false;
    isReplayingRef.current = false;
    // The user left the session that failed to load; don't reopen it later.
    offlineRemoteIdRef.current = null;
    setIsConnected(false);
    // Clear local UI state to the empty placeholder.
    setSession(null);
    setStatus("stopped");
    setIsInitialized(true);
    setError(null);
    setRemoteStatus(null);
    // The placeholder opens no socket, so nothing would ever correct a stale
    // bar left over from the session we just detached from.
    setBackgroundTasks({ tasks: [], turnParked: false, parkDeadlineAt: null, canStopTasks: false });
    setMessages([]);
    containerRef.current = { sessionId: null, entries: {}, status: "stopped" };
    historyRef.current = null;
    setHasEarlierHistory(false);
    // Mark this workspace as "in placeholder mode" so auto-start skips it,
    // and so switching away and back (or refreshing) preserves the empty
    // placeholder. Cleared when the user picks a session from history or
    // sends the first message.
    addPlaceholder(workspaceKey(projectId, branch, agentMode));
    return null;
  }, [projectId, branch, agentMode, session?.id, explicitSessionId]);

  // Pending resident-limit eviction question, lifted out of ensureSession so
  // the component layer can render a styled confirm dialog instead of
  // window.confirm. `resolve` is the suspended ensureSession continuation:
  // resolve(true) evicts the least recently active session and retries,
  // resolve(false) aborts the send. Mirrored into a ref so the workspace-reset
  // effect and unmount cleanup can cancel it without listing it as a dep.
  interface ResidentLimitPromptState {
    maxResidentAgentProcesses: number;
    runningSessions: RunningResidentSession[];
    resolve: (evict: boolean) => void;
  }
  const [residentLimitPrompt, setResidentLimitPrompt] =
    useState<ResidentLimitPromptState | null>(null);
  const residentLimitPromptRef = useRef<ResidentLimitPromptState | null>(null);

  // Resume a suspended ensureSession with "No" — called on workspace switch
  // and unmount so an unanswered dialog can never strand its caller.
  const cancelResidentLimitPrompt = useCallback(() => {
    residentLimitPromptRef.current?.resolve(false);
    residentLimitPromptRef.current = null;
    setResidentLimitPrompt(null);
  }, []);

  // Single-flight guard for ensureSession: first-sends can race (imperative
  // submitMessage from page.tsx vs the form submit), and two concurrent
  // creates hitting the resident limit would each open an eviction prompt —
  // the second overwriting the first's resolver and stranding that caller.
  // Concurrent callers of the same workspace generation *and* model share one
  // promise; a different model must not be collapsed into an in-flight call
  // for another model. Keyed by `${generation}:${modelKey}` in a Map (not a
  // single-slot ref) so two different-model calls racing in the same
  // generation each get their own in-flight entry instead of the second's
  // assignment clobbering the first's — which would otherwise let a third,
  // same-model-as-first call slip past the guard and fire a duplicate create.
  const ensureSessionInFlightRef = useRef<Map<string, Promise<EnsuredAgentSession | null>>>(new Map());
  const latestCreatedSessionByWorkspaceRef = useRef<Map<string, string>>(new Map());

  // ===================================================================
  // Prepared-session lifecycle first send (design §10.1)
  //
  // `startConversation` (text-only) and `prepareConversation` →
  // `activateConversation` (paste/upload) replace the create-then-send
  // `ensureSession` + `sendEnsuredMessage` pair. The submission is persisted
  // under a stable operation key BEFORE any request, so a refresh, a lost
  // response, a resident-limit retry or an explicit resend replays the same
  // key — and the session is cached/connected/selected only once the server
  // reports it real (activated / replayed / uncertain).
  // ===================================================================

/** Suspend on the eviction dialog; false = declined or workspace switched. */
  const promptForEviction = useCallback(async (
    data: { maxResidentAgentProcesses?: number; runningSessions?: RunningResidentSession[] },
    generation: number,
  ): Promise<boolean> => {
    let resolvePrompt!: (evict: boolean) => void;
    const answer = new Promise<boolean>((resolve) => { resolvePrompt = resolve; });
    const prompt: ResidentLimitPromptState = {
      maxResidentAgentProcesses: data.maxResidentAgentProcesses ?? 0,
      runningSessions: data.runningSessions ?? [],
      resolve: resolvePrompt,
    };
    residentLimitPromptRef.current = prompt;
    setResidentLimitPrompt(prompt);
    const confirmed = await answer;
    if (residentLimitPromptRef.current === prompt) residentLimitPromptRef.current = null;
    setResidentLimitPrompt((cur) => (cur === prompt ? null : cur));
    if (sessionGenerationRef.current !== generation) return false;
    return confirmed;
  }, []);

  /**
   * A create/activate is adopted on workspace identity, not on what the view
   * currently shows — and the two diverge: "New Conversation" clears the
   * buffer, but while the create is in flight the workspace can re-resolve the
   * URL's `?session=` and repaint the PREVIOUS session's transcript. Adopting
   * on top of that buffer renders the old conversation under the new id, and
   * `persistCurrentSnapshot` then copies its tail into the new session's
   * history and reconnect cursor, so a reconnect asks for `?after=<old tail>`
   * and the real entries are never replayed.
   *
   * `openSocket` would reach the same conclusion, but only after its token
   * hop; handing the buffer over here keeps the wrong transcript off screen in
   * the meantime.
   */
  const discardEntriesOfOtherSession = useCallback((newSession: AgentSession) => {
    if (containerRef.current.sessionId === newSession.id) return;
    console.log(
      `[AgentSession] Adopting ${newSession.id} over ${containerRef.current.sessionId} — dropping its entries`,
    );
    setMessages([]);
    containerRef.current = { sessionId: newSession.id, entries: {}, status: newSession.status };
    setHasEarlierHistory(false);
  }, []);

  /** The moment a session is real: cache, mark the workspace, and adopt into the live view if still displayed. */
  const adoptActivatedSession = useCallback((
    data: LifecycleResponse,
    origin: AgentWorkspaceIdentity,
    onCreated?: FirstSendCreatedCallback,
  ): EnsuredAgentSession => {
    const summary = data.session!;
    const newSession: AgentSession = {
      id: summary.id,
      projectId: summary.projectId,
      branch: summary.branch,
      status: summary.status as AgentSessionStatus,
      permissionMode: (summary.permissionMode ?? "edit") as "plan" | "edit",
      agentType: (summary.agentType ?? DEFAULT_AGENT_TYPE) as AgentType,
      model: summary.model ?? null,
      processAlive: summary.processAlive ?? true,
    };
    const history = emptyHistory(newSession);
    cacheSessionSnapshot(origin.projectId, origin.branch, origin.explicitSessionId, newSession, history);
    const originKey = workspaceKey(origin.projectId, origin.branch, origin.agentMode);
    removePlaceholder(originKey);
    latestCreatedSessionByWorkspaceRef.current.set(originKey, newSession.id);
    // Before setSession: whatever the sender keys by session id (the composer's
    // chips) must already sit under the new id when React first renders it,
    // or the chips blink out for the frames until the sender's await resumes.
    try {
      onCreated?.(newSession.id);
    } catch (callbackError) {
      console.error(`[AgentSession] onCreated failed for ${newSession.id}:`, callbackError);
    }

    const currentIdentity = workspaceIdentityRef.current;
    const adopted = currentIdentity !== null && sameAgentWorkspace(origin, currentIdentity);
    if (adopted) {
      // Newer authoritative state than any in-flight latest-session lookup.
      sessionGenerationRef.current += 1;
      setIsLoading(false);
      discardEntriesOfOtherSession(newSession);
      setSession(newSession);
      sessionRef.current = newSession;
      historyRef.current = history;
      setStatus(newSession.status);
      setIsInitialized(true);
      try {
        connectWebSocket(newSession.id);
      } catch (connectionError) {
        console.error(`[AgentSession] Failed to connect activated session ${newSession.id}:`, connectionError);
      }
      try {
        onSessionStartedRef.current?.(newSession);
      } catch (callbackError) {
        console.error(`[AgentSession] onSessionStarted failed for ${newSession.id}:`, callbackError);
      }
      if (data.kind === "uncertain") {
        toast.warning("First message delivery could not be confirmed", {
          description: "The session exists, but the agent may not have received your message. Check the conversation before resending.",
        });
      }
    } else {
      console.log(`[AgentSession] Activated session ${newSession.id} for a background workspace; not adopting it into the current view`);
    }
    return { session: newSession, origin, adopted };
  }, [connectWebSocket, discardEntriesOfOtherSession]);

  const IN_PROGRESS_RETRY_MS = 1000;
  const IN_PROGRESS_MAX_RETRIES = 15;

  /**
   * Drive one first-send operation to a terminal outcome. `call(force)` is
   * the request (start or activate) under the submission's stable key; the
   * loop handles the eviction prompt (same key, `force: true`), another
   * holder's lease (202 → poll), and decides whether the persisted
   * submission survives for a retry (transport / retryable) or is cleared
   * (real session, or a terminal refusal).
   */
  const runFirstSend = useCallback(async (
    origin: AgentWorkspaceIdentity,
    generation: number,
    pending: PendingSubmission,
    call: (force: boolean) => Promise<LifecycleResponse>,
    onCreated?: FirstSendCreatedCallback,
  ): Promise<EnsuredAgentSession | null> => {
    let force = false;
    let waits = 0;
    let current = pending;
    for (;;) {
      let data: LifecycleResponse;
      try {
        data = await call(force);
      } catch (e) {
        // Transport failure: the outcome is unknown, the key is still good.
        // Keep the submission so a retry (or a refresh) replays it.
        const msg = e instanceof Error ? e.message : "Failed to start session";
        console.error(`[AgentSession] first send transport failure for ${pending.operationId}:`, msg);
        if (sessionGenerationRef.current === generation) {
          setError(msg);
          toast.error("Failed to send message", { description: `${msg}. Sending again will retry the same request.` });
        }
        return null;
      }
      if (lifecycleSessionReady(data.kind) && data.session) {
        clearPendingSubmission(current.workspaceKey, current.operationId);
        return adoptActivatedSession(data, origin, onCreated);
      }
      if (sessionGenerationRef.current !== generation) return null;
      // A refusal that still created the identity (resident_limit, in_progress)
      // names it. Remember it: the next attempt then activates that same row,
      // and — because the create body is ignored on replay — grant edits made
      // in between have a session id to be saved against.
      if (!current.sessionId && data.lifecycle?.sessionId) {
        current = { ...current, sessionId: data.lifecycle.sessionId };
        writePendingSubmission(current);
      }
      switch (data.kind) {
        case "resident_limit": {
          const evict = await promptForEviction(data, generation);
          if (!evict) return null; // submission kept: the user may retry
          force = true;
          continue;
        }
        case "in_progress": {
          if (waits++ >= IN_PROGRESS_MAX_RETRIES) {
            setError("Activation is still in progress; try again in a moment");
            return null;
          }
          await new Promise<void>((resolve) => setTimeout(resolve, IN_PROGRESS_RETRY_MS));
          if (sessionGenerationRef.current !== generation) return null;
          continue;
        }
        case "retryable_failure":
        case "remote_unreachable": {
          const msg = data.error ?? `Failed to start session (${data.kind})`;
          setError(msg);
          toast.error("Failed to send message", { description: `${msg}. Sending again will retry the same request.` });
          return null;
        }
        default: {
          // expired / conflicts / not_found / permanent failures: this key is
          // finished. Clear it so the next send starts a fresh operation.
          clearPendingSubmission(current.workspaceKey, current.operationId);
          const msg = data.error ?? `Failed to start session (${data.kind})`;
          setError(msg);
          toast.error("Failed to send message", { description: msg });
          return null;
        }
      }
    }
  }, [adoptActivatedSession, promptForEviction]);

  // Single-flight per workspace: the imperative submitMessage (page.tsx) and
  // the form submit can race on the same placeholder. The second caller waits
  // for the first's session and delivers its own content there as a normal
  // message instead of opening a second conversation.
  const firstSendInFlightRef = useRef<Map<string, Promise<EnsuredAgentSession | null>>>(new Map());

  const currentOrigin = useCallback((): { origin: AgentWorkspaceIdentity; key: string } | null => {
    if (!projectId) return null;
    const origin = createAgentWorkspaceIdentity(projectId, branch, agentMode, explicitSessionId)!;
    return { origin, key: workspaceKey(origin.projectId, origin.branch, origin.agentMode) };
  }, [projectId, branch, agentMode, explicitSessionId]);

  /** Text-only first send: one `start` round trip under a stable key. */
  const startConversation = useCallback((
    content: string | ContentPart[],
    permissionMode?: "plan" | "edit",
    model?: string | null,
    /** Composer draft grants; they land inside `start`'s prepare, before the instruction is delivered. */
    grantedRemoteIds?: string[],
    onCreated?: FirstSendCreatedCallback,
    /**
     * The agent to start, when the caller settled it after this render (the
     * user's default arriving mid-send); otherwise the hook's own agentType.
     */
    startAgentType?: AgentType,
  ): Promise<EnsuredAgentSession | null> => {
    const ctx = currentOrigin();
    if (!ctx) return Promise.resolve(null);
    if (session) return Promise.resolve({ session, origin: ctx.origin, adopted: true });
    // The linked session exists; it just could not be read while its worker
    // is offline. A send now is not a first message for a new session — it
    // would leave a pending start behind that a later unpinned visit replays
    // after the user has resent into the linked session. Refuse (the caller
    // restores the draft) and keep the offline banner; the session reloads
    // when the worker returns. The same holds while the linked session is
    // still loading (first open, or the reload after the worker returns).
    if (explicitSessionIdRef.current && (offlineRemoteIdRef.current || startingRef.current)) {
      return Promise.resolve(null);
    }
    const { origin, key } = ctx;
    const generation = sessionGenerationRef.current;

    const inFlight = firstSendInFlightRef.current.get(key);
    if (inFlight) {
      return inFlight.then(async (first) => {
        if (!first) return null;
        await sendMessage(content, first.session.id);
        return first;
      });
    }

    const run = async (): Promise<EnsuredAgentSession | null> => {
      setIsLoading(true);
      setError(null);
      try {
        // An explicit resend of the same content continues the same
        // operation; anything else is a new one, and the one it replaces is
        // cancelled so its pending identity does not wait for its TTL.
        const existing = readPendingSubmission(key);
        const retrying = existing !== null && sameSubmissionContent(existing.content, content);
        // On a retry the draft the user can see now wins over the one the
        // first attempt carried. The server ignores it when it replays an
        // operation it already knows — so a stale client cannot resurrect a
        // revoked machine — and honours it when the key really is new.
        const pending: PendingSubmission = retrying
          ? { ...existing!, content, grantedRemoteIds: grantedRemoteIds ?? existing!.grantedRemoteIds }
          : {
            workspaceKey: key, projectId: origin.projectId, branch: origin.branch, agentMode: origin.agentMode ?? "local",
            operationId: crypto.randomUUID(), sessionId: null, content, permissionMode, model: model ?? null,
            grantedRemoteIds, createdAt: Date.now(),
          };
        const replaced = writePendingSubmission(pending);
        if (replaced?.sessionId) void cancelPreparedAgentSession(replaced.sessionId).catch(() => undefined);

        return await runFirstSend(origin, generation, pending, (force) => pending.sessionId
          ? activateAgentSession(pending.sessionId, { activationKey: pending.operationId, instruction: content, force })
          : startAgentSession(origin.projectId, {
            operationId: pending.operationId, branch: origin.branch, permissionMode: pending.permissionMode ?? permissionMode,
            agentType: startAgentType ?? agentType, model: pending.model ?? model, instruction: content, force,
            grantedRemoteIds: pending.grantedRemoteIds ?? grantedRemoteIds,
          }), onCreated);
      } finally {
        if (firstSendInFlightRef.current.get(key) === promise) firstSendInFlightRef.current.delete(key);
        if (sessionGenerationRef.current === generation) setIsLoading(false);
      }
    };
    const promise = run();
    firstSendInFlightRef.current.set(key, promise);
    return promise;
  }, [session, currentOrigin, agentType, runFirstSend, sendMessage]);

  /** Paste/upload first send, step 1: an invisible identity to upload against. */
  const prepareConversation = useCallback(async (
    permissionMode?: "plan" | "edit",
    model?: string | null,
    /** Draft grants as they stand at pick time; the send re-writes them, since the user may tick more after. */
    grantedRemoteIds?: string[],
  ): Promise<PreparedConversation | null> => {
    const ctx = currentOrigin();
    if (!ctx) return null;
    const { origin, key } = ctx;
    const generation = sessionGenerationRef.current;
    setError(null);
    // A submission still in its prepare step (no content yet) is resumed
    // under the same key; a completed-but-unsent one is superseded.
    const existing = readPendingSubmission(key);
    let pending: PendingSubmission = existing && existing.content === null ? existing : {
      workspaceKey: key, projectId: origin.projectId, branch: origin.branch, agentMode: origin.agentMode ?? "local",
      operationId: crypto.randomUUID(), sessionId: null, content: null, permissionMode, model: model ?? null,
      grantedRemoteIds, createdAt: Date.now(),
    };
    const replaced = writePendingSubmission(pending);
    if (replaced?.sessionId) void cancelPreparedAgentSession(replaced.sessionId).catch(() => undefined);

    for (let attempt = 0; attempt < 2; attempt++) {
      let data: LifecycleResponse;
      try {
        data = await prepareAgentSession(origin.projectId, {
          operationId: pending.operationId, branch: origin.branch, permissionMode: pending.permissionMode ?? permissionMode,
          agentType, model: pending.model ?? model, purpose: "interactive_upload",
          grantedRemoteIds: pending.grantedRemoteIds ?? grantedRemoteIds,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Failed to prepare session";
        if (sessionGenerationRef.current === generation) { setError(msg); toast.error("Failed to send message", { description: msg }); }
        return null;
      }
      if (sessionGenerationRef.current !== generation) return null;
      if ((data.kind === "prepared" || data.kind === "replayed") && data.lifecycle) {
        pending = { ...pending, sessionId: data.lifecycle.sessionId };
        writePendingSubmission(pending);
        return { operationId: pending.operationId, sessionId: data.lifecycle.sessionId, origin, legacy: data.lifecycle.legacy === true };
      }
      if (data.kind === "expired") {
        // The resumed key had been cancelled meanwhile: start a fresh one.
        clearPendingSubmission(key, pending.operationId);
        pending = { ...pending, operationId: crypto.randomUUID(), sessionId: null };
        writePendingSubmission(pending);
        continue;
      }
      clearPendingSubmission(key, pending.operationId);
      const msg = data.error ?? `Failed to prepare session (${data.kind})`;
      setError(msg);
      toast.error("Failed to send message", { description: msg });
      return null;
    }
    return null;
  }, [currentOrigin, agentType]);

  /** Paste/upload first send, step 2: activate the prepared identity with the materialized content. */
  const activateConversation = useCallback((
    prepared: PreparedConversation,
    content: string | ContentPart[],
    /** The composer's declaration as of the send — the identity was prepared earlier. */
    grantedRemoteIds?: string[],
    onCreated?: FirstSendCreatedCallback,
  ): Promise<EnsuredAgentSession | null> => {
    const key = workspaceKey(prepared.origin.projectId, prepared.origin.branch, prepared.origin.agentMode);
    const generation = sessionGenerationRef.current;
    const existing = readPendingSubmission(key);
    // The declaration as of THIS send supersedes the one prepare stored: the
    // identity was minted when a file was picked, and the chips can have
    // changed since. Recorded on the submission so a replay — which has
    // nobody at the keyboard — activates under the same list.
    const pending: PendingSubmission = existing && existing.operationId === prepared.operationId
      ? { ...existing, sessionId: prepared.sessionId, content, grantedRemoteIds }
      : {
        workspaceKey: key, projectId: prepared.origin.projectId, branch: prepared.origin.branch,
        agentMode: prepared.origin.agentMode ?? "local", operationId: prepared.operationId,
        sessionId: prepared.sessionId, content, grantedRemoteIds, createdAt: Date.now(),
      };
    writePendingSubmission(pending);
    const run = async (): Promise<EnsuredAgentSession | null> => {
      setIsLoading(true);
      setError(null);
      try {
        return await runFirstSend(prepared.origin, generation, pending, (force) =>
          activateAgentSession(prepared.sessionId, {
            activationKey: prepared.operationId, instruction: content, force, grantedRemoteIds,
          }), onCreated);
      } finally {
        if (firstSendInFlightRef.current.get(key) === promise) firstSendInFlightRef.current.delete(key);
        if (sessionGenerationRef.current === generation) setIsLoading(false);
      }
    };
    const promise = run();
    firstSendInFlightRef.current.set(key, promise);
    return promise;
  }, [runFirstSend]);

  /** Preprocessing failed after prepare: tombstone the identity (idempotent) and forget the submission. */
  const cancelPreparedConversation = useCallback(async (prepared: PreparedConversation): Promise<void> => {
    const key = workspaceKey(prepared.origin.projectId, prepared.origin.branch, prepared.origin.agentMode);
    clearPendingSubmission(key, prepared.operationId);
    try {
      const result = await cancelPreparedAgentSession(prepared.sessionId);
      if (prepared.legacy && result.kind === "cancelled") {
        deleteCachedSessionSnapshot(prepared.origin.projectId, prepared.origin.branch, prepared.origin.explicitSessionId, prepared.sessionId);
      }
    } catch (e) {
      // The pending identity has a TTL; failing to cancel costs nothing visible.
      console.warn(`[AgentSession] cancel prepared session ${prepared.sessionId} failed:`, e);
    }
  }, []);

  // Replay entry point for startSession's "no session" branch (declared as a
  // ref: startSession is defined above these callbacks).
  const replayPendingSubmissionRef = useRef<((pending: PendingSubmission, generation: number) => Promise<EnsuredAgentSession | null>) | null>(null);
  replayPendingSubmissionRef.current = async (pending, generation) => {
    const origin = createAgentWorkspaceIdentity(pending.projectId, pending.branch, pending.agentMode, null)!;
    const content = pending.content!;
    console.log(`[AgentSession] Replaying pending first send ${pending.operationId} for ${pending.workspaceKey}`);
    // Both branches carry what the composer declared when this send was made:
    // a replay runs with nobody at the keyboard, so the submission is the only
    // record of it. An activation that failed before delivering has not
    // applied anything yet, so the retry is still free to get it right.
    return runFirstSend(origin, generation, pending, (force) => pending.sessionId
      ? activateAgentSession(pending.sessionId, {
        activationKey: pending.operationId, instruction: content, force,
        grantedRemoteIds: pending.grantedRemoteIds,
      })
      : startAgentSession(pending.projectId, {
        operationId: pending.operationId, branch: pending.branch, permissionMode: pending.permissionMode,
        agentType, model: pending.model, instruction: content, force,
        grantedRemoteIds: pending.grantedRemoteIds,
      }));
  };

  // Create a real session on demand (called by submitMessage on first send).
  // POSTs to /api/projects/:projectId/agent-sessions/new and wires up WS.
  // If a session already exists, returns it unchanged.
  const ensureSession = useCallback((
    permissionMode?: "plan" | "edit",
    model?: string | null,
  ): Promise<EnsuredAgentSession | null> => {
    if (!projectId) return Promise.resolve(null);
    const origin = createAgentWorkspaceIdentity(
      projectId,
      branch,
      agentMode,
      explicitSessionId,
    )!;
    if (session) return Promise.resolve({ session, origin, adopted: true });

    // Capture generation at call time to detect a workspace switch happening
    // under any of the awaits below (same pattern as startSession).
    const generation = sessionGenerationRef.current;
    const modelKey = model ?? null;
    const inFlightKey = `${generation}:${modelKey}`;
    const inFlight = ensureSessionInFlightRef.current.get(inFlightKey);
    if (inFlight) return inFlight;

    const run = async (): Promise<EnsuredAgentSession | null> => {
      setIsLoading(true);
      setError(null);
      try {
        let data: Awaited<ReturnType<typeof createNewAgentSession>>;
        try {
          data = await createNewAgentSession(projectId, branch, permissionMode, agentType, undefined, model);
        } catch (error) {
          if (!(error instanceof ResidentLimitError)) throw error;
          // Suspend until the user answers the eviction dialog rendered by
          // the consuming component (see residentLimitPrompt above).
          let resolvePrompt!: (evict: boolean) => void;
          const answer = new Promise<boolean>((resolve) => {
            resolvePrompt = resolve;
          });
          const prompt: ResidentLimitPromptState = {
            maxResidentAgentProcesses: error.maxResidentAgentProcesses,
            runningSessions: error.runningSessions,
            resolve: resolvePrompt,
          };
          residentLimitPromptRef.current = prompt;
          setResidentLimitPrompt(prompt);
          const confirmed = await answer;
          // Clear only if still ours — a cancel + newer prompt may have
          // replaced it while this continuation waited its turn.
          if (residentLimitPromptRef.current === prompt) {
            residentLimitPromptRef.current = null;
          }
          setResidentLimitPrompt((cur) => (cur === prompt ? null : cur));
          // Workspace switched while the dialog was up (the reset effect
          // cancels it) — abort silently, don't force-create for the old one.
          if (sessionGenerationRef.current !== generation) return null;
          if (!confirmed) throw error;
          data = await createNewAgentSession(projectId, branch, permissionMode, agentType, true, model);
        }
        const newSession: AgentSession = {
          id: data.session.id,
          projectId: data.session.projectId,
          branch: data.session.branch,
          status: data.session.status as AgentSessionStatus,
          permissionMode: (data.session.permissionMode ?? "edit") as "plan" | "edit",
          agentType: (data.session.agentType ?? DEFAULT_AGENT_TYPE) as AgentType,
          model: data.session.model ?? null,
          processAlive: data.session.processAlive ?? true,
        };
        const history = emptyHistory(newSession);
        // Creation is durable even if the user navigated while it was in
        // flight. Always make the origin workspace aware of the real session;
        // only the live view adoption is conditional.
        cacheSessionSnapshot(origin.projectId, origin.branch, origin.explicitSessionId, newSession, history);
        removePlaceholder(workspaceKey(origin.projectId, origin.branch, origin.agentMode));
        latestCreatedSessionByWorkspaceRef.current.set(
          workspaceKey(origin.projectId, origin.branch, origin.agentMode),
          newSession.id,
        );

        const currentIdentity = workspaceIdentityRef.current;
        const adopted = currentIdentity !== null && sameAgentWorkspace(origin, currentIdentity);
        if (adopted) {
          // Switching away and back can start a latest-session lookup for the
          // origin while this create is still in flight. The create is newer
          // authoritative state; invalidate that lookup so a stale `null`
          // response cannot overwrite the adopted session.
          sessionGenerationRef.current += 1;
          setIsLoading(false);
          discardEntriesOfOtherSession(newSession);
          setSession(newSession);
          sessionRef.current = newSession;
          historyRef.current = history;
          setStatus(newSession.status);
          setIsInitialized(true);
          try {
            connectWebSocket(newSession.id);
          } catch (connectionError) {
            // REST delivery below does not depend on the stream. A socket
            // setup failure must not turn a successful create back into null.
            console.error(`[AgentSession] Failed to connect created session ${newSession.id}:`, connectionError);
          }
          try {
            onSessionStartedRef.current?.(newSession);
          } catch (callbackError) {
            console.error(`[AgentSession] onSessionStarted failed for ${newSession.id}:`, callbackError);
          }
        } else {
          console.log(`[AgentSession] Created session ${newSession.id} for a background workspace; not adopting it into the current view`);
        }
        return { session: newSession, origin, adopted };
      } catch (e) {
        console.error("[AgentSession] ensureSession:", e);
        // Don't surface the error into a workspace that has moved on.
        if (sessionGenerationRef.current !== generation) return null;
        setError(e instanceof Error ? e.message : "Failed to create session");
        return null;
      } finally {
        // Clear only our own entry — a newer-generation call, or a
        // different-model call for the same generation, has its own map key
        // and is never touched by this. The identity check guards against
        // deleting a later call's entry for the same key (defense in depth;
        // shouldn't be reachable since a second call for the same key would
        // have joined via `inFlight` above instead of reaching this point).
        if (ensureSessionInFlightRef.current.get(inFlightKey) === promise) {
          ensureSessionInFlightRef.current.delete(inFlightKey);
        }
        // Only clear loading if this is still the current generation
        if (sessionGenerationRef.current === generation) {
          setIsLoading(false);
        }
      }
    };

    const promise = run();
    ensureSessionInFlightRef.current.set(inFlightKey, promise);
    return promise;
  }, [projectId, branch, agentMode, agentType, session, explicitSessionId, connectWebSocket, discardEntriesOfOtherSession]);

  const loadEarlierHistory = useCallback(async (): Promise<void> => {
    const currentSession = sessionRef.current;
    const currentHistory = historyRef.current;
    if (!currentSession || !currentHistory?.hasMore || currentHistory.previousCursor === null || isLoadingEarlier) return;
    setIsLoadingEarlier(true);
    try {
      const older = await getHistoryWindow(currentSession.id, currentHistory.previousCursor);
      if (sessionRef.current?.id !== currentSession.id) return;
      if (older.historyEpoch !== currentHistory.historyEpoch) {
        historyRef.current = older;
        containerRef.current = { sessionId: currentSession.id, entries: entriesRecord(older.entries), status: older.status };
      } else {
        const merged = new Map<number, AgentMessage>();
        for (const entry of older.entries) merged.set(entry.entryIndex, entry.message);
        for (const entry of denseEntries(containerRef.current)) merged.set(entry.entryIndex, entry.message);
        const entries = [...merged].sort((a, b) => a[0] - b[0])
          .map(([entryIndex, message]) => ({ entryIndex, message }));
        historyRef.current = {
          ...currentHistory,
          entries,
          previousCursor: older.previousCursor,
          hasMore: older.hasMore,
        };
        containerRef.current = { sessionId: containerRef.current.sessionId, entries: entriesRecord(entries), status: containerRef.current.status };
      }
      const nextHistory = historyRef.current!;
      setMessages(nextHistory.entries.map((entry) => entry.message));
      setHasEarlierHistory(nextHistory.hasMore);
      if (projectId) cacheSessionSnapshot(projectId, branch, explicitSessionId, currentSession, nextHistory);
    } catch (e) {
      toast.error("Failed to load earlier conversation", {
        description: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setIsLoadingEarlier(false);
    }
  }, [projectId, branch, explicitSessionId, isLoadingEarlier]);

  /**
   * Make `entryIndex` part of the loaded history, keeping it contiguous: one
   * `from` request fills everything between the target's turn and the
   * earliest loaded entry, merged in a single commit (like Load earlier).
   * "missing" when the window does not hold the target (an old worker that
   * ignores `from`, a rewritten history); "cancelled" when the user moved on.
   */
  const revealEntry = useCallback(async (
    entryIndex: number,
    opts: { signal?: AbortSignal } = {},
  ): Promise<"ok" | "missing" | "cancelled"> => {
    const currentSession = sessionRef.current;
    const currentHistory = historyRef.current;
    if (!currentSession || containerRef.current.sessionId !== currentSession.id) return "cancelled";
    const loaded = denseEntries(containerRef.current);
    // Present, not merely "earliest ≤ target": unparsable rows leave holes.
    if (loaded.some((entry) => entry.entryIndex === entryIndex)) return "ok";
    const earliest = loaded[0]?.entryIndex ?? null;
    if (earliest !== null && entryIndex > earliest) return "missing";
    let window: SessionHistoryWindow;
    try {
      window = await getHistoryWindow(currentSession.id, earliest, entryIndex, opts.signal);
    } catch {
      return opts.signal?.aborted ? "cancelled" : "missing";
    }
    if (opts.signal?.aborted || sessionRef.current?.id !== currentSession.id
      || containerRef.current.sessionId !== currentSession.id) return "cancelled";
    const historyNow = historyRef.current;
    if (!historyNow || !currentHistory || historyNow.historyEpoch !== currentHistory.historyEpoch
      || window.historyEpoch !== historyNow.historyEpoch) return "missing";
    if (!window.entries.some((entry) => entry.entryIndex === entryIndex)) return "missing";
    const merged = new Map<number, AgentMessage>();
    for (const entry of window.entries) merged.set(entry.entryIndex, entry.message);
    for (const entry of denseEntries(containerRef.current)) merged.set(entry.entryIndex, entry.message);
    const entries = [...merged].sort((a, b) => a[0] - b[0])
      .map(([index, message]) => ({ entryIndex: index, message }));
    const nextHistory: SessionHistoryWindow = {
      ...historyNow,
      entries,
      previousCursor: window.previousCursor,
      hasMore: window.hasMore,
    };
    historyRef.current = nextHistory;
    containerRef.current = { sessionId: containerRef.current.sessionId, entries: entriesRecord(entries), status: containerRef.current.status };
    setMessages(entries.map((entry) => entry.message));
    setHasEarlierHistory(nextHistory.hasMore);
    if (projectId) cacheSessionSnapshot(projectId, branch, explicitSessionId, currentSession, nextHistory);
    return "ok";
  }, [projectId, branch, explicitSessionId]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (wsRef.current) {
        finishedRef.current = true; // Prevent reconnect on unmount
        wsRef.current.close();
        wsSessionIdRef.current = null;
      }
      // A pending token hop outlives the component; revoking its claim is the
      // only thing that stops it opening a socket nobody will ever close.
      desiredSessionIdRef.current = null;
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
      }
      if (stabilityTimeoutRef.current) {
        clearTimeout(stabilityTimeoutRef.current);
      }
      clearSilenceTimer();
      // Invalidate in-flight creates and answer any open eviction dialog with
      // "No" so a suspended ensureSession caller doesn't hang forever.
      sessionGenerationRef.current += 1;
      cancelResidentLimitPrompt();
      // The cache belongs to this conversation UI lifetime. Clearing it on
      // unmount avoids retaining transcripts after the user leaves the page
      // (and prevents a later mount from inheriting another user's snapshot).
      sessionCache.clear();
    };
  }, [cancelResidentLimitPrompt, clearSilenceTimer]);

  // Read the warm snapshot for a workspace identity and apply it as a cache
  // preview. Returns false on a cache miss. For a running session, only its
  // sealed prefix is safe to preview; the mutable tail is fetched again before
  // it is shown. Shared by the workspace-reset effect and the suspension-lift
  // effect below it.
  const applyWarmPreview = useCallback((
    projectId: string,
    branch: string | null,
    explicitSessionId: string | null | undefined,
  ): boolean => {
    const warmSnapshot = readSessionCache(getCacheKey(projectId, branch, explicitSessionId))
      ?? (explicitSessionId ? undefined : readLatestWorkspaceSnapshot(projectId, branch));
    if (!warmSnapshot) return false;
    const sealedThrough = warmSnapshot.history.lastTurnEndEntryIndex ?? null;
    const previewEntries = warmSnapshot.session.status === "running"
      ? warmSnapshot.history.entries.filter(
          (entry) => sealedThrough !== null && entry.entryIndex <= sealedThrough,
        )
      : warmSnapshot.history.entries;
    const previewHistory = {
      ...warmSnapshot.history,
      entries: previewEntries,
      latestEntryIndex: previewEntries.at(-1)?.entryIndex ?? null,
    };
    setSession(warmSnapshot.session);
    sessionRef.current = warmSnapshot.session;
    setStatus(warmSnapshot.session.status);
    setIsInitialized(true);
    setIsCachePreview(true);
    cachePreviewRef.current = true;
    setMessages(previewEntries.map((entry) => entry.message));
    containerRef.current = {
      sessionId: warmSnapshot.session.id,
      entries: entriesRecord(previewEntries),
      status: warmSnapshot.session.status,
    };
    historyRef.current = previewHistory;
    setHasEarlierHistory(previewHistory.hasMore ?? false);
    return true;
  }, []);

  // Reset session when projectId or branch changes
  useEffect(() => {
    // Close existing WebSocket with code 1000 to prevent onclose reconnect handler
    // (onclose fires asynchronously, after finishedRef is reset to false below)
    if (wsRef.current) {
      wsRef.current.close(1000, "branch-switch");
      wsRef.current = null;
      wsSessionIdRef.current = null;
    }
    // Outside the branch: a connect pending on its token hop holds no socket,
    // and its continuation would open one into the workspace we just left.
    desiredSessionIdRef.current = null;
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }
    if (stabilityTimeoutRef.current) {
      clearTimeout(stabilityTimeoutRef.current);
      stabilityTimeoutRef.current = null;
    }
    clearSilenceTimer();

    // Increment generation to invalidate any in-flight startSession /
    // ensureSession API calls
    sessionGenerationRef.current += 1;

    // A resident-limit eviction dialog opened for the previous workspace must
    // not survive the switch: answer it "No" so its suspended ensureSession
    // resumes (and discards itself via the generation bump above).
    cancelResidentLimitPrompt();

    // Per-workspace placeholder intent. Skip auto-start and mark initialized
    // so the empty-state UI shows instead of a spinner. If the user picks an
    // explicit session for this workspace, drop the placeholder intent.
    const currentWorkspaceKey = projectId
      ? workspaceKey(projectId, branch, agentMode)
      : null;
    if (currentWorkspaceKey && explicitSessionId) {
      removePlaceholder(currentWorkspaceKey);
    }
    // A placeholder with a first send still pending under its key (refresh
    // mid-send) is not "staying": startSession must run to replay it. Same
    // rule as the auto-start effect below.
    const stayingInPlaceholder =
      !explicitSessionId && currentWorkspaceKey !== null
      && hasPlaceholder(currentWorkspaceKey)
      && !readPendingSubmission(currentWorkspaceKey)?.content;

    // Restore a warm target snapshot synchronously so switching does not blank
    // the conversation while the lightweight head check runs.
    //
    // Never preview while suspended: mid-cross-project-jump this effect fires
    // with (branch=null, sessionId=null), whose cache key aliases the target
    // project's default-workspace latest session — previewing it flashes main's
    // conversation before the real target lands (the same flash the suspended
    // gate on auto-start exists to prevent). Once the staged branch+session
    // apply, this effect re-runs with the real key — except when the target
    // identity IS (branch=null, sessionId=null); the suspension-lift effect
    // below restores the preview for that case.
    const previewed = !stayingInPlaceholder && projectId && !suspendedRef.current
      ? applyWarmPreview(projectId, branch, explicitSessionId)
      : false;
    if (!previewed) {
      setSession(null);
      sessionRef.current = null;
      setStatus("stopped");
      setIsInitialized(stayingInPlaceholder);
      setIsCachePreview(false);
      cachePreviewRef.current = false;
      setMessages([]);
      containerRef.current = { sessionId: null, entries: entriesRecord([]), status: "stopped" };
      historyRef.current = null;
      setHasEarlierHistory(false);
    }
    setIsConnected(false);
    setError(null);
    setIsLoading(false);
    setRemoteStatus(null);
    // Belongs to the workspace we are leaving. The next subscribe sends its
    // own snapshot, but a workspace with no live session never subscribes.
    setBackgroundTasks({ tasks: [], turnParked: false, parkDeadlineAt: null, canStopTasks: false });
    finishedRef.current = false;
    reconnectAttemptRef.current = 0;
    connectionStartTimeRef.current = null;
    shortLivedConnectionsRef.current = 0;
    lastStartFailedRef.current = false;
    offlineRemoteIdRef.current = null;
    offlineRecheckSpentRef.current = false;
    startingRef.current = false;

    // Auto-start the session unless the user explicitly asked for an empty
    // placeholder via New Conversation.
    shouldAutoStartRef.current = !stayingInPlaceholder;
    // Keep other workspaces' snapshots warm. Their WebSockets will reconcile
    // anything that changed while they were not selected.
    // Note: agentType is intentionally NOT in this dependency array.
    // Agent type changes are handled by restartSession() which keeps the WebSocket
    // connected so it can receive the clearAll patch and new messages from the backend.
    // Including agentType here would close the WebSocket and race with restartSession.
  }, [projectId, branch, agentMode, explicitSessionId, applyWarmPreview, cancelResidentLimitPrompt, clearSilenceTimer]);

  // A jump whose TARGET identity equals the mid-navigation identity — a cross-
  // project jump to the root workspace, (branch=null, sessionId=null) — never
  // re-runs the reset effect when the staged selection lands: no dep changes,
  // only `suspended` flips. The reset above ran suspended and skipped the
  // preview, so restore it here. Declared before the auto-start effect so
  // startSession sees cachePreviewRef and keeps the preview visible while it
  // revalidates. On non-degenerate lifts this re-runs after the reset effect
  // and no-ops (preview applied → cachePreviewRef set; miss → misses again).
  useEffect(() => {
    if (suspended || !projectId) return;
    if (!shouldAutoStartRef.current || cachePreviewRef.current || sessionRef.current) return;
    if (hasPlaceholder(workspaceKey(projectId, branch, agentMode))) return;
    applyWarmPreview(projectId, branch, explicitSessionId);
  }, [suspended, projectId, branch, agentMode, explicitSessionId, applyWarmPreview]);

  // The load failed only because the worker was offline: retry as soon as it
  // reconnects instead of leaving the error up until the user navigates away.
  const retryOfflineLoad = useCallback(() => {
    if (!offlineRemoteIdRef.current || !lastStartFailedRef.current) return;
    if (suspendedRef.current || startingRef.current || !projectId) return;
    const key = workspaceKey(projectId, branch, agentMode);
    // A New Conversation placeholder is the user's choice; nothing to reload.
    if (hasPlaceholder(key)) return;
    // A failed first send is waiting for the user's retry. Loading the
    // branch's latest session now would aim that retry at it under a new key
    // while the pending record survives, and a refresh would then submit the
    // same text again. Leave the workspace as it is; the user's resend (same
    // operation) or a refresh recovers it.
    if (!explicitSessionId && readPendingSubmission(key)?.content) {
      offlineRemoteIdRef.current = null;
      // The offline banner is stale now, and nothing else will settle the
      // loading state this failed load left behind.
      setIsInitialized(true);
      setError("The machine is back online. Send your message again to retry it.");
      return;
    }
    offlineRemoteIdRef.current = null;
    void startSession();
  }, [projectId, branch, agentMode, explicitSessionId, startSession]);

  // Covers an online event that arrived before the offline response, and one
  // missed while the browser's event stream was down.
  recheckOfflineRemoteRef.current = async () => {
    const remoteId = offlineRemoteIdRef.current;
    if (!remoteId) return;
    // Sessions on one machine share its id: the generation is what says this
    // answer still belongs to the session (and mounted hook) that asked.
    const generation = sessionGenerationRef.current;
    const servers = await api.getRemoteServers().catch(() => null);
    if (sessionGenerationRef.current !== generation || offlineRemoteIdRef.current !== remoteId) return;
    if (servers?.find((server) => server.id === remoteId)?.status === "online") retryOfflineLoad();
  };

  useGlobalEventStream((data) => {
    if (data.type === STREAM_RECONNECTED_EVENT) {
      offlineRecheckSpentRef.current = false;
      void recheckOfflineRemoteRef.current();
      return;
    }
    if (data.type !== "remote-server:status") return;
    const event = data as { remoteServerId?: string; status?: string };
    if (event.status !== "online" || event.remoteServerId !== offlineRemoteIdRef.current) return;
    offlineRecheckSpentRef.current = false;
    retryOfflineLoad();
  });

  // Auto-start session after mount or worktree switch
  useEffect(() => {
    // Mid-navigation: (branch, sessionId) aren't final — starting now would load
    // the default branch's latest session and flash it before the real target.
    // shouldAutoStartRef stays true, so we start once suspension lifts.
    if (suspended) return;
    const currentKey = projectId !== null ? workspaceKey(projectId, branch, agentMode) : null;
    // A persisted placeholder normally means "show the empty state, load
    // nothing" — except when a first send for this workspace is still pending
    // under its key (refresh mid-send): then startSession must run so the
    // pending submission is replayed instead of silently abandoned.
    const inPlaceholder = currentKey !== null && hasPlaceholder(currentKey)
      && !readPendingSubmission(currentKey)?.content;
    if (shouldAutoStartRef.current && projectId && (!session || cachePreviewRef.current) && !isLoading && !lastStartFailedRef.current && !inPlaceholder) {
      shouldAutoStartRef.current = false;
      console.log(`[AgentSession] Auto-start: projectId=${projectId}, branch=${branch}, agentMode=${agentMode}`);
      startSession();
    }
  }, [projectId, branch, agentMode, session, isLoading, startSession, suspended]);

  // Reconnect when tab becomes visible again (browser may suspend timers when backgrounded)
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible" && session?.id && !finishedRef.current) {
        const ws = wsRef.current;
        if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
          console.log("[AgentSession] Tab visible, WebSocket disconnected - reconnecting");
          reconnectAttemptRef.current = 0;
          shortLivedConnectionsRef.current = 0;
          if (reconnectTimeoutRef.current) {
            clearTimeout(reconnectTimeoutRef.current);
            reconnectTimeoutRef.current = null;
          }
          connectWebSocket(session.id);
        }
      }
    };

    // Network back: reconnect now rather than at the end of a backoff that may
    // have grown while the token mint kept failing offline.
    const handleOnline = () => {
      if (!session?.id || finishedRef.current) return;
      const ws = wsRef.current;
      if (ws && ws.readyState !== WebSocket.CLOSED && ws.readyState !== WebSocket.CLOSING) return;
      console.log("[AgentSession] Network online, WebSocket disconnected - reconnecting");
      reconnectAttemptRef.current = 0;
      tokenRetryAttemptRef.current = 0;
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
        reconnectTimeoutRef.current = null;
      }
      connectWebSocket(session.id, true);
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("online", handleOnline);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("online", handleOnline);
    };
  }, [session?.id, connectWebSocket]);

  // Connect WebSocket when session ID becomes available (initial connection only).
  // Reconnection after disconnect is handled by onclose with exponential backoff.
  useEffect(() => {
    if (session?.id && !finishedRef.current) {
      connectWebSocket(session.id);
    }
  }, [session?.id, connectWebSocket]);

  return {
    session,
    messages,
    status,
    isConnected,
    isInitialized,
    isLoading,
    isCachePreview,
    error,
    remoteStatus,
    workflowRunUpdate,
    backgroundTasks,
    streamEpoch,
    streamFinished,
    messageEntryIndices: denseEntries(containerRef.current).map((entry) => entry.entryIndex),
    hasEarlierHistory,
    isLoadingEarlier,
    loadEarlierHistory,
    revealEntry,
    startSession,
    sendMessage,
    sendEnsuredMessage,
    discardEnsuredSessionIfEmpty,
    uploadPaste,
    uploadAttachment,
    stopSession,
    restartSession,
    switchAgentType,
    setModel,
    startNewConversation,
    ensureSession,
    startConversation,
    prepareConversation,
    activateConversation,
    cancelPreparedConversation,
    pendingPermissionMode: session ? pendingModes.get(session.id)?.mode : undefined,
    switchMode,
    acceptPlan,
    residentLimitPrompt,
  };
}
