import type { WorkspaceBindingReadConsumer } from "../workspace-binding-metrics.js";
import type { WorkerInstallMode, WorkerUpgradeReport } from "../reverse-connect-types.js";

export type ExecutionMode = 'local' | string;

export type RemoteServerStatus = 'unknown' | 'online' | 'offline';
export type CrossRemoteAccess = 'off' | 'read' | 'exec';

export type CrossRemoteAuditStatus = 'ok' | 'error' | 'timeout' | 'denied' | 'offline';

export interface CrossRemoteAuditEntry {
  user_id: string;
  session_id: string;
  source_remote_id: string | null;
  target_remote_id: string;
  tool_name: string;
  args_summary: string;
  exit_code: number | null;
  duration_ms: number;
  status: CrossRemoteAuditStatus;
}

export interface CrossRemoteAuditRow extends CrossRemoteAuditEntry {
  id: string;
  created_at: string;
}

export type LlmKeySource = 'platform' | 'byok';
export type LlmCostSource = 'actual' | 'estimated';

export interface LlmUsageEntry {
  user_id: string;
  feature: string;
  provider: string;
  model: string;
  resolved_provider: string | null;
  key_source: LlmKeySource;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  /** USD × 1e9 (exact integer arithmetic); null = cost unknown. */
  cost_nanousd: number | null;
  cost_source: LlmCostSource | null;
  generation_id: string | null;
}

export type LlmUsageGroupKey = 'day' | 'user' | 'feature' | 'model' | 'key_source';

export interface LlmUsageSummaryRow {
  /** Present only for the requested group keys; `day` is the UTC date. */
  day?: string;
  user?: string;
  feature?: string;
  model?: string;
  key_source?: string;
  calls: number;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cost_nanousd: number;
  /** Calls whose cost is unknown — cost_nanousd undercounts by these. */
  unknown_cost_calls: number;
}

export interface RemoteServer {
  id: string;
  name: string;
  connect_token?: string;
  connect_token_created_at?: string;
  status: RemoteServerStatus;
  last_connected_at?: string;
  cross_remote_access: CrossRemoteAccess;
  /** Version the worker reported at its last handshake; absent = pre-reporting worker (unknown). */
  worker_version?: string;
  worker_capabilities?: string[];
  worker_version_reported_at?: string;
  /** How the worker says it was installed; absent = never reported (pre-upgrade-rollout worker). */
  worker_install_mode?: WorkerInstallMode;
  /** The worker's last upgrade report; absent = never reported. */
  worker_upgrade_state?: WorkerUpgradeReport;
  /** Per-machine auto-update switch (default on). Only acted on by self-upgrading native-service workers. */
  auto_upgrade: boolean;
  /**
   * Rollout ring (.dev/worker-auto-upgrade-design.md §3.6). Admin-only: never
   * returned by user-facing APIs and only written by the admin surface.
   */
  upgrade_channel: UpgradeChannel;
  /** The user's last Update / Retry / Restart now, bound to the target version it was for. */
  upgrade_request?: WorkerUpgradeRequest;
  created_at: string;
  updated_at: string;
}

export type UpgradeChannel = "canary" | "stable";

export type WorkerRolloutEventKind =
  /** A machine reported rolling back from `version`. */
  | "rollback"
  /** The hub halted `version` because of a rollback. */
  | "auto-halt"
  /** Admin halted / unhalted `version`. */
  | "halt"
  | "unhalt"
  /** Admin confirmed `version` for the stable ring, or withdrew that. */
  | "confirm"
  | "unconfirm";

export interface NewWorkerRolloutEvent {
  kind: WorkerRolloutEventKind;
  version: string;
  serverId?: string;
  serverName?: string;
  /** For "rollback": the worker's own time of it (unix seconds), which identifies the occurrence. */
  rolledBackAt?: number;
  detail?: string;
}

export interface WorkerRolloutEvent extends NewWorkerRolloutEvent {
  /** Increasing; the cursor for reading only what is new. */
  seq: number;
  /** ISO-8601 UTC. */
  createdAt: string;
}

/**
 * A user's explicit upgrade action. Valid only while `targetVersion` is still
 * the machine's target: once the target moves (a new release, a halt) the
 * request lapses and the user has to ask again — an Update click can never
 * carry a machine past the ring's confirmation or a halt.
 */
export interface WorkerUpgradeRequest {
  targetVersion: string;
  /** Update or Retry. */
  requestedAt?: number;
  /** Retry: the version rolled back before and the user wants it tried again. */
  retry?: boolean;
  /** Restart now: activate the staged build without waiting for idle. */
  activateRequestedAt?: number;
}

export interface ProjectRemote {
  id: string;
  project_id: string;
  remote_server_id: string;
  remote_path: string;
  sort_order: number;
  /** Last time the hub registered this remote's full worktree list; null = never. */
  worktrees_synced_at: string | null;
}

export interface ProjectRemoteWithServer extends ProjectRemote {
  server_name: string;
}

/**
 * What one project still has on one remote machine, i.e. what would be left
 * behind if the project unlinked it. Scoped to a single project: the same
 * server linked to other projects counts nothing here.
 *
 * Two things count. Worktrees, because that is what the user asked to be
 * protected; and schedules targeting the machine, because they are not tied
 * to any worktree and would fail at every run. Sessions and executor
 * processes are deliberately not counted: they run inside a worktree, so a
 * live one is already protected by the worktree row, and deleting a worktree
 * is where live sessions and processes are stopped or refused. Finished
 * sessions lose only their hub-side pointer, which re-linking restores. The
 * main workspace (branch "") is never listed — it is the repository itself,
 * not a worktree the unlink would leave behind — so a session running on the
 * main branch at unlink time is not caught anywhere; accepted on purpose,
 * since the unlink is the user's own act and re-linking recovers it.
 */
export interface RemoteUsage {
  /** Non-main workspace branches with a live checkout row on the machine. */
  workspaces: string[];
  /** Names of schedules whose target is the machine. */
  schedules: string[];
}

export type ProjectRemoteRemoveOutcome =
  | { outcome: "removed" }
  | { outcome: "not-found" }
  | { outcome: "in-use"; usage: RemoteUsage };

/**
 * A preview link (docs/preview-links-design.md): `<slug>.<preview-host>`
 * serves `localhost:<port>` of `target_id` — "local" for the hub's own machine
 * or a remote server id — for the project's owner.
 */
export interface PreviewLink {
  slug: string;
  project_id: string;
  target_id: string;
  port: number;
  user_id: string;
  created_at: string;
  last_used_at: string | null;
}

export interface Project {
  id: string;
  name: string;
  path: string | null;
  remote_path?: string;
  is_remote: boolean;
  agent_mode: ExecutionMode;
  executor_mode: ExecutionMode;
  created_at: string;
}

export type ExecutorType = 'command' | 'prompt';
/**
 * How the Main Chat commander treats a run: `oneshot` (build, test, script) is
 * waited for until it exits; `service` (a dev server) is done once started —
 * its later exit is reported as an event.
 */
export type ExecutorLifecycle = 'oneshot' | 'service';
/** Single source of truth: the type, validation and parsing all derive from this list. */
export const PROMPT_PROVIDERS = ['claude', 'codex', 'fx'] as const;
export type PromptProvider = typeof PROMPT_PROVIDERS[number];

export function isPromptProvider(value: unknown): value is PromptProvider {
  return (PROMPT_PROVIDERS as readonly unknown[]).includes(value);
}

export function parsePromptProvider(value: unknown): PromptProvider {
  if (value == null) return 'claude';
  if (isPromptProvider(value)) return value;
  throw new Error(`Unknown prompt provider: ${String(value)}`);
}

export interface Executor {
  id: string;
  project_id: string;
  /** Owning workspace — executors are configured per workspace (project + branch). */
  workspace_id: string;
  name: string;
  command: string;
  executor_type: ExecutorType;
  prompt_provider: PromptProvider | null;
  cwd: string | null;
  pty: boolean;
  position: number;
  // Target ids ("local" or a remote_server_id) on which this executor is
  // disabled. Empty = runnable everywhere. Absence of a target = enabled there.
  disabled_targets: string[];
  lifecycle: ExecutorLifecycle;
  created_at: string;
}

export type ExecutorProcessStatus = 'running' | 'completed' | 'failed' | 'killed';

export interface ExecutorProcess {
  id: string;
  executor_id: string;
  pid: number | null;
  status: ExecutorProcessStatus;
  exit_code: number | null;
  started_at: string;
  finished_at: string | null;
}

export type ScheduledTaskRunType = 'command' | 'prompt';
export type ScheduledTaskCwdMode = 'branch' | 'directory';
export type ScheduledTaskRunStatus = 'starting' | 'running' | 'completed' | 'failed' | 'timeout' | 'killed' | 'skipped';

export interface ScheduledTask {
  id: string;
  project_id: string;
  name: string;
  cron_expr: string;
  /** IANA timezone name the cron expression is evaluated in, e.g. "Asia/Shanghai". */
  timezone: string;
  /** 'local' or a remote_server_id — where the run's process is spawned. */
  target: string;
  enabled: boolean;
  run_type: ScheduledTaskRunType;
  prompt_provider: PromptProvider | null;
  /** Shell command (run_type=command) or prompt text (run_type=prompt). */
  content: string;
  cwd_mode: ScheduledTaskCwdMode;
  /** cwd_mode=branch: worktree branch to run in; null = main worktree. */
  branch: string | null;
  /** cwd_mode=directory: absolute path to run in. */
  directory: string | null;
  timeout_seconds: number;
  /** Persisted scheduler projection used for an indexed project-wide minimum. */
  next_run_at: string | null;
  /**
   * Provenance of an agent-proposed schedule (propose_schedule tool): the
   * session and the tool_use id of the proposal. Null for hand-made schedules.
   * The pair is uniquely indexed, which is what makes confirming a proposal
   * idempotent and lets the card recover its "already created" state after a
   * reload. See docs/schedule-proposal-tool-design.md §3.2.
   */
  source_session_id: string | null;
  source_tool_use_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface ScheduledTaskRun {
  id: string;
  schedule_id: string;
  /** Denormalized from the immutable parent schedule for bounded project lists. */
  project_id: string | null;
  status: ScheduledTaskRunStatus;
  exit_code: number | null;
  /** Captured output (ANSI included), capped. Omitted (null) by list queries. */
  output: string | null;
  /** Agent's final message for prompt runs (Markdown). Omitted (null) by list queries. */
  report: string | null;
  process_id: string | null;
  started_at: string;
  finished_at: string | null;
}

export interface ScheduledTaskRunRequest {
  requestId: string;
  runId: string;
  projectId: string;
  scheduleId: string;
  sourceRunId: string | null;
  createdAt: string;
  terminalStatus: ScheduledTaskRunStatus | null;
  terminalFinishedAt: string | null;
  terminalExitCode: number | null;
  /** Bounded replay error for durable non-2xx outcomes; never raw run output/report. */
  terminalError: string | null;
  terminalResponseStatus: number | null;
}

/** Bounded Project Overview projection. Full report/output stay on getById(). */
export interface ScheduledTaskRunActivity {
  id: string;
  schedule_id: string;
  status: ScheduledTaskRunStatus;
  exit_code: number | null;
  process_id: string | null;
  started_at: string;
  finished_at: string | null;
  scheduleName: string;
  branch: string | null;
  target: string;
  reportPreview: string | null;
}

export interface RemoteExecutorProcessRow {
  local_process_id: string;
  remote_server_id: string;
  remote_process_id: string;
  executor_id: string;
  project_id: string | null;
  branch: string | null;
  started_at: string;
  status: ExecutorProcessStatus;
  exit_code: number | null;
  finished_at: string | null;
  /**
   * Fingerprint of the remote's stable machine identity (sha256 of its public
   * key) that ran this process. Used to re-anchor the row after the machine
   * reconnects under a new remote_servers.id. Null for direct-URL servers and
   * for rows created before machine identity was introduced.
   */
  machine_id: string | null;
}

export interface MachineIdentityRow {
  /** sha256(publicKey) hex — stable across remote_servers.id recreation. */
  machine_id: string;
  /** SPKI PEM of the remote machine's public key. */
  public_key: string;
  /** Owner of the machine, pinned on first (token-authenticated) connect. */
  user_id: string;
  created_at: string;
  last_seen_at: string | null;
}

export type TaskStatus = 'todo' | 'in_progress' | 'done' | 'cancelled';
export type TaskPriority = 'low' | 'medium' | 'high' | 'urgent';

export type TaskRevertField = "title" | "description" | "status" | "priority" | "assigned_branch" | "position" | "parent_id";

export interface Task {
  id: string;
  project_id: string;
  title: string;
  description: string | null;
  status: TaskStatus;
  priority: TaskPriority;
  assigned_branch: string | null;
  position: number;
  archived_at: number | null;
  /**
   * Provenance of an agent-proposed task (propose_task tool): the session, the
   * tool_use id and the item's index within that proposal. Null for hand-made
   * tasks. The triple is uniquely indexed — that makes confirming idempotent
   * and lets the card recover its state.
   */
  source_session_id: string | null;
  source_tool_use_id: string | null;
  source_item_index: number | null;
  /** Parent task in the same project; null for a top-level task. */
  parent_id: string | null;
  /** When the source session's agent was told this task's id; null until then. */
  source_reported_at: number | null;
  created_at: string;
  updated_at: string;
}

export interface TaskSource {
  session_id: string;
  tool_use_id: string;
  item_index: number;
}

export type ProjectChatMessageType =
  | "user"
  | "assistant"
  | "system"
  | "tool_use"
  | "tool_result"
  | "tool_approval_request"
  | "operation"
  | "error"
  | "turn_end";

export type ProjectChatContextEntityType =
  | "task"
  | "workspace"
  | "agent_session"
  | "schedule"
  | "schedule_run";

export interface ProjectChatThread {
  id: string;
  project_id: string;
  user_id: string;
  title: string | null;
  created_at: string;
  updated_at: string;
  archived_at: number | null;
}

export interface ProjectChatMessage {
  id: string;
  thread_id: string;
  sequence: number;
  type: ProjectChatMessageType;
  content: string;
  created_at: string;
}

export type ProjectChatWorkStatus = "accepted" | "running" | "completed" | "stopped" | "failed";

export interface ProjectChatWorkItem {
  id: string;
  thread_id: string;
  user_message_id: string;
  content: string;
  status: ProjectChatWorkStatus;
  attempt: number;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProjectChatRecoveryCursor {
  status: Extract<ProjectChatWorkStatus, "accepted" | "running">;
  createdAt: string;
  id: string;
}

export interface ProjectChatRecoveryCandidate {
  thread: ProjectChatThread;
  workItemId: string;
  cursor: ProjectChatRecoveryCursor;
  /** Equivalent to the normal thread/project authorization check. */
  authorized: boolean;
}

export interface ProjectChatContextRef {
  thread_id: string;
  entity_type: ProjectChatContextEntityType;
  entity_id: string;
  last_referenced_at: string;
}

export type ProjectChatContextNavigation =
  | { kind: "task"; taskId: string; label: string }
  | { kind: "workspace"; target: string; branch: string | null; label: string }
  | { kind: "agent_session"; sessionId: string; target: string; branch: string | null; label: string }
  | { kind: "schedule"; scheduleId: string; label: string }
  | { kind: "schedule_run"; scheduleId: string; runId: string; label: string };

export interface ResolvedProjectChatContextRef {
  entity_type: ProjectChatContextEntityType;
  entity_id: string;
  navigation: ProjectChatContextNavigation;
}

export type ProjectChatOperationKind =
  | "task_create"
  | "task_update"
  | "agent_session_create"
  | "agent_instruction"
  | "schedule_run"
  | "workspace_selection";

export type ProjectChatOperationStatus = "pending" | "resolving" | "running" | "completed" | "failed";

export type ProjectChatOperationPayload = {
  version: 1;
  operationId: string;
  status: ProjectChatOperationStatus;
} & (
  | { kind: "task_create"; taskId: string; title?: string; description?: string | null; taskStatus?: TaskStatus; priority?: TaskPriority; assignedBranch?: string | null }
  | { kind: "task_update"; taskId: string; title?: string; patch?: { title?: string; description?: string | null; status?: TaskStatus; priority?: TaskPriority; assignedBranch?: string | null }; before?: { title: string; description: string | null; status: TaskStatus; priority: TaskPriority; assignedBranch: string | null } }
  | { kind: "agent_session_create"; sessionId: string; workerSessionId?: string; workspaceId?: string; target?: string; branch?: string | null; instruction?: string; permissionMode?: string; agentType?: string; model?: string | null; initialInstructionDelivery?: "pending" | "confirmed"; phase?: "workspace_selection"; requestId?: string; candidates?: Array<{ id: string; target: string; branch: string | null }>; selectedWorkspaceId?: string; claimToken?: string }
  | { kind: "agent_instruction"; sessionId: string; instruction?: string; target?: "local" | { remoteServerId: string; remoteSessionId: string }; delivery?: "pending" | "confirmed" }
  | { kind: "schedule_run"; scheduleId: string; runId: string; contextConfirmed?: boolean; skipped?: boolean }
  | { kind: "workspace_selection"; requestId: string; candidates: Array<{ id: string; target: string; branch: string | null }> }
);

export interface ProjectChatOperation {
  id: string;
  thread_id: string;
  project_id: string;
  user_id: string;
  kind: ProjectChatOperationKind;
  payload_version: 1;
  status: ProjectChatOperationStatus;
  entity_type: ProjectChatContextEntityType | null;
  entity_id: string | null;
  idempotency_key: string;
  payload: ProjectChatOperationPayload;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface Rule {
  id: string;
  project_id: string;
  branch: string | null;
  name: string;
  content: string;
  enabled: number;
  position: number;
  created_at: string;
  updated_at: string;
}

export interface Command {
  id: string;
  project_id: string;
  branch: string | null;
  name: string;
  content: string;
  position: number;
  created_at: string;
  updated_at: string;
}

export type WorkflowRunStatus =
  /**
   * Run and reviewer session exist, but the reviewer's first message has not
   * been sent yet — the intent brief is still distilling in the background.
   * The run leaves this state via activation (→ waiting_reviewer), cancel,
   * or the engine's preparation timeout (→ failed).
   */
  | "preparing"
  | "waiting_reviewer"
  | "waiting_feedback"
  | "discussing"
  | "sending_feedback"
  /**
   * Loop gate: the source finished the turn our feedback opened, and the run
   * for the NEXT round exists but has dispatched nothing yet — it waits for the
   * user to confirm the re-review (or end the loop). No reviewer is bound and
   * only the source is a participant. Leaves via `rereview` (→
   * waiting_reviewer, the reuse-reviewer path) or cancel.
   */
  | "waiting_rereview"
  /** Repeat loop (kind = "repeat"): the iteration's session is working on its item. */
  | "running_task"
  /**
   * Repeat loop gate: the loop stopped and needs a human (blocked, a brake, an
   * interrupted or stopped turn, a requested pause). Like `waiting_rereview`
   * it IS the next iteration's run, dispatched nothing yet; its `error` says
   * why. Leaves via `resume` (→ preparing) or cancel.
   */
  | "waiting_resume"
  | "completed"
  | "cancelled"
  | "failed";

export type ReviewSpan = "this_turn" | "session_start";

/**
 * The reviewer's closing verdict, parsed by exact match (utils/review-verdict.ts).
 * `null` on a run means "no verdict yet" or "could not be recognised" — both
 * are the human's call, exactly like `cannot-verify`.
 */
export type WorkflowVerdict = "ship" | "needs-changes" | "cannot-verify";

/** What an engine dispatch asks its target session to do. */
export type WorkflowRunStepKind = "reviewer_prompt" | "rereview_prompt" | "final_verdict" | "feedback" | "task_prompt";
/**
 * `dispatched`: sent (or being sent) and not yet attributed to a completed
 * turn. `claimed`: a turn completion was attributed to it. `abandoned`: it
 * will never be attributed — proven undelivered, the turn ended without a
 * usable result, or the run left the state that was waiting for it.
 */
export type WorkflowRunStepStatus = "dispatched" | "claimed" | "abandoned";

/**
 * One logical dispatch from the workflow engine to a session — the identity a
 * turn completion is attributed to (Phase 2 prerequisite design §2). The only
 * link to the transcript is `user_entry_index`.
 */
export interface WorkflowRunStep {
  id: string;
  run_id: string;
  round: number;
  role: "source" | "reviewer";
  kind: WorkflowRunStepKind;
  session_id: string;
  idempotency_key: string;
  payload_hash: string;
  status: WorkflowRunStepStatus;
  /**
   * Written by the send path's evidence hook strictly BEFORE stdin. `null`
   * therefore means stdin was never written — except for `reviewer_prompt`,
   * whose index lives on the session row (`activation_user_entry_index`) until
   * the engine copies it here.
   */
  user_entry_index: number | null;
  turn_end_index: number | null;
  output_snapshot: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface WorkflowRun {
  id: string;
  project_id: string;
  branch: string | null;
  source_session_id: string;
  source_turn_end_index: number;
  reviewer_session_id: string | null;
  review_focus: string | null;
  review_target: string | null;
  review_span: string;
  feedback_snapshot: string | null;
  status: WorkflowRunStatus;
  error: string | null;
  /** JSON prompt inputs captured at prepare; null for reuse runs and legacy rows. */
  prepared_context: string | null;
  /**
   * Review loop identity = the id of the loop's round-1 run. `null` = a
   * single-pass review (no next-round gate is ever created).
   */
  loop_id: string | null;
  /** Loop round, from 1. NOT `workflow_run_steps.round` (dispatch rounds inside one run). */
  round: number;
  /** Round cap; only loop runs carry one. */
  max_rounds: number | null;
  /**
   * 1 once the user stepped into a review loop by messaging its reviewer or
   * source: from then on every gate waits for them. Copied round to round.
   */
  loop_manual: number;
  verdict: WorkflowVerdict | null;
  /**
   * `review` (default; every row before repeat loops existed) or `repeat` — a
   * repeat-until-done loop iteration (docs/superpowers/specs/2026-09-20-…).
   * For `repeat`, `source_session_id` is the iteration's own (pre-allocated)
   * session, `source_turn_end_index` is -1 and every review_* column is null.
   */
  kind: WorkflowRunKind;
  /**
   * JSON RepeatLoopParams for `repeat` runs, copied iteration to iteration. A
   * review-loop run carries `ReviewRunParams` once the user ended the loop
   * while the source was still applying its feedback; otherwise null.
   */
  params: string | null;
  /** The iteration's parsed closing status; null = none yet or unrecognised. */
  outcome_status: WorkflowTaskStatus | null;
  /**
   * 1 = this finished run keeps a card in Main Chat until the user closes it;
   * nothing else clears it. Set today on the last run of a repeat loop that
   * reported `Status: done`.
   */
  awaiting_dismissal: number;
  created_at: string;
  updated_at: string;
}

/**
 * Where a run is right now: its open dispatch step, as reported by the run
 * list (not a column). `kind` is a step kind today and a definition node id
 * once runs are step-based.
 */
export interface WorkflowRunCurrentStep {
  kind: string;
  role: string;
  session_id: string;
}

export type WorkflowRunKind = "review" | "repeat";
/** Closing status of a repeat-loop iteration, parsed by exact match (utils/review-verdict.ts). */
export type WorkflowTaskStatus = "continue" | "done" | "blocked";

/** A repeat-loop run inserted in the transaction that settles the previous iteration. */
export type WorkflowRepeatRunInput = Pick<WorkflowRun,
  "id" | "project_id" | "branch" | "source_session_id" | "loop_id" | "round" | "max_rounds" | "params" | "error"> & {
  status: Extract<WorkflowRunStatus, "preparing" | "waiting_resume">;
};

/** A next-round gate run, created in the same transaction that claims the feedback step. */
export type WorkflowNextRunInput = Pick<WorkflowRun,
  "id" | "project_id" | "branch" | "source_session_id" | "source_turn_end_index"
  | "review_focus" | "review_target" | "loop_id" | "round" | "max_rounds" | "loop_manual">;

/**
 * Attention milestones the notification bell surfaces. Deliberately narrower
 * than "something changed": see
 * docs/plans/2026-07-25-persistent-notification-milestones-design.md
 * §Product Semantics for what does and does not earn a notification.
 */
export type NotificationKind =
  | "review_ready"
  | "session_result_ready"
  | "session_failed"
  | "workflow_failed"
  /** A repeat loop reported `done`. Its "needs a human" counterpart re-uses `workflow_failed`. */
  | "loop_done"
  /** The Main Chat commander gave up on an unfinished plan; the user has to re-drive it. */
  | "commander_stalled"
  | "cross_remote_token_expired";

/**
 * An immutable milestone row in an *execution* server's outbox. Stores semantic
 * identity and routing only — never presentation text: the user-facing server
 * owns `title`/`body`, so a stale worker-side title can never be baked into a
 * milestone. (The outbox *query response* may carry the session's current title,
 * resolved at query time, for fronts that have no local session row to label
 * a remote import with — see notification-outbox-routes.ts.)
 *
 * `seq` is a monotonically increasing cursor local to one execution server;
 * `id` is deterministic for the underlying milestone (UNIQUE), which is what
 * makes transaction retry and page replay safe.
 */
export interface NotificationOutboxEvent {
  seq: number;
  id: string;
  kind: NotificationKind;
  project_id: string;
  branch: string | null;
  /** Always set — the session the user should open, including for workflow failures. */
  session_id: string;
  workflow_run_id: string | null;
  created_at: number;
}

/** A user-scoped inbox row on the user-facing server. */
export interface Notification {
  id: string;
  user_id: string;
  kind: NotificationKind;
  project_id: string;
  branch: string | null;
  session_id: string | null;
  workflow_run_id: string | null;
  title: string;
  body: string | null;
  created_at: number;
  read_at: number | null;
}

/**
 * Where a newly mapped remote session starts importing milestones.
 * `from_start` (sequence zero) is for sessions this front just created — they
 * have no unrelated history, and starting at zero closes the race where the
 * session completes before its mapping row lands. `from_now` is for sessions
 * *discovered* (search, listing, opening an existing worker session): their
 * first sync records the worker's current head without importing anything, so
 * a fresh front database attached to a long-lived worker can't turn months of
 * history into unread notifications and a sound storm.
 */
export type NotificationSyncStart = "from_start" | "from_now";

export interface RemoteSessionMapping {
  local_session_id: string;
  project_id: string;
  remote_server_id: string;
  remote_session_id: string;
  branch: string | null;
  /** Hub-side checkout identity; never a worker database UUID. */
  workspace_checkout_id: string | null;
  notification_sync_start: NotificationSyncStart;
  /** Epoch ms through which periodic notification sync polls this mapping. */
  notification_watch_until: number | null;
}

export interface RemoteSessionCreationIntent {
  local_session_id: string;
  remote_session_id: string;
  project_id: string;
  remote_server_id: string;
  branch: string | null;
  remote_path: string;
  permission_mode: "plan" | "edit";
  agent_type: string | null;
  model: string | null;
  force: boolean;
  user_id: string | null;
  operation_kind: "new" | "branch";
  source_remote_session_id: string | null;
  up_to_entry_index: number | null;
  status: "pending" | "confirmed";
  error: string | null;
  created_at: string;
  updated_at: string;
  /** Lifecycle adapter's operation key; null for legacy `/new` intents. */
  prepare_operation_id: string | null;
  prepared_at: number | null;
  /** Frozen cross-remote grant context for the first proxied instruction (§6). */
  first_turn_grant_context: string | null;
}

export interface RemoteReviewerCreationIntent {
  local_reviewer_session_id: string;
  remote_reviewer_session_id: string;
  remote_run_id: string;
  project_id: string;
  remote_server_id: string;
  branch: string | null;
  remote_path: string;
  source_remote_session_id: string;
  review_focus: string | null;
  source_turn_end_index: number | null;
  review_span: ReviewSpan;
  review_context_mode: "briefed" | "blind" | null;
  /** Review loop cap the run must be created with; null = single-pass. Survives a replay. */
  loop_max_rounds: number | null;
  agent_type: string;
  intent_brief: string | null;
  user_id: string | null;
  status: "pending" | "confirmed";
  error: string | null;
  created_at: string;
  updated_at: string;
}

export type AgentSessionStatus = 'running' | 'stopped' | 'error';

/**
 * Prepared-session lifecycle (design §5.1). `pending_first_turn` is an
 * identity that has not accepted its first instruction: no process, no
 * resident slot, invisible to every list projection. `activation_uncertain`
 * is the honest crash outcome — the first user entry is persisted but stdin
 * delivery cannot be proven — and is visible with a warning, never re-sent.
 * `expired` is a tombstone kept through the replay window so a late replay of
 * the same operation gets 410 instead of a second session.
 */
export type AgentSessionLifecycleState =
  | 'pending_first_turn'
  | 'active'
  | 'activation_uncertain'
  | 'expired';

/** Lifecycle states that ordinary projections (sidebar, search, alive, retention) may see. */
export const VISIBLE_LIFECYCLE_STATES: readonly AgentSessionLifecycleState[] = ['active', 'activation_uncertain'];

/** Full lifecycle view of one row; only the lifecycle service and owners read it. */
export interface AgentSessionLifecycleRow {
  id: string;
  project_id: string;
  branch: string;
  workspace_checkout_id: string | null;
  status: AgentSessionStatus;
  permission_mode: string | null;
  agent_type: string | null;
  model: string | null;
  lifecycle_state: AgentSessionLifecycleState;
  purpose: string;
  owner_kind: string | null;
  owner_id: string | null;
  prepare_operation_id: string | null;
  pending_expires_at: number | null;
  activated_at: number | null;
  expired_reason: string | null;
  expired_at: number | null;
  activation_key: string | null;
  activation_content_hash: string | null;
  activation_content_json: string | null;
  activation_lease_owner: string | null;
  activation_lease_expires_at: number | null;
  activation_attempt: number;
  activation_user_entry_index: number | null;
  activation_error_code: string | null;
}

export type ExpirePendingResult = 'expired' | 'already_expired' | 'lease_held' | 'not_pending' | 'not_found'
  /** Unleased pending row with first-turn evidence: marked activation_uncertain instead of expired (§8.3). */
  | 'uncertain';

export interface AgentSession {
  id: string;
  project_id: string;
  branch: string;
  /** NULL only for legacy/unbound sessions pending migration. */
  workspace_checkout_id: string | null;
  status: AgentSessionStatus;
  permission_mode?: string;
  agent_type?: string;
  title?: string | null;
  /** Per-session agent model, or null/undefined to use the CLI's default. */
  model?: string | null;
  created_at: string;
  updated_at?: string;
  /** Epoch ms of the most recent user-typed message, or null if none yet. */
  last_user_message_at?: number | null;
  /** Epoch ms of the most recent successful turn completion, or null if none yet. */
  last_completed_at?: number | null;
  /** Epoch ms when the user favorited this session, or null if not favorited. */
  favorited_at?: number | null;
  /**
   * The agent CLI's own session id (Claude Code system/init session_id,
   * Codex thread/start thread.id — the uuid in its rollout filename), or
   * null before the first turn reports it. Joins this session to the CLI's
   * on-disk transcript.
   */
  native_session_id?: string | null;
  /** Entry-index namespace generation; changes only when history is reset. */
  history_epoch?: number;
  /**
   * The session this one was branched from (send-back pointer), or null.
   * May dangle after the parent is retention-deleted — readers must treat a
   * pointer whose target no longer resolves as "parent unavailable".
   */
  branched_from_session_id?: string | null;
  /** The turn_end entry index the branched copy ended at (cutoff or tail). */
  branched_from_entry_index?: number | null;
  /** Prepared-session lifecycle state (design §5.1). Legacy rows read as `active`. */
  lifecycle_state?: AgentSessionLifecycleState;
  /** Business origin of the session (SessionPurpose). */
  purpose?: string;
}

export interface SearchCatalogSessionEntry {
  id: string;                 // server-side session id (already remote-prefixed for remote targets)
  branch: string | null;      // null = main workspace (API convention)
  title: string | null;
  lastActiveAt: number | null;
  favoritedAt: number | null;
  entryCount: number;
  status?: AgentSessionStatus;
  agentType?: string | null;
  model?: string | null;
  lastUserMessageAt?: number | null;
  lastCompletedAt?: number | null;
}

export type AgentSessionActivityStatus = AgentSessionStatus | "unknown";
export type RemoteSessionActivityUpdateResult = true | "stale" | false;

/** Project Overview projection shared by local rows and cached remote rows. */
/** Optional narrowing for the recent-activity session lists. */
export interface AgentSessionActivityFilter {
  /** Exact workspace branch; null selects the branch-less main workspace. */
  branch?: string | null;
  /** Substring match against the session title. */
  titleQuery?: string;
}

/** One session whose transcript contains a content-search query. */
export interface AgentSessionContentMatch {
  sessionId: string;
  /** Entries whose stored data contains the query. */
  hitCount: number;
  /** The newest matching entries (highest index first), raw stored JSON. */
  entries: Array<{ entry_index: number; data: string }>;
}

export interface AgentSessionActivity {
  id: string;
  projectId: string;
  branch: string | null;
  status: AgentSessionActivityStatus;
  title: string | null;
  target: string;
  workspace: { target: string; branch: string | null };
  /** Exact checkout path for bound rows; null for unbound legacy rows. */
  worktreePath: string | null;
  /** Tombstone timestamp of the bound checkout, retained for historical display. */
  checkoutDeletedAt: string | null;
  /** Current state of the exact bound checkout; null for legacy rows. */
  checkoutStatus: WorkspaceCheckoutStatus | null;
  /** Makes compatibility fallback explicit instead of presenting it as a binding. */
  binding: "checkout" | "legacy";
  agentType: string | null;
  model: string | null;
  lastActiveAt: number | null;
  lastUserMessageAt: number | null;
  lastCompletedAt: number | null;
  /** When the user starred this session; null when it is not starred. */
  favoritedAt: number | null;
}

export interface SearchCatalogSnapshot {
  workspaces: Array<{ branch: string | null; worktreePath?: string }>;
  sessions: SearchCatalogSessionEntry[];
}

export interface SearchSyncState {
  project_id: string;
  target_id: string;          // "local" or remote server id
  last_success_at: number | null;
  last_attempt_at: number | null;
  last_error: string | null;
}

export interface SearchResultProjectRow {
  id: string;
  name: string;
  path: string | null;
}

export interface SearchResultWorkspaceRow {
  projectId: string;
  projectName: string;
  branch: string | null;      // null = main workspace (API convention)
}

export interface SearchResultSessionRow {
  sessionId: string;
  projectId: string;
  projectName: string;
  targetId: string;           // "local" or remote server id
  branch: string | null;      // null = main workspace (API convention)
  title: string | null;
  lastActiveAt: number | null;
  favoritedAt: number | null;
}

export interface SearchResults {
  projects: SearchResultProjectRow[];
  workspaces: SearchResultWorkspaceRow[];
  sessions: SearchResultSessionRow[];
  // Recents mode (empty query) only: favorited sessions that didn't make the
  // recency cut in `sessions`. Always [] when a query term is present.
  favorites: SearchResultSessionRow[];
}

export type WorkspaceCheckoutStatus = "creating" | "ready" | "deleting" | "error";
export type WorkspaceCheckoutPathSource = "local" | "reported" | "conventional";
export type WorkspaceStatus = WorkspaceCheckoutStatus | "archived";

export interface WorkspaceRecord {
  id: string;
  project_id: string;
  /** Empty string is the main-workspace sentinel. */
  branch: string;
  status: WorkspaceStatus;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface WorkspaceCheckoutRecord {
  id: string;
  workspace_id: string;
  target_id: string;
  worktree_path: string;
  path_source: WorkspaceCheckoutPathSource;
  expected_branch: string;
  status: WorkspaceCheckoutStatus;
  error: string | null;
  /** Non-null after the physical checkout was explicitly removed. */
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface RegisteredWorkspaceCheckout {
  workspace: WorkspaceRecord;
  checkout: WorkspaceCheckoutRecord;
}

export type WorkspaceBindingIssueReason =
  | "project_missing"
  | "workspace_missing"
  | "checkout_missing"
  | "main_not_registered"
  | "target_missing"
  | "multiple_incarnations"
  | "dangling_checkout"
  | "snapshot_mismatch";

export interface WorkspaceBindingIssue {
  kind: "local" | "remote";
  id: string;
  reason: WorkspaceBindingIssueReason;
}

export interface RetentionHold {
  kind: string;
  id: string;
}

export interface Storage {
  projects: {
    create: (opts: {
      id: string;
      name: string;
      path?: string | null;
      remote_path?: string;
      agent_mode?: ExecutionMode;
      executor_mode?: ExecutionMode;
    }, userId?: string) => Promise<Project>;
    getAll: (userId?: string) => Promise<Project[]>;
    getById: (id: string, userId?: string) => Promise<Project | undefined>;
    getByPath: (path: string) => Promise<Project | undefined>;
    update: (id: string, opts: {
      name?: string;
      path?: string | null;
      remote_path?: string | null;
      agent_mode?: ExecutionMode;
      executor_mode?: ExecutionMode;
    }, userId?: string) => Promise<Project | undefined>;
    delete: (id: string, userId?: string) => Promise<void>;
    /**
     * Owner user_id of a project, unscoped. Notification ownership is derived
     * from the *mapped local project* — never from a worker-supplied tenant id —
     * so the importer needs this lookup without a request context.
     * `remoteServers.getOwnerId` is not a substitute: a project can be owned by
     * a different user than the remote server it executes on.
     * Returns the `"local"` sentinel for solo-mode rows, undefined if absent.
     */
    getOwnerId: (projectId: string) => Promise<string | undefined>;
    /**
     * Retire a project's hub-local execution: clear `path`, point `local`
     * agent/executor modes at `targetId`, tombstone its `"local"` checkouts, drop `"local"` preview
     * links and retarget `"local"` schedules to `targetId`. The caller links
     * the directory to that machine first.
     */
    detachLocalPath: (projectId: string, targetId: string) => Promise<void>;
  };
  workspaceRegistry: {
    beginCheckout: (opts: {
      projectId: string;
      branch: string;
      targetId: string;
      worktreePath: string;
      expectedBranch: string;
      pathSource?: WorkspaceCheckoutPathSource;
    }) => Promise<RegisteredWorkspaceCheckout>;
    registerReadyCheckout: (opts: {
      projectId: string;
      branch: string;
      targetId: string;
      worktreePath: string;
      expectedBranch: string;
      pathSource?: WorkspaceCheckoutPathSource;
    }) => Promise<RegisteredWorkspaceCheckout>;
    setCheckoutStatus: (
      checkoutId: string,
      status: WorkspaceCheckoutStatus,
      error?: string | null,
    ) => Promise<void>;
    setCheckoutStatusIfCurrent: (
      checkoutId: string,
      expected: { status: WorkspaceCheckoutStatus; updatedAt: string },
      status: WorkspaceCheckoutStatus,
      error?: string | null,
      /** A worker-reported path to record in the same write, when the answer carried one. */
      path?: { worktreePath: string; pathSource: WorkspaceCheckoutPathSource },
    ) => Promise<boolean>;
    listByProject: (
      projectId: string,
      targetId?: string,
      opts?: { includeDeleted?: boolean },
    ) => Promise<RegisteredWorkspaceCheckout[]>;
    getCheckoutById: (checkoutId: string) => Promise<RegisteredWorkspaceCheckout | undefined>;
    getByProjectBranch: (
      projectId: string,
      branch: string,
      targetId: string,
    ) => Promise<RegisteredWorkspaceCheckout | undefined>;
    /**
     * Workspace row alone, with no checkout join. Configuration that belongs to
     * a workspace rather than to one of its checkouts (executors) must resolve
     * through these two, NOT through `getByProjectBranch`: that one is
     * target-scoped and inner-joins live checkouts, so it stops finding a
     * workspace as soon as its last worktree is deleted — while the workspace
     * row, and the config hanging off it, deliberately survive.
     */
    getWorkspaceById: (workspaceId: string) => Promise<WorkspaceRecord | undefined>;
    getWorkspaceByProjectBranch: (
      projectId: string,
      branch: string,
    ) => Promise<WorkspaceRecord | undefined>;
    markCheckoutDeleted: (checkoutId: string) => Promise<void>;
    /**
     * Tombstone only if the row is still exactly as the caller last saw it —
     * one conditional write, so nothing can slip in between a check and the
     * delete. Returns whether it landed.
     */
    markCheckoutDeletedIfCurrent: (
      checkoutId: string,
      expected: { status: WorkspaceCheckoutStatus; updatedAt: string },
    ) => Promise<boolean>;
  };
  mergeTargets: {
    getForBranches: (projectId: string, branches: string[]) => Promise<Map<string, string>>;
    upsert: (projectId: string, branch: string, target: string) => Promise<boolean>;
    insertIfAbsent: (projectId: string, branch: string, target: string) => Promise<boolean>;
    delete: (projectId: string, branch: string) => Promise<boolean>;
  };
  remoteServers: {
    create(server: { name: string }, userId?: string): Promise<RemoteServer>;
    getAll(userId?: string): Promise<RemoteServer[]>;
    getById(id: string, userId?: string): Promise<RemoteServer | undefined>;
    /** Trusted connect/provider lookup. Deliberately unscoped: the token is the credential. */
    getByToken(token: string): Promise<RemoteServer | undefined>;
    /** Owner user_id of a server, unscoped — for ownership checks without a request context. */
    getOwnerId(id: string): Promise<string | undefined>;
    update(
      id: string,
      opts: { name?: string; cross_remote_access?: CrossRemoteAccess; auto_upgrade?: boolean },
      userId?: string,
    ): Promise<RemoteServer | undefined>;
    /** Trusted connection-manager update, not a user-facing mutation API. */
    updateStatus(id: string, status: RemoteServerStatus): Promise<void>;
    /** Trusted connection-manager write of the version the worker reported at handshake. */
    updateWorkerVersion(id: string, version: string, capabilities: string[]): Promise<void>;
    /**
     * Trusted connection-manager write of the worker's install mode and upgrade
     * report. Both are replaced, an absent one cleared: a report reflects what
     * the worker said last, and a worker replaced by an older build says nothing.
     */
    updateWorkerUpgradeReport(id: string, report: { installMode?: WorkerInstallMode; upgrade?: WorkerUpgradeReport }): Promise<void>;
    /** Admin-only: move a machine between rollout rings. Unscoped. Returns false when the server is gone. */
    setUpgradeChannel(id: string, channel: UpgradeChannel): Promise<boolean>;
    /** Record (or with null, clear) the user's upgrade action. Owner-scoped when `userId` is given. */
    setUpgradeRequest(id: string, request: WorkerUpgradeRequest | null, userId?: string): Promise<boolean>;
    /** Current connect token, minting one on first use. Idempotent — never invalidates a token in use. */
    generateToken(id: string, userId?: string): Promise<string | undefined>;
    /** Replace the connect token with a fresh one, invalidating the previous token immediately. */
    rotateToken(id: string, userId?: string): Promise<string | undefined>;
    revokeToken(id: string, userId?: string): Promise<boolean>;
    /** Deletes the server and records its owner in a tombstone. */
    delete(id: string, userId?: string): Promise<boolean>;
    /**
     * Owner of a server deleted by `delete`, unscoped; undefined when no
     * tombstone exists (never deleted, or deleted before tombstones existed).
     */
    getDeletedOwnerId(id: string): Promise<string | undefined>;
  };
  /**
   * Which remote machines this agent session's agent may reach through the
   * cross-remote gateway (docs/cross-remote-session-grants-design.md).
   * Machine tier is the ceiling; this is the effective set. Deliberately NOT
   * consulted by `canReachRemote`, which also serves the user's own artifact
   * reads — revoking a grant must not take the user's screenshot links away.
   */
  sessionRemoteGrants: {
    /**
     * Granted remote ids for a session, oldest grant first. Grants written by
     * one `replace` share a timestamp, so their relative order is arbitrary —
     * anything user-visible sorts by machine name instead.
     */
    list(sessionId: string): Promise<string[]>;
    /** Whole-list replacement in one transaction; `[]` clears every grant. */
    replace(sessionId: string, userId: string, remoteServerIds: string[]): Promise<void>;
    deleteBySession(sessionId: string): Promise<void>;
  };
  /**
   * Preview links (docs/preview-links-design.md). `getBySlug` is unscoped on
   * purpose: the preview proxy has only a hostname and compares the row's
   * `user_id` with its cookie itself. Everything user-facing scopes by user.
   */
  previewLinks: {
    getBySlug(slug: string): Promise<PreviewLink | undefined>;
    listByProject(projectId: string, userId?: string): Promise<PreviewLink[]>;
    /** One row per (project, target, port): returns the existing link or a new slug. */
    upsert(opts: { projectId: string; targetId: string; port: number; userId: string }): Promise<PreviewLink>;
    touch(slug: string): Promise<void>;
    delete(slug: string, userId?: string): Promise<boolean>;
    /** Every link of one machine — called when a remote server is deleted. */
    deleteByTarget(targetId: string): Promise<void>;
  };
  /**
   * Machines a session's gateway calls actually ran on — the counterpart of
   * `sessionRemoteGrants` (where it may go) for where it went. This is the
   * only record of where a cross-remote artifact (`/tmp/shot.png` written by
   * `remote_bash` on another box) lives: the conversation carries the path but
   * not the machine. Lives as long as the session, unlike the audit: every
   * session delete path removes its rows (`deleteSessionSideRows`), so there
   * is no delete method here.
   */
  sessionRemoteTouches: {
    /** Upsert: first touch inserts, later ones refresh `last_used_at`. */
    record(sessionId: string, userId: string, remoteServerId: string): Promise<void>;
    /** Most recently used first. Unscoped by user in solo mode (`userId` absent). */
    list(sessionId: string, userId?: string, limit?: number): Promise<string[]>;
  };
  /**
   * Holders keeping a session out of the retention sweep (a schedule proposed
   * from it, …). Rows live on the machine that owns the session; the hub
   * computes the set and `replace`s it there. Retention-only — manual delete
   * ignores holds, and every session delete path removes them
   * (`deleteSessionSideRows`).
   */
  sessionRetentionHolds: {
    list(sessionId: string): Promise<RetentionHold[]>;
    /** Every session that currently has at least one hold. */
    listSessionIds(): Promise<string[]>;
    /** Whole-set replacement in one transaction; `[]` releases every hold. */
    replace(sessionId: string, holds: RetentionHold[]): Promise<void>;
  };
  workerRollout: {
    /**
     * Atomically read-modify-write a global setting and append the events that
     * describe the change, in one transaction. `change` may throw to abort both.
     * Users' upgrade requests for a version in `dropRequestsFor` are deleted
     * with it, whether or not their machine is online.
     */
    commit(
      settingKey: string,
      change: (current: string | undefined) => { value: string; events: NewWorkerRolloutEvent[]; dropRequestsFor: string[] },
    ): Promise<string>;
    /**
     * Oldest first. With `afterSeq`, the first `limit` events after it;
     * without, the most recent `limit`.
     */
    listEvents(opts: { afterSeq?: number; limit: number }): Promise<WorkerRolloutEvent[]>;
    /** Reported rollbacks per version: how many, and on how many machines. */
    rollbackCounts(): Promise<Array<{ version: string; rollbacks: number; machines: number }>>;
    /** This machine's recorded rollbacks. */
    rollbacksOf(serverId: string): Promise<Array<{ version: string; rolledBackAt?: number }>>;
  };
  llmUsage: {
    insert(entry: LlmUsageEntry): Promise<void>;
    /** Known cost (nano-USD) of one user's calls at or after `since`. */
    costSince(userId: string, since: Date, keySource?: LlmKeySource): Promise<number>;
    /** Input + output tokens of one user's calls at or after `since` whose cost is unknown. */
    unpricedTokensSince(userId: string, since: Date, keySource?: LlmKeySource): Promise<number>;
    /** Aggregate over [from, to), grouped by the given keys (none = one total row). */
    summarize(from: Date, to: Date, groupBy: LlmUsageGroupKey[]): Promise<LlmUsageSummaryRow[]>;
  };
  crossRemoteAudit: {
    insert(entry: CrossRemoteAuditEntry): Promise<void>;
    listByTarget(targetRemoteId: string, limit?: number): Promise<CrossRemoteAuditRow[]>;
    /**
     * Delete rows created before `cutoff`, oldest first, at most `limit` per
     * call so the caller can yield between batches. Returns the number removed;
     * fewer than `limit` means nothing older is left.
     */
    pruneBefore(cutoff: Date, limit: number): Promise<number>;
  };
  projectRemotes: {
    getByProject(projectId: string): Promise<ProjectRemoteWithServer[]>;
    /** The remotes of several projects in one read, each project's in its own primary-first order. */
    listByProjects(projectIds: string[]): Promise<ProjectRemoteWithServer[]>;
    getByProjectAndServer(projectId: string, remoteServerId: string): Promise<ProjectRemoteWithServer | undefined>;
    /** Distinct ids of projects linked to this remote server (status-event fan-out). */
    listProjectIdsByServer(remoteServerId: string): Promise<string[]>;
    add(opts: {
      project_id: string;
      remote_server_id: string;
      remote_path: string;
      sort_order?: number;
    }): Promise<ProjectRemote>;
    update(id: string, opts: {
      remote_path?: string;
      sort_order?: number;
    }, projectId?: string): Promise<ProjectRemote | undefined>;
    setPrimary(projectId: string, remoteId: string): Promise<boolean>;
    remove(id: string, projectId?: string): Promise<boolean>;
    /**
     * Unlink guarded by usage, counted and deleted in one transaction.
     *
     * - `reachable && !force`: the machine's registry was just reconciled, so
     *   the count is authoritative. Any usage → `in-use`, nothing deleted.
     * - `!reachable && !force`: the count is only what the hub last knew.
     *   Always answers `in-use` (even with empty usage) so the route can show
     *   it as "last known" and ask; nothing deleted.
     * - `force`: delete regardless. Callers only pass it when `!reachable` —
     *   confirmed usage has no override.
     */
    removeGuarded(id: string, projectId: string, opts: { force: boolean; reachable: boolean }): Promise<ProjectRemoteRemoveOutcome>;
    /** Record that the remote's complete worktree list has just been registered. */
    markWorktreesSynced(projectId: string, remoteServerId: string): Promise<void>;
  };
  executors: {
    create: (opts: { id: string; project_id: string; workspace_id: string; name: string; command: string; executor_type?: ExecutorType; prompt_provider?: PromptProvider | null; cwd?: string; pty?: boolean; lifecycle?: ExecutorLifecycle }) => Promise<Executor>;
    getByProjectId: (projectId: string) => Promise<Executor[]>;
    getByWorkspaceId: (workspaceId: string) => Promise<Executor[]>;
    getById: (id: string) => Promise<Executor | undefined>;
    update: (id: string, opts: { name?: string; command?: string; executor_type?: ExecutorType; prompt_provider?: PromptProvider | null; cwd?: string | null; pty?: boolean; lifecycle?: ExecutorLifecycle; disabled_targets?: string[] }) => Promise<Executor | undefined>;
    /**
     * Atomically add/remove a single target from `disabled_targets` — the
     * read-modify-write of the JSON array happens inside one storage call, so
     * two concurrent toggles of *different* targets on the same executor no
     * longer risk one clobbering the other (previously a caller-side
     * read-then-write with an intervening await). Returns undefined if the
     * executor doesn't exist.
     */
    setTargetDisabled: (id: string, target: string, disabled: boolean) => Promise<Executor | undefined>;
    delete: (id: string) => Promise<void>;
    reorder: (workspaceId: string, orderedIds: string[]) => Promise<void>;
  };
  executorProcesses: {
    create: (opts: { id: string; executor_id: string; pid?: number }) => Promise<ExecutorProcess>;
    getById: (id: string) => Promise<ExecutorProcess | undefined>;
    getRunning: () => Promise<ExecutorProcess[]>;
    getLastByExecutorId: (executorId: string) => Promise<ExecutorProcess | undefined>;
    /** Most recent row per executor for the given IDs. At most one row per executorId in the result. */
    getLastByExecutorIds: (executorIds: string[]) => Promise<ExecutorProcess[]>;
    updateStatus: (id: string, status: ExecutorProcessStatus, exitCode?: number) => Promise<void>;
    updatePid: (id: string, pid: number) => Promise<void>;
    /**
     * Mark a process "killed" only if it is still recorded as "running".
     * Used by the PID-based fallback stop path (no in-memory confirmation
     * the process is still alive), so a genuine concurrent completion/failure
     * status written by the process's own exit handler around the same time
     * can't be clobbered by a stale "killed" write.
     */
    markKilledIfRunning: (id: string) => Promise<void>;
  };
  scheduledTasks: {
    /**
     * Insert a schedule. When `source` is given the write is idempotent: a
     * second create for the same (session, tool_use) pair inserts nothing and
     * returns the existing row (recognizable by `id !== opts.id`), enforced by
     * a partial unique index rather than a racy check-then-insert.
     */
    create: (opts: { id: string; project_id: string; name: string; cron_expr: string; timezone: string; run_type: ScheduledTaskRunType; prompt_provider?: PromptProvider | null; content: string; cwd_mode: ScheduledTaskCwdMode; branch?: string | null; directory?: string | null; timeout_seconds?: number; enabled?: boolean; target?: string; source?: { session_id: string; tool_use_id: string } | null }) => Promise<ScheduledTask>;
    /** Project-scoped provenance lookup backing the proposal card's state recovery. */
    getBySource: (projectId: string, sessionId: string, toolUseId: string) => Promise<ScheduledTask | undefined>;
    /** Ids of every schedule proposed from a session — its retention holders. */
    listIdsBySourceSession: (sessionId: string) => Promise<string[]>;
    getByProjectId: (projectId: string) => Promise<ScheduledTask[]>;
    /** Stable project-scoped list capped in SQL. */
    listByProject: (projectId: string, limit: number) => Promise<ScheduledTask[]>;
    getById: (id: string) => Promise<ScheduledTask | undefined>;
    getAllEnabled: () => Promise<ScheduledTask[]>;
    /** Indexed minimum across every enabled schedule in the project. */
    getEarliestNextRunAt: (projectId: string) => Promise<string | null>;
    /** Recompute after startup or a cron firing advances the next occurrence. */
    refreshNextRunAt: (id: string) => Promise<string | null>;
    update: (id: string, opts: { name?: string; cron_expr?: string; timezone?: string; enabled?: boolean; run_type?: ScheduledTaskRunType; prompt_provider?: PromptProvider | null; content?: string; cwd_mode?: ScheduledTaskCwdMode; branch?: string | null; directory?: string | null; timeout_seconds?: number; target?: string }) => Promise<ScheduledTask | undefined>;
    delete: (id: string) => Promise<void>;
  };
  scheduledTaskRuns: {
    create: (opts: { id: string; schedule_id: string; status?: ScheduledTaskRunStatus; process_id?: string | null }) => Promise<ScheduledTaskRun>;
    claimStart: (opts: { id: string; scheduleId: string; processId: string; ownerToken: string; effectFingerprint: string; leaseMs?: number }) => Promise<
      "claimed" | "retry" | "existing" | "occupied" | "conflict"
    >;
    claimManualRequest: (opts: { requestId: string; runId: string; projectId: string; scheduleId: string; sourceRunId?: string | null }) => Promise<"claimed" | "existing" | "conflict">;
    getManualRequest: (requestId: string) => Promise<ScheduledTaskRunRequest | undefined>;
    /** Fill a legacy request's immutable outcome from its terminal run, if one still exists. */
    backfillManualRequestOutcome: (requestId: string) => Promise<ScheduledTaskRunRequest | undefined>;
    heartbeat: (id: string, ownerToken: string, leaseMs?: number) => Promise<boolean>;
    markRunning: (id: string, claimedProcessId: string, processId?: string, ownerToken?: string) => Promise<boolean>;
    /** Insert a terminal pre-start failure only if the run identity is still unused. */
    failBeforeStart: (opts: { id: string; scheduleId: string; output: string }) => Promise<boolean>;
    getById: (id: string) => Promise<ScheduledTaskRun | undefined>;
    /** Newest runs across schedules belonging to exactly one project; output/report omitted. */
    listRecentByProject: (projectId: string, limit: number) => Promise<ScheduledTaskRun[]>;
    /** Newest Project Overview rows, joined to schedule context with only a bounded report preview. */
    getRecentByProject: (projectId: string, limit: number) => Promise<ScheduledTaskRunActivity[]>;
    /** Newest failed/timeout Project Overview rows, independent of the recent-runs card window. */
    getAttentionByProject: (projectId: string, limit: number) => Promise<ScheduledTaskRunActivity[]>;
    countByProjectStatuses: (projectId: string, statuses: ScheduledTaskRunStatus[]) => Promise<number>;
    /** Newest first. Never includes the output column (always null) — use getById for output. */
    getByScheduleId: (scheduleId: string, limit?: number) => Promise<ScheduledTaskRun[]>;
    /** Most recent run per schedule for the given IDs (output omitted). */
    getLastByScheduleIds: (scheduleIds: string[]) => Promise<Record<string, ScheduledTaskRun>>;
    finish: (id: string, opts: { status: ScheduledTaskRunStatus; exit_code?: number | null; output?: string | null; report?: string | null; responseStatus?: number; responseError?: string | null }) => Promise<void>;
    /** Atomically terminalize and release a claim only for its current owner. */
    finishOwned: (id: string, ownerToken: string, opts: { status: ScheduledTaskRunStatus; exit_code?: number | null; output?: string | null; report?: string | null; responseStatus?: number; responseError?: string | null }) => Promise<boolean>;
    /** Delete all but the newest `keep` terminal runs for a schedule. */
    prune: (scheduleId: string, keep: number) => Promise<void>;
  };
  remoteExecutorProcesses: {
    insert(localProcessId: string, info: { remoteServerId: string; remoteProcessId: string; executorId: string; projectId?: string; branch?: string | null; machineId?: string | null }): Promise<void>;
    /**
     * Hard-delete a row. Use only for stale-row cleanup or transient sessions
     * (e.g. terminals). Use markFinished() when an executor process exits so
     * the row survives for "Last run" lookup and post-finish log replay.
     */
    delete(localProcessId: string): Promise<void>;
    /** Mark a row as no longer running while preserving it for history. */
    markFinished(localProcessId: string, exitCode?: number, status?: ExecutorProcessStatus): Promise<void>;
    getById(localProcessId: string): Promise<RemoteExecutorProcessRow | undefined>;
    /** Most recent row for an executor, regardless of status — used for "Last run" lookup. */
    getLastByExecutorId(executorId: string): Promise<RemoteExecutorProcessRow | undefined>;
    /**
     * Most recent row per (executor_id, remote_server_id) pair across the given
     * executor IDs. Used by the executor list endpoint to assemble per-target
     * "Last run" data in a single query.
     */
    getLastByExecutorIdsGroupedByServer(executorIds: string[]): Promise<RemoteExecutorProcessRow[]>;
    /** Only rows currently marked 'running' — used for restoration on startup/reconnect. */
    getRunning(): Promise<RemoteExecutorProcessRow[]>;
    /**
     * Running rows anchored to a specific verified machine identity. Used by
     * reverse-connect recovery to safely re-claim a machine's processes after
     * it reconnects under a new remote_servers.id.
     */
    getRunningByMachine(machineId: string): Promise<RemoteExecutorProcessRow[]>;
    /** All rows including finished — primarily for legacy callers. */
    getAll(): Promise<RemoteExecutorProcessRow[]>;
  };
  /**
   * Stable cryptographic identities for reverse-connect remote machines. Keyed
   * by public-key fingerprint so a machine remains recognizable across
   * remote_servers record recreation (new id + new token).
   */
  machineIdentity: {
    get(machineId: string): Promise<MachineIdentityRow | undefined>;
    /** Pin a fingerprint→(publicKey, owner) on first connect. No-op if present. */
    pin(machineId: string, publicKey: string, userId: string): Promise<void>;
    touch(machineId: string): Promise<void>;
    /**
     * Atomically pin-if-absent (TOFU) and verify ownership of a machine
     * fingerprint in one storage call, then touch `last_seen_at`. Closes the
     * race where two concurrent first-connects for the same fingerprint under
     * two different owners could both observe "unpinned" (via separate get()
     * calls) before either pin() landed — with this method the insert and the
     * ownership readback are one atomic step, so only one caller's userId can
     * ever win the first claim. Returns whether `userId` is the (possibly
     * just-claimed) owner, the definitive owner id either way, and whether
     * this call was the one that performed the first-time pin.
     */
    claimOrVerify(machineId: string, publicKey: string, userId: string): Promise<{ owned: boolean; ownerId: string; created: boolean }>;
  };
  agentSessions: {
    create: (opts: { id: string; project_id: string; branch: string; permission_mode?: string; agent_type?: string; model?: string | null }) => Promise<AgentSession>;
    /**
     * Validate a live ready checkout and insert the session in one transaction.
     * Passing checkoutId preserves an exact incarnation; otherwise the active
     * checkout is resolved from the project/branch/target tuple.
     */
    createBound: (opts: {
      id: string;
      project_id: string;
      branch: string;
      target_id: string;
      checkout_id?: string;
      permission_mode?: string;
      agent_type?: string;
      model?: string | null;
    }) => Promise<{ session: AgentSession; checkout: WorkspaceCheckoutRecord }>;
    getAll: () => Promise<AgentSession[]>;
    getById: (id: string) => Promise<AgentSession | undefined>;
    getByProjectId: (projectId: string) => Promise<AgentSession[]>;
    /** Checkout-first project enumeration; dangling bindings are excluded and NULL legacy rows use snapshots. */
    getProjectedByProjectId: (projectId: string, consumer?: WorkspaceBindingReadConsumer) => Promise<AgentSession[]>;
    /** Newest sessions for exactly one project, capped in SQL. */
    listByProject: (projectId: string, limit: number) => Promise<AgentSession[]>;
    /** Project Overview recency list; insertion order breaks sub-millisecond timestamp ties. */
    listRecentByProject: (projectId: string, limit: number) => Promise<AgentSession[]>;
    /** Checkout-first Project Overview projection. Dangling bound rows never fall back to snapshots. */
    listRecentActivityByProject: (projectId: string, limit: number, consumer?: WorkspaceBindingReadConsumer, filter?: AgentSessionActivityFilter) => Promise<AgentSessionActivity[]>;
    /**
     * Substring search over one project's visible session transcripts
     * (case-insensitive for ASCII). Sessions whose title also contains the
     * query rank first, then by hit count, then by recency. A scan, not an
     * index: callers bound `maxSessions`/`entriesPerSession`.
     */
    searchEntriesByProject: (
      projectId: string,
      query: string,
      opts: { maxSessions: number; entriesPerSession: number },
    ) => Promise<AgentSessionContentMatch[]>;
    /** Checkout-first projection for one local session; undefined for missing or dangling bindings. */
    getActivityById: (id: string, consumer?: WorkspaceBindingReadConsumer) => Promise<AgentSessionActivity | undefined>;
    /** Newest stopped/error sessions, independent of the recent-sessions card window. */
    listAttentionByProject: (projectId: string, limit: number) => Promise<AgentSession[]>;
    /** Checkout-first attention projection using the same identity rules as recent activity. */
    listAttentionActivityByProject: (projectId: string, limit: number, consumer?: WorkspaceBindingReadConsumer) => Promise<AgentSessionActivity[]>;
    /** Checkout-first starred projection, newest star first — independent of the recent-sessions window. */
    listFavoritedActivityByProject: (projectId: string, limit: number, consumer?: WorkspaceBindingReadConsumer) => Promise<AgentSessionActivity[]>;
    countRunningByProject: (projectId: string) => Promise<number>;
    /** Checkout-first running count; bound rows are scoped through their workspace. */
    countRunningActivityByProject: (projectId: string) => Promise<number>;
    /** @deprecated — use listByBranch + getLatestByBranch */
    getByBranch: (projectId: string, branch: string) => Promise<AgentSession | undefined>;
    listByBranch: (projectId: string, branch: string, consumer?: WorkspaceBindingReadConsumer) => Promise<AgentSession[]>;
    getLatestByBranch: (projectId: string, branch: string, consumer?: WorkspaceBindingReadConsumer) => Promise<AgentSession | undefined>;
    updateStatus: (id: string, status: AgentSessionStatus) => Promise<void>;
    /**
     * Update status without touching `updated_at`. Used by startup restore, where
     * bulk-resetting "running" rows to "stopped" is not a real user-facing event
     * and must not disturb the ordering used by `getLatestByBranch`.
     */
    updateStatusPreservingTimestamp: (id: string, status: AgentSessionStatus) => Promise<void>;
    updatePermissionMode: (id: string, mode: string) => Promise<void>;
    updateAgentType: (id: string, agent_type: string) => Promise<void>;
    /**
     * Set (or clear, with null) the per-session model.
     *
     * The model is otherwise fixed at creation; this exists for the one path
     * that must change it after the fact — switching a session's agent type,
     * where the inherited name is definitionally wrong (`opus` means nothing
     * to Codex) and must be cleared back to the new CLI's default. Never
     * validated, like every other model write.
     */
    updateModel: (id: string, model: string | null) => Promise<void>;
    updateTitle: (id: string, title: string | null) => Promise<void>;
    /**
     * Record which session (and turn_end entry) this one was branched from.
     * Written once at branch creation; does not touch updated_at.
     */
    setBranchedFrom: (id: string, sourceSessionId: string, entryIndex: number | null) => Promise<void>;
    /** Mark or unmark the session as favorited. Does not touch updated_at. */
    setFavorited: (id: string, favorited: boolean) => Promise<void>;
    /**
     * Record the agent CLI's own session id: updates the newest-pointer
     * column AND appends to the one-to-many history table (every
     * wake/mode-switch/restart spawns a fresh CLI session; older transcripts
     * still hold the turns that ran in them, so associations accumulate and
     * are never overwritten). Protocol bookkeeping, not user activity — does
     * not touch updated_at.
     */
    setNativeSessionId: (id: string, nativeSessionId: string, agentType: string) => Promise<void>;
    /** Every native CLI session this session has spawned, oldest first. */
    getNativeSessionIds: (id: string) => Promise<Array<{
      native_session_id: string;
      agent_type: string;
      created_at: string;
    }>>;
    touchUpdatedAt: (id: string) => Promise<void>;
    /** Set last_user_message_at to the given epoch-ms timestamp. */
    markUserMessage: (id: string, timestampMs: number) => Promise<void>;
    /** Set last_completed_at to the given epoch-ms timestamp. */
    markCompleted: (id: string, timestampMs: number) => Promise<void>;
    /** Atomically advance the entry-index namespace before destructive clear. */
    incrementHistoryEpoch: (id: string) => Promise<number>;
    delete: (id: string) => Promise<void>;
    upsertEntry: (sessionId: string, entryIndex: number, data: string) => Promise<void>;
    /**
     * Persist a `turn_end` entry and its optional attention milestone in ONE
     * transaction. Used only for turn_end — ordinary entry persistence stays on
     * `upsertEntry`.
     *
     * The milestone must be tied to the durable state that PROVES it: a
     * committed turn_end with no outbox row would lose the notification
     * forever, and an outbox row with no turn_end would notify about a turn
     * that never closed. Both writes are idempotent (entry upsert on
     * (session_id, entry_index), outbox on its deterministic id), so retrying
     * the whole operation is safe.
     */
    upsertTurnEndWithOutbox: (opts: {
      sessionId: string;
      entryIndex: number;
      entryData: string;
      outbox?: Omit<NotificationOutboxEvent, "seq">;
    }) => Promise<void>;
    getEntries: (sessionId: string) => Promise<Array<{ entry_index: number; data: string }>>;
    /**
     * One page of a session's entries in DESCENDING index order, strictly
     * before `beforeIndex` (null = start at the tail).
     *
     * Exists so a caller that only needs the tail — crash repair walking back
     * to the previous turn boundary — never pays for the whole transcript
     * (docs/plans/2026-09-05-session-history-lazy-hydration-b.md §2.3).
     */
    getEntriesBefore: (
      sessionId: string,
      beforeIndex: number | null,
      limit: number,
    ) => Promise<Array<{ entry_index: number; data: string }>>;
    deleteEntries: (sessionId: string) => Promise<void>;
    countEntries: () => Promise<Array<{ session_id: string; cnt: number }>>;
    /**
     * Per-session entry count and highest index, for EVERY session, in one
     * aggregate query that never reads the `data` column.
     *
     * This is what lets startup restore build a session's runtime state
     * without its transcript: `count`/`max` over the (session_id, entry_index)
     * index is a scan of keys, not of the ~500 MB of JSON they point at.
     */
    getEntryMetaAll: () => Promise<Array<{ session_id: string; cnt: number; max_index: number }>>;
    /**
     * One bounded page of retention candidates, oldest first
     * (docs/plans/2026-08-08-session-retention.md §1.2). The predicate —
     * expired, not favorited, not running, not a participant of an active
     * workflow run — lives in SQL so it can be reused verbatim by
     * `deleteIfExpired`, which is what makes the TOCTOU re-check exact.
     *
     * `after` is a keyset cursor within ONE sweep: pass the previous page's
     * last `(activity_at, id)` so skipped candidates can't be re-read forever
     * (§1.3). It is never persisted.
     */
    listRetentionCandidates: (opts: {
      cutoff: number;
      limit: number;
      after?: { activityAt: number; id: string };
    }) => Promise<Array<{ id: string; project_id: string; branch: string | null; activity_at: number }>>;
    /**
     * Conditional single-statement delete: removes the session row (children
     * follow via ON DELETE CASCADE) only while it still satisfies the full
     * retention predicate. Returns false when the row was rescued in the
     * meantime — favorited, woken, retitled, or enrolled in a workflow run —
     * in which case the caller must skip every side effect (§1.5).
     */
    deleteIfExpired: (id: string, cutoff: number) => Promise<boolean>;
    /** Atomic exact-id cleanup used after a newly-created session rejects its first instruction. */
    deleteIfEmpty: (id: string) => Promise<boolean>;
    /**
     * Every session id this project owns — the hub-reconciliation source of
     * truth (§3.1). Deliberately unfiltered: no sidebar-visibility rule, no
     * "has entries" test. The search catalog looks like the same data but is
     * NOT usable here — it requires `EXISTS agent_session_entries`, so a
     * freshly created session is absent from it and would be reconciled away
     * as if the worker had deleted it.
     */
    listIdsByProject: (projectId: string) => Promise<string[]>;

    // ---- Prepared-session lifecycle (design §6, §8, §11). Only
    // AgentSessionLifecycleService calls these; routes and managers go
    // through it. Every state change is a single-statement CAS so two
    // concurrent callers can never both win. ----

    /**
     * Insert a `pending_first_turn` row bound to a ready checkout: identity
     * only — no process, no resident slot, not visible to any projection.
     * Unique on `prepare_operation_id` (a concurrent duplicate throws).
     */
    createPending: (opts: {
      id: string;
      project_id: string;
      branch: string;
      target_id: string;
      checkout_id?: string;
      permission_mode: string;
      agent_type: string;
      model: string | null;
      purpose: string;
      owner_kind: string | null;
      owner_id: string | null;
      prepare_operation_id: string;
      pending_expires_at: number;
    }) => Promise<{ session: AgentSession; checkout: WorkspaceCheckoutRecord }>;
    /** Exact-id lifecycle read, regardless of state. */
    getLifecycleById: (id: string) => Promise<AgentSessionLifecycleRow | undefined>;
    /** Replay anchor for prepare/start: the row a prepare operation produced, in any state. */
    getLifecycleByPrepareOperationId: (operationId: string) => Promise<AgentSessionLifecycleRow | undefined>;
    /**
     * Claim the first-instruction activation: only a `pending_first_turn` row
     * with no live lease (`activation_lease_expires_at` null or <= now) can be
     * claimed. Sets key/hash/payload/lease, bumps attempt. False = lost the CAS.
     */
    claimActivation: (opts: {
      id: string;
      activationKey: string;
      contentHash: string;
      contentJson: string;
      leaseOwner: string;
      leaseExpiresAt: number;
      now: number;
    }) => Promise<boolean>;
    /** Extend a lease this owner still holds; false when the lease was lost. */
    renewActivationLease: (opts: { id: string; leaseOwner: string; leaseExpiresAt: number }) => Promise<boolean>;
    /**
     * Give a pending row back (no delivery side effect happened): clears the
     * lease, keeps key/hash/payload so the same key can retry. Without
     * `expectLeaseOwner` (recovery) the lease is cleared unconditionally.
     */
    releaseActivationLease: (opts: { id: string; expectLeaseOwner?: string; errorCode: string | null }) => Promise<boolean>;
    /** Record the persisted first user entry — written BEFORE the stdin write (§8.2). */
    /** Evidence line (§8.2); applies only while `leaseOwner` holds a lease still valid at `now`. */
    setActivationUserEntryIndex: (opts: { id: string; leaseOwner: string; entryIndex: number; now: number }) => Promise<boolean>;
    /**
     * pending → active (and runtime status), clearing the lease. With
     * `expectLeaseOwner` it is the activation's own commit; without, recovery
     * promotes a row whose entries prove the agent already ran.
     */
    completeActivation: (opts: { id: string; expectLeaseOwner?: string; activatedAt: number; status: AgentSessionStatus }) => Promise<boolean>;
    /** pending → activation_uncertain: user entry persisted, delivery unprovable. Never auto-resent. */
    markActivationUncertain: (opts: { id: string; expectLeaseOwner?: string; errorCode: string }) => Promise<boolean>;
    /**
     * pending (no live lease) → expired tombstone. The result names why the
     * CAS did not apply so cancel can answer 404/409/410 precisely.
     */
    expirePending: (opts: { id: string; reason: string; now: number }) => Promise<ExpirePendingResult>;
    /** TTL: expire every unleased pending row past `pending_expires_at`. Returns the count. */
    expirePendingOlderThan: (opts: { now: number; limit: number }) => Promise<number>;
    /** Pending rows that still carry a lease — the recovery worklist (§8.3). */
    listPendingWithLease: () => Promise<AgentSessionLifecycleRow[]>;
    /** Physically delete tombstones whose `expired_at` is past the replay window. */
    deleteExpiredTombstones: (opts: { cutoff: number; limit: number }) => Promise<number>;
    /** Drop the first-instruction payload of long-active rows; hash and outcome stay. */
    clearActivationPayloads: (opts: { cutoff: number; limit: number }) => Promise<number>;
  };
  agentInstructionDeliveries: {
    claim: (opts: {
      sessionId: string; idempotencyKey: string; contentHash: string; claimToken: string; leaseMs?: number;
    }) => Promise<"claimed" | "sent" | "busy" | "conflict">;
    markSent: (opts: {
      sessionId: string; idempotencyKey: string; claimToken: string;
    }) => Promise<boolean>;
    renewClaim: (opts: {
      sessionId: string; idempotencyKey: string; claimToken: string; leaseMs?: number;
    }) => Promise<boolean>;
    release: (opts: {
      sessionId: string; idempotencyKey: string; claimToken: string;
    }) => Promise<void>;
  };
  remoteSessionMappings: {
    /**
     * `notificationSyncStart` is applied ON INSERT ONLY (default `from_now`).
     * A re-upsert — reconnect re-mapping, or reusing a reviewer session for a
     * second review — must never reset the policy, the watch boundary, or the
     * import cursor, or the reused session would replay its whole history.
     */
    upsert: (
      localSessionId: string,
      projectId: string,
      remoteServerId: string,
      remoteSessionId: string,
      branch: string | null,
      notificationSyncStart?: NotificationSyncStart,
    ) => Promise<void>;
    upsertBound: (opts: {
      localSessionId: string;
      projectId: string;
      remoteServerId: string;
      remoteSessionId: string;
      branch: string | null;
      checkoutId: string;
      notificationSyncStart?: NotificationSyncStart;
    }) => Promise<void>;
    getAll: () => Promise<RemoteSessionMapping[]>;
    /**
     * Every mapping plus whether its project_remotes link (and that link's
     * remote_servers row) still exists — the boot hydrate in one query
     * instead of one projectRemotes lookup per mapping.
     */
    getAllWithLinkState: () => Promise<Array<RemoteSessionMapping & { linked: boolean }>>;
    /** Persisted remote mappings for exactly one project, capped in SQL. */
    listByProject: (projectId: string, limit: number, consumer?: WorkspaceBindingReadConsumer) => Promise<RemoteSessionMapping[]>;
    /** Mappings whose own project_id is this project — the rows a project delete removes. */
    countByProject: (projectId: string) => Promise<number>;
    getByLocal: (localSessionId: string) => Promise<RemoteSessionMapping | undefined>;
    /** Mapping only while its exact project-to-remote association still exists. */
    getAuthorizedByLocal: (localSessionId: string, projectId: string, consumer?: WorkspaceBindingReadConsumer) => Promise<RemoteSessionMapping | undefined>;
    /**
     * Mappings in the project whose `?session=` alias is `alias` (project-scoped
     * the same way as getAuthorizedByLocal). Normally one; more than one is an
     * alias collision the caller must not guess through.
     */
    listAuthorizedByUrlAlias: (alias: string, projectId: string) => Promise<RemoteSessionMapping[]>;
    /** Resolve the local target of a milestone the worker reported. */
    getByRemote: (remoteServerId: string, remoteSessionId: string) => Promise<RemoteSessionMapping | undefined>;
    /** Move `notification_watch_until` forward (never backward). */
    extendNotificationWatch: (localSessionId: string, until: number) => Promise<void>;
    /**
     * Mappings periodic notification sync should poll. `includeExpired: false`
     * (ordinary polling) returns only mappings whose watch window is still
     * open, so a server with years of historical mappings doesn't poll them
     * forever. `includeExpired: true` is the bounded startup / remote-online
     * sweep, which must still recover durable events produced during downtime.
     */
    getNotificationSyncCandidates: (opts: { now: number; includeExpired: boolean }, consumer?: WorkspaceBindingReadConsumer) => Promise<RemoteSessionMapping[]>;
    /**
     * Also deletes the mapping's notification sync cursor. Returns whether a
     * row was actually removed.
     *
     * `expect` makes the delete conditional on the mapping still pointing at
     * exactly that remote session — the linearization point reconciliation
     * needs (docs/plans/2026-08-08-session-retention.md §3.1). Checking the
     * triple in the caller and then deleting unconditionally is not enough: a
     * reconnect can re-map the same local id in between, and the unconditional
     * delete would take the fresh mapping down with the stale one. Callers
     * that genuinely mean "forget this handle whatever it points at" (the user
     * pressing delete) omit `expect`.
     */
    delete: (
      localSessionId: string,
      expect?: { remoteServerId: string; remoteSessionId: string },
    ) => Promise<boolean>;
    isTitleResolved: (localSessionId: string) => Promise<boolean>;
    markTitleResolved: (localSessionId: string) => Promise<void>;
  };
  remoteSessionCreationIntents: {
    begin: (intent: {
      localSessionId: string;
      remoteSessionId: string;
      projectId: string;
      remoteServerId: string;
      branch: string | null;
      remotePath: string;
      permissionMode: "plan" | "edit";
      agentType?: string | null;
      model?: string | null;
      force?: boolean;
      userId?: string | null;
      operationKind?: "new" | "branch";
      sourceRemoteSessionId?: string | null;
      upToEntryIndex?: number | null;
      /** Lifecycle prepare/start: stable caller key (unique). */
      prepareOperationId?: string | null;
    }) => Promise<RemoteSessionCreationIntent>;
    confirm: (localSessionId: string) => Promise<void>;
    discard: (localSessionId: string) => Promise<void>;
    recordError: (localSessionId: string, error: string) => Promise<void>;
    /**
     * Pending legacy intents to replay as `/new`. Lifecycle intents (those
     * with a `prepare_operation_id`) are excluded: their worker-side row is
     * inert until the caller retries with the same key, and replaying them
     * here would spawn behind the lifecycle's back.
     */
    listPending: (remoteServerId?: string) => Promise<RemoteSessionCreationIntent[]>;
    getByLocal: (localSessionId: string) => Promise<RemoteSessionCreationIntent | undefined>;
    getByPrepareOperationId: (operationId: string) => Promise<RemoteSessionCreationIntent | undefined>;
    /** Worker acknowledged the prepare (or the legacy create). */
    markPrepared: (localSessionId: string, preparedAt: number) => Promise<void>;
    /** Hub GC: drop unconfirmed lifecycle intents whose worker row has long since expired. */
    discardStaleLifecycleIntents: (opts: { cutoff: number; limit: number }) => Promise<number>;
    /**
     * Freeze the cross-remote grant context used for this session's first
     * proxied instruction. Write-once (`WHERE first_turn_grant_context IS
     * NULL`): every retry of the same activation must send byte-identical
     * text, or the worker's content hash rejects it as an idempotency
     * conflict. Returns the text now stored, which for a second caller is the
     * first caller's, not its own.
     */
    setFirstTurnGrantContext: (localSessionId: string, text: string) => Promise<string | undefined>;
  };
  remoteReviewerCreationIntents: {
    begin: (intent: {
      localReviewerSessionId: string;
      remoteReviewerSessionId: string;
      remoteRunId: string;
      projectId: string;
      remoteServerId: string;
      branch: string | null;
      remotePath: string;
      sourceRemoteSessionId: string;
      reviewFocus?: string | null;
      sourceTurnEndIndex?: number | null;
      reviewSpan: ReviewSpan;
      reviewContextMode?: "briefed" | "blind" | null;
      loopMaxRounds?: number | null;
      agentType: string;
      intentBrief?: string | null;
      userId?: string | null;
    }) => Promise<RemoteReviewerCreationIntent>;
    confirm: (localReviewerSessionId: string) => Promise<void>;
    discard: (localReviewerSessionId: string) => Promise<void>;
    recordError: (localReviewerSessionId: string, error: string) => Promise<void>;
    listPending: (remoteServerId?: string) => Promise<RemoteReviewerCreationIntent[]>;
  };
  workspaceBindingMigration: {
    /**
     * Local projects that still own unbound sessions, with their on-disk path.
     *
     * Deliberately NOT `projects.getAll()`: that excludes `path:*` pseudo
     * projects, which is right for a user-facing list but wrong here — on a
     * worker every project is one, so the registry sync would find nothing to
     * do. Scoping to projects that actually have unbound rows also keeps the
     * sweep off every other project's worktree listing.
     */
    listUnboundLocalProjects: () => Promise<Array<{ id: string; path: string }>>;
    backfill: (opts: {
      kind: "local" | "remote";
      dryRun?: boolean;
      batchSize?: number;
      afterId?: string;
    }) => Promise<{
      scanned: number;
      updated: number;
      nextCursor: string | null;
      reasons: Record<WorkspaceBindingIssueReason, number>;
      issues: WorkspaceBindingIssue[];
    }>;
    diagnose: () => Promise<{
      unboundLocal: number;
      unboundRemote: number;
      danglingLocal: number;
      danglingRemote: number;
      localSnapshotMismatch: number;
      remoteSnapshotMismatch: number;
      conventionalRemoteCheckouts: number;
      reasons: Record<WorkspaceBindingIssueReason, number>;
      issues: WorkspaceBindingIssue[];
    }>;
  };
  /**
   * Durable milestone outbox of *this* server, written in the same transaction
   * as the state that proves the milestone (turn_end / workflow transition).
   * Present on every server that executes work — a worker's outbox is pulled by
   * the front through /api/notification-outbox/query; a front's own outbox is
   * drained locally by NotificationService.
   */
  notificationOutbox: {
    /**
     * Insert with ON CONFLICT(id) DO NOTHING. Returns the assigned `seq` and
     * whether this call was the one that inserted (false = deterministic retry
     * or replay of an already-recorded milestone).
     */
    insert: (event: Omit<NotificationOutboxEvent, "seq">) => Promise<{ inserted: boolean; seq: number | null }>;
    /** Ordered page across all sessions — the local drain path. */
    listAfter: (afterSeq: number, limit: number) => Promise<NotificationOutboxEvent[]>;
    /** Ordered page for exactly one session — the remote query path. */
    listBySessionAfter: (sessionId: string, afterSeq: number, limit: number) => Promise<NotificationOutboxEvent[]>;
    /** Highest seq for a session, or 0 when it has no events. */
    headBySession: (sessionId: string) => Promise<number>;
    /** Highest seq in the whole outbox, or 0 when empty. */
    head: () => Promise<number>;
    /** Retention: drop rows created before `cutoffMs`. */
    pruneOlderThan: (cutoffMs: number) => Promise<void>;
  };
  /** User-scoped notification inbox of the user-facing server. */
  notifications: {
    /** Idempotent on `id`. Returns true only when this call inserted the row. */
    insert: (notification: Notification) => Promise<boolean>;
    /**
     * Insert an imported remote milestone and advance its per-session cursor in
     * ONE transaction. A crash between the two would otherwise either lose the
     * notification (cursor first) or need a separate reconciliation pass.
     */
    importRemote: (opts: {
      notification: Notification;
      remoteServerId: string;
      remoteSessionId: string;
      seq: number;
    }) => Promise<{ inserted: boolean }>;
    listForUser: (userId: string, opts: { limit: number; unreadOnly?: boolean }) => Promise<Notification[]>;
    /** False when the id doesn't exist OR isn't owned by `userId` — callers must not distinguish the two. */
    markRead: (id: string, userId: string) => Promise<boolean>;
    markAllRead: (userId: string) => Promise<void>;
    /** Keep every unread row and the newest `keepRead` read rows per user; delete the rest. */
    cleanup: (keepRead: number) => Promise<void>;
  };
  /** Last fully imported worker sequence per mapped remote session. */
  notificationSyncCursors: {
    get: (remoteServerId: string, remoteSessionId: string) => Promise<number | undefined>;
    getMany: (remoteServerId: string, remoteSessionIds: string[]) => Promise<Map<string, number>>;
    /** Monotonic: never moves a cursor backward. Use for IMPORT advancement. */
    set: (remoteServerId: string, remoteSessionId: string, lastSeq: number) => Promise<void>;
    /**
     * Record a `from_now` baseline exactly once. Returns true only when this
     * call created the cursor; an existing cursor is left completely untouched.
     *
     * NOT `set`: a baseline is a one-time initialization, and its value is a
     * head read at some earlier instant. Two callers can legitimately race to
     * establish it (a background sweep and `prepareForNewTurn`), and the slower
     * one's head may have been computed AFTER a new turn's milestone landed.
     * Applying that stale head would push the cursor past the milestone — and
     * because import advancement is MAX-guarded, it could never be walked back,
     * silently losing the notification forever. First writer wins; the DB
     * arbitrates, so this holds across processes too.
     */
    initializeIfAbsent: (remoteServerId: string, remoteSessionId: string, lastSeq: number) => Promise<boolean>;
  };
  searchCache: {
    /** Active workspace catalog rows for exactly one project, in stable target/branch order. */
    listWorkspacesByProject(projectId: string, limit: number): Promise<Array<{ targetId: string; branch: string | null }>>;
    listRemoteSessionActivityByProject(projectId: string, limit: number, consumer?: WorkspaceBindingReadConsumer, filter?: AgentSessionActivityFilter): Promise<AgentSessionActivity[]>;
    listRemoteSessionAttentionByProject(projectId: string, limit: number, consumer?: WorkspaceBindingReadConsumer): Promise<AgentSessionActivity[]>;
    /** Cached remote sessions the user starred, newest star first. */
    listRemoteSessionFavoritesByProject(projectId: string, limit: number, consumer?: WorkspaceBindingReadConsumer): Promise<AgentSessionActivity[]>;
    countRemoteSessionActivityByProject(projectId: string): Promise<{ running: number }>;
    /** Operator stats: fleet-wide count of remote sessions whose cached status is 'running' (= turns in flight a deploy would interrupt). */
    countRunningRemoteSessions(): Promise<number>;
    /**
     * Persist one live remote-stream transition only when the exact durable
     * mapping and project↔remote association still agree. Creates the cache
     * projection when a mapped live session was not catalogued yet.
     */
    updateRemoteSessionActivity(entry: {
      localSessionId: string; projectId: string; targetId: string; remoteSessionId: string;
      status: AgentSessionStatus; activityAt: number;
      lastUserMessageAt?: number; lastCompletedAt?: number;
    }): Promise<RemoteSessionActivityUpdateResult>;
    /** Bounded target list used to backfill pre-activity-schema cache rows. */
    listUnknownRemoteActivityTargets(userId?: string, limit?: number): Promise<Array<{
      projectId: string; targetId: string; remotePath: string;
    }>>;
    /** Fair, bounded authorized remote targets for automatic activity repair. */
    listRemoteActivityRefreshTargets(userId?: string, limit?: number): Promise<Array<{
      projectId: string; targetId: string; remotePath: string;
    }>>;
    /**
     * Reconcile one (project, target) snapshot into the cache. `collectedAt`
     * (default: now) is when the snapshot's data was collected — write-through
     * rows written at or after it are exempt from both the deletion sweep and
     * the upsert override, so an in-flight snapshot can never clobber a
     * create/delete/rename that happened while it was being fetched.
     */
    applyCatalogSnapshot(projectId: string, targetId: string, snapshot: SearchCatalogSnapshot, collectedAt?: number): Promise<void>;
    recordSyncFailure(projectId: string, targetId: string, error: string): Promise<void>;
    getSyncStates(projectIds: string[]): Promise<SearchSyncState[]>;
    /** Cached titles of remote sessions (soft-deleted rows omitted), keyed by local id. */
    getCachedSessionTitles(localSessionIds: readonly string[]): Promise<Map<string, string | null>>;
    updateCachedSessionTitle(localSessionId: string, title: string | null): Promise<void>;
    /**
     * Write-through for a star toggled through this server, so the Starred card
     * does not wait for the next catalog sync. Starring creates the projection
     * when the session is only known through its mapping; unstarring is
     * UPDATE-only (no row → nothing to hide).
     */
    updateCachedSessionFavorited(localSessionId: string, favoritedAt: number | null): Promise<void>;
    /**
     * Write-through for a remote session created via this server: surfaces it
     * in search immediately instead of after the next on-open refresh. The
     * row stays exempt from snapshot reconciliation until a snapshot collected
     * after this call confirms (or deletes) it.
     */
    noteSessionCreated(entry: {
      localSessionId: string; projectId: string; targetId: string; branch: string | null;
      title?: string | null; status?: AgentSessionStatus; agentType?: string | null;
      model?: string | null; lastUserMessageAt?: number | null; lastCompletedAt?: number | null;
    }): Promise<void>;
    /** Write-through for a remote session deleted via this server (soft-delete). */
    noteSessionDeleted(localSessionId: string): Promise<void>;
    /**
     * Cache-only tiered search across projects/workspaces/sessions, scoped to
     * `userId` (skipped in solo mode). Empty/whitespace `query` switches to
     * "recents" mode: sessions only (most-recently-active + all favorited),
     * recency-desc. Non-empty query ranks each group by match tier
     * (exact > prefix > substring), then favorited, then recency — each group
     * capped at `limitPerGroup`.
     */
    search(opts: { userId?: string; query: string; limitPerGroup: number }): Promise<SearchResults>;
  };
  settings: {
    get: (key: string) => Promise<string | undefined>;
    set: (key: string, value: string) => Promise<void>;
    delete: (key: string) => Promise<void>;
    /**
     * Atomically fetch the value for `key`, generating and persisting it via
     * `factory()` on first use (INSERT OR IGNORE + re-read, all inside one
     * storage call). Closes the race where two concurrent first-users of a
     * lazily-initialized settings value (e.g. a generated key pair) could
     * each see it missing and each generate + persist their own value, with
     * the loser's generated value silently discarded — worse, a caller that
     * cached its own locally-generated value instead of the persisted one
     * would disagree with what's on disk.
     */
    getOrCreate: (key: string, factory: () => string) => Promise<string>;
    /**
     * Atomically read-modify-write a settings JSON blob: `mergeFn` receives
     * the current raw value (or undefined if unset) and returns the new raw
     * value to persist. The read and write happen inside one storage call
     * with no intervening await, closing the lost-update race a caller's own
     * `get()` + merge-in-JS + `set()` sequence has under concurrent writers.
     * `mergeFn` may throw (e.g. on validation failure) to abort without
     * writing — the rejection propagates to the caller unchanged.
     */
    update: (key: string, mergeFn: (current: string | undefined) => string) => Promise<string>;
  };
  /**
   * Per-user settings, keyed by (userId, key). Use for user-level preferences
   * (terminal/conversation UI prefs, chat provider config incl. API keys) —
   * `settings` above stays reserved for server-level values (proxy, machine
   * identity keys, resource caps). `userId` is the Clerk user id, or the
   * "local" sentinel in no-auth solo mode — always a non-empty exact match,
   * never an optional filter (a falsy short-circuit here would silently
   * collapse tenants back onto one shared row).
   */
  userSettings: {
    get: (userId: string, key: string) => Promise<string | undefined>;
    set: (userId: string, key: string, value: string) => Promise<void>;
    /**
     * Atomic read-modify-write scoped to one user's row — same contract and
     * lost-update rationale as `settings.update` above; `mergeFn` may throw
     * to abort without writing.
     */
    update: (userId: string, key: string, mergeFn: (current: string | undefined) => string) => Promise<string>;
    /** Every user's value for `key`. */
    listByKey: (key: string) => Promise<Array<{ userId: string; value: string }>>;
    /** Delete `key` for every user; returns how many rows were removed. */
    deleteKeyForAllUsers: (key: string) => Promise<number>;
  };
  projectChatThreads: {
    create: (opts: { id: string; project_id: string; user_id: string; title: string | null }) => Promise<ProjectChatThread>;
    createWithInitialTurn: (opts: {
      id: string;
      project_id: string;
      user_id: string;
      title: string | null;
      initialTurn?: { messageId: string; workItemId: string; content: string };
    }) => Promise<ProjectChatThread>;
    createIdempotent: (opts: {
      id: string;
      project_id: string;
      user_id: string;
      title: string | null;
      create_request_id: string;
      create_payload_hash: string;
      initialTurn?: { messageId: string; workItemId: string; content: string };
    }) => Promise<{ thread: ProjectChatThread; created: boolean }>;
    listByProject: (projectId: string, userId: string, limit: number, opts?: { includeArchived?: boolean }) => Promise<ProjectChatThread[]>;
    listPageByProject: (
      projectId: string,
      userId: string,
      limit: number,
      opts?: {
        includeArchived?: boolean;
        query?: string;
        cursor?: { updatedAt: string; id: string };
      },
    ) => Promise<{ threads: ProjectChatThread[]; hasMore: boolean }>;
    /**
     * Discovery-only lookup for routes that receive no project id. Callers
     * must immediately authorize the returned project before reading or
     * mutating the thread, and mutations must use the full project/user scope.
     */
    getOwnedById: (id: string, userId: string) => Promise<ProjectChatThread | undefined>;
    getById: (id: string, projectId: string, userId: string) => Promise<ProjectChatThread | undefined>;
    update: (id: string, projectId: string, userId: string, patch: {
      title?: string | null;
      archived?: boolean;
    }) => Promise<ProjectChatThread | undefined>;
    updateTitle: (id: string, projectId: string, userId: string, title: string | null) => Promise<ProjectChatThread | undefined>;
    setTitleIfMissing: (id: string, projectId: string, userId: string, title: string) => Promise<ProjectChatThread | undefined>;
    replaceTitleIfCurrent: (id: string, projectId: string, userId: string, currentTitle: string, title: string) => Promise<ProjectChatThread | undefined>;
    archive: (id: string, projectId: string, userId: string) => Promise<ProjectChatThread | undefined>;
    unarchive: (id: string, projectId: string, userId: string) => Promise<ProjectChatThread | undefined>;
    touchUpdatedAt: (id: string, projectId: string, userId: string) => Promise<ProjectChatThread | undefined>;
    delete: (id: string, projectId: string, userId: string) => Promise<void>;
  };
  projectChatMessages: {
    append: (opts: { id: string; thread_id: string; project_id: string; user_id: string; sequence: number; type: ProjectChatMessageType; content: string }) => Promise<ProjectChatMessage | undefined>;
    listByThread: (threadId: string, projectId: string, userId: string) => Promise<ProjectChatMessage[]>;
    listPageBefore: (
      threadId: string,
      projectId: string,
      userId: string,
      opts: { beforeSequence: number | null; limit: number; maxUtf8Bytes: number },
    ) => Promise<{
      messages: ProjectChatMessage[];
      hasMore: boolean;
      nextCursor: number | null;
      newestSequence: number;
    } | undefined>;
  };
  projectChatWorkItems: {
    listRecoveryPage: (
      cursor: ProjectChatRecoveryCursor | null,
      limit: number,
    ) => Promise<{
      candidates: ProjectChatRecoveryCandidate[];
      nextCursor: ProjectChatRecoveryCursor | null;
      hasMore: boolean;
    }>;
    quarantineRecovery: (id: string, reason: string) => Promise<boolean>;
    accept: (opts: {
      id: string;
      user_message_id: string;
      thread_id: string;
      project_id: string;
      user_id: string;
      content: string;
    }) => Promise<{ workItem: ProjectChatWorkItem; userMessage: ProjectChatMessage }>;
    listNonterminal: (
      threadId: string,
      projectId: string,
      userId: string,
    ) => Promise<ProjectChatWorkItem[]>;
    markRunning: (
      id: string,
      threadId: string,
      projectId: string,
      userId: string,
    ) => Promise<ProjectChatWorkItem | undefined>;
    markAccepted: (
      id: string,
      threadId: string,
      projectId: string,
      userId: string,
      attempt: number,
    ) => Promise<ProjectChatWorkItem | undefined>;
    appendEvent: (opts: {
      id: string;
      thread_id: string;
      project_id: string;
      user_id: string;
      attempt: number;
      is_current?: () => boolean;
      message_id: string;
      type: Exclude<ProjectChatMessageType, "user" | "turn_end">;
      content: string;
    }) => Promise<ProjectChatMessage | undefined>;
    finish: (opts: {
      id: string;
      thread_id: string;
      project_id: string;
      user_id: string;
      attempt: number;
      is_current?: () => boolean;
      status: Extract<ProjectChatWorkStatus, "completed" | "stopped" | "failed">;
      error: string | null;
      turn_end_id: string;
      turn_end_content: string;
    }) => Promise<{ workItem: ProjectChatWorkItem; turnEnd: ProjectChatMessage }>;
  };
  projectChatContextRefs: {
    touch: (threadId: string, projectId: string, userId: string, entityType: ProjectChatContextEntityType, entityId: string) => Promise<ProjectChatContextRef | undefined>;
    touchMany: (
      threadId: string,
      projectId: string,
      userId: string,
      refs: Array<{ entityType: ProjectChatContextEntityType; entityId: string }>,
    ) => Promise<ProjectChatContextRef[] | undefined>;
    listByThread: (threadId: string, projectId: string, userId: string, limit?: number) => Promise<ProjectChatContextRef[]>;
    resolveExisting: (
      projectId: string,
      refs: Array<{ entity_type: ProjectChatContextEntityType; entity_id: string }>,
    ) => Promise<ResolvedProjectChatContextRef[]>;
  };
  projectChatOperations: {
    create: (opts: {
      id: string;
      thread_id: string;
      project_id: string;
      user_id: string;
      kind: ProjectChatOperationKind;
      payload_version?: 1;
      status: ProjectChatOperationStatus;
      entity_type: ProjectChatContextEntityType | null;
      entity_id: string | null;
      idempotency_key: string;
      payload: ProjectChatOperationPayload;
      error: string | null;
    }) => Promise<ProjectChatOperation | undefined>;
    getById: (
      id: string, threadId: string, projectId: string, userId: string,
    ) => Promise<ProjectChatOperation | undefined>;
    listByCorrelation: (
      projectId: string,
      entityType: ProjectChatContextEntityType,
      entityId: string,
      limit: number,
    ) => Promise<ProjectChatOperation[]>;
    listNonterminal: (afterId: string | null, limit: number) => Promise<{
      operations: ProjectChatOperation[];
      nextCursor: string | null;
      hasMore: boolean;
      malformed: number;
    }>;
    recordRetry: (id: string, threadId: string, projectId: string, userId: string, delayMs: number) => Promise<number>;
    clearRetry: (id: string, threadId: string, projectId: string, userId: string) => Promise<void>;
    announce: (opts: {
      id: string;
      thread_id: string;
      project_id: string;
      user_id: string;
      message: { id: string; content: string };
    }) => Promise<ProjectChatMessage | undefined>;
    bindCorrelation: (opts: {
      id: string;
      thread_id: string;
      project_id: string;
      user_id: string;
      entity_type: ProjectChatContextEntityType;
      entity_id: string;
    }) => Promise<ProjectChatOperation | undefined>;
    claimWorkspaceSelection: (opts: {
      id: string;
      thread_id: string;
      project_id: string;
      user_id: string;
      workspace_id: string;
      session_id: string;
      claim_token: string;
      payload: Extract<ProjectChatOperationPayload, { kind: "agent_session_create" }>;
      message: { id: string; content: string };
    }) => Promise<{
      operation: ProjectChatOperation;
      claimed: boolean;
      message?: ProjectChatMessage;
    } | undefined>;
    transition: (opts: {
      id: string;
      thread_id: string;
      project_id: string;
      user_id: string;
      status: ProjectChatOperationStatus;
      payload: ProjectChatOperationPayload;
      error: string | null;
      message: { id: string; content: string };
    }) => Promise<{ operation: ProjectChatOperation; message: ProjectChatMessage; changed: boolean } | undefined>;
  };
  tasks: {
    /**
     * With `source`, idempotent on it: a proposal item that already has a task
     * returns that task (a different id than `id` tells the caller so).
     */
    create: (opts: { id: string; project_id: string; title: string; description?: string | null; status?: TaskStatus; priority?: TaskPriority; assigned_branch?: string | null; source?: TaskSource | null; parent_id?: string | null }) => Promise<Task>;
    /**
     * `create` for each item, in order, in one transaction: positions follow
     * the list, and a failure creates none of them. Results are in input order.
     */
    createMany: (items: Parameters<Storage["tasks"]["create"]>[0][]) => Promise<Task[]>;
    /** Tasks proposed from `sessionId` whose ids its agent hasn't been told yet, oldest first. */
    listUnreportedBySourceSession: (sessionId: string) => Promise<Task[]>;
    markSourceReported: (ids: string[]) => Promise<void>;
    /** Open (todo / in_progress), unarchived tasks proposed from `sessionId` — its retention holders. */
    listOpenIdsBySourceSession: (sessionId: string) => Promise<string[]>;
    getByProjectId: (projectId: string, opts?: { includeArchived?: boolean }) => Promise<Task[]>;
    /** Project-scoped, SQL-bounded task lookup for read-only assistant tools. */
    queryByProject: (projectId: string, opts: { query?: string; status?: TaskStatus | readonly TaskStatus[]; limit: number; offset?: number }) => Promise<Task[]>;
    /** Active overview tasks ordered by in-progress, urgent, then high priority. */
    listPriorityByProject: (projectId: string, limit: number) => Promise<Task[]>;
    getById: (id: string) => Promise<Task | undefined>;
    update: (id: string, opts: { title?: string; description?: string | null; status?: TaskStatus; priority?: TaskPriority; assigned_branch?: string | null; position?: number; parent_id?: string | null }) => Promise<Task | undefined>;
    /**
     * `update` for each patch, in order, in one transaction: a missing task or
     * any failure changes none of them. Results are in input order.
     */
    updateMany: (patches: Array<{ id: string; opts: Parameters<Storage["tasks"]["update"]>[1] }>) => Promise<Task[]>;
    /**
     * Undo an update field by field, but only where the field still holds
     * what that update wrote — a later edit wins over the undo. A task that
     * no longer exists is skipped. Parent restores are judged together against
     * the tree they produce; one that would point at a missing task or form a
     * cycle is skipped. One transaction.
     */
    revertIfUnchanged: (reverts: Array<{ id: string; fields: Array<{ field: TaskRevertField; written: unknown; restore: unknown }> }>) => Promise<void>;
    archive: (id: string) => Promise<Task | undefined>;
    unarchive: (id: string) => Promise<Task | undefined>;
    /** Its sub-tasks become top-level rather than going with it. */
    delete: (id: string) => Promise<void>;
    reorder: (projectId: string, orderedIds: string[]) => Promise<void>;
    /**
     * Atomically complete the FIRST non-archived task assigned to `branch`
     * (same selection order as `getByProjectId` — position ASC), but only if
     * that first match isn't already "done". If the first-by-position match
     * is done, this is a no-op even when a later-positioned assigned task
     * exists that isn't — exactly matching the original `getByProjectId` +
     * `.find()` + status-guard call site. Used by session-completion
     * auto-close, which previously did that sequence across two awaits — a
     * concurrent edit to the found task (reassignment, cancellation) in that
     * window would have been silently overwritten back to "done". Returns
     * the updated task, or undefined if nothing was completed.
     */
    completeIfAssigned: (projectId: string, branch: string) => Promise<Task | undefined>;
  };
  rules: {
    create: (opts: { id: string; project_id: string; branch: string | null; name: string; content: string; enabled?: boolean }) => Promise<Rule>;
    getByWorkspace: (projectId: string, branch: string | null) => Promise<Rule[]>;
    getById: (id: string) => Promise<Rule | undefined>;
    update: (id: string, opts: { name?: string; content?: string; enabled?: boolean; position?: number }) => Promise<Rule | undefined>;
    delete: (id: string) => Promise<void>;
    reorder: (projectId: string, branch: string | null, orderedIds: string[]) => Promise<void>;
  };
  commands: {
    create: (opts: { id: string; project_id: string; branch: string | null; name: string; content: string }) => Promise<Command>;
    getByWorkspace: (projectId: string, branch: string | null) => Promise<Command[]>;
    getById: (id: string) => Promise<Command | undefined>;
    update: (id: string, opts: { name?: string; content?: string; position?: number }) => Promise<Command | undefined>;
    delete: (id: string) => Promise<void>;
  };
  workflowRuns: {
    create(opts: {
      id: string;
      project_id: string;
      branch: string | null;
      source_session_id: string;
      source_turn_end_index: number;
      review_focus: string | null;
      review_target: string | null;
      reviewer_session_id?: string | null;
      review_span?: ReviewSpan;
      /** Initial status; defaults to "waiting_reviewer" (single-shot start). */
      status?: Extract<WorkflowRunStatus, "preparing" | "waiting_reviewer" | "waiting_resume">;
      error?: string | null;
      loop_id?: string | null;
      round?: number;
      max_rounds?: number | null;
      kind?: WorkflowRunKind;
      params?: string | null;
    }): Promise<WorkflowRun>;
    /** The one active run of a loop (review or repeat), if any. */
    getActiveInLoop(loopId: string): Promise<WorkflowRun | undefined>;
    getById(id: string): Promise<WorkflowRun | undefined>;
    getActive(projectId: string, branch: string | null): Promise<WorkflowRun[]>;
    /** Finished runs whose card the user has not closed yet (`awaiting_dismissal`). */
    getAwaitingDismissal(projectId: string, branch: string | null): Promise<WorkflowRun[]>;
    /** Close one finished run's card. False = no such card (never set, or already closed). */
    dismiss(id: string): Promise<boolean>;
    /**
     * Completed review runs whose feedback the source session is still working
     * on: the run settled when the feedback was delivered, but its `feedback`
     * step stays `dispatched` until the source's turn ends. Main Chat keeps the
     * review card up through this stretch.
     */
    getAddressingFeedback(projectId: string, branch: string | null): Promise<WorkflowRun[]>;

    getAllActive(): Promise<WorkflowRun[]>;
    getActiveBySession(sessionId: string): Promise<WorkflowRun | undefined>;
    getLatestCompletedBySource(sourceSessionId: string): Promise<WorkflowRun | undefined>;
    /** The run of one round of a review loop (latest row if a round was ever re-created). */
    getLoopRound(loopId: string, round: number): Promise<WorkflowRun | undefined>;
    /** The latest review-loop run this session reviewed, whatever its status. */
    getLatestLoopRunByReviewer(reviewerSessionId: string): Promise<WorkflowRun | undefined>;
    /**
     * Source sessions on this branch that have at least one completed review —
     * i.e. the exact set for which `getLatestCompletedBySource` can return a
     * row. Lets the Start Review dialog know, before it opens, whether a
     * "continue last reviewer" choice can exist at all; the live "is that
     * reviewer reusable right now" judgement stays in getReviewerCandidate.
     *
     * Branch-scoped to match getActive (and `branch is ?`, so the null branch
     * is its own scope): the candidate check rejects a branch mismatch anyway,
     * so a session reviewed on another branch correctly reads as absent here.
     */
    listReviewedSourceSessions(projectId: string, branch: string | null): Promise<string[]>;
    update(
      id: string,
      patch: Partial<Pick<WorkflowRun, "reviewer_session_id" | "review_target" | "feedback_snapshot" | "status" | "error" | "prepared_context" | "source_turn_end_index" | "max_rounds" | "params" | "loop_manual">>,
    ): Promise<WorkflowRun | undefined>;
    transition(
      id: string,
      from: WorkflowRunStatus,
      to: WorkflowRunStatus,
      patch?: Partial<Pick<WorkflowRun, "feedback_snapshot" | "error" | "reviewer_session_id" | "source_session_id" | "params" | "max_rounds">>,
      /**
       * Optimistic guard, same as `claimStepAndTransition`'s: the run's
       * `params` must still be exactly this, or nothing is written. Omitted =
       * no condition on `params`.
       */
      expectParams?: string | null,
    ): Promise<boolean>;
    /**
     * `transition` plus an attention milestone, in one transaction. The outbox
     * row is inserted ONLY when the guarded update actually changed a row, so a
     * lost CAS (someone else already advanced the run) can never notify about a
     * transition it didn't perform. Idempotent via the outbox's deterministic id.
     */
    transitionWithOutbox(
      id: string,
      from: WorkflowRunStatus,
      to: WorkflowRunStatus,
      patch: Partial<Pick<WorkflowRun, "feedback_snapshot" | "error" | "params">> | undefined,
      outbox: Omit<NotificationOutboxEvent, "seq">,
    ): Promise<boolean>;
    /**
     * Attribute a turn completion to a step and advance the run — atomically.
     * Claiming first and transitioning second would let a crash between the
     * two lose the completion for good (restart only reconciles `dispatched`
     * steps). Every guard must hold or nothing is written: the step CAS
     * (`dispatched` → `claimed`), and — when `run` is given — the run CAS,
     * with the outbox row conditioned on both. `run` is omitted for steps whose
     * completion does not move the run (a `feedback` step today).
     */
    claimStepAndTransition(opts: {
      stepId: string;
      turnEndIndex: number | null;
      outputSnapshot: string | null;
      /**
       * Settle the step as `abandoned` (with this reason) instead of `claimed`:
       * a repeat-loop iteration that ended abnormally. Same guards, same
       * transaction — an abnormal end needs the atomicity a normal one has,
       * or a crash between "step abandoned" and "run ended + gate inserted"
       * strands the run with nothing left for restart reconciliation to find.
       */
      abandonStep?: string;
      run?: {
        id: string;
        /**
         * One status, or any of several: a repeat-loop iteration may legitimately
         * move `preparing → running_task` while its settlement is being computed,
         * and that must not make the settlement lose its CAS.
         */
        from: WorkflowRunStatus | readonly WorkflowRunStatus[];
        to: WorkflowRunStatus;
        /**
         * Optimistic guard: the run's `params` must still be exactly this. The
         * caller decided the next hop from a snapshot (a soft-stop flag lives in
         * there); if someone wrote since, nothing is committed and the caller
         * re-reads and decides again.
         */
        expectParams?: string | null;
        patch?: Partial<Pick<WorkflowRun, "feedback_snapshot" | "error" | "verdict" | "outcome_status" | "awaiting_dismissal">>;
        outbox?: Omit<NotificationOutboxEvent, "seq">;
      };
      /** Repeat loop: insert the next iteration (or its resume gate) unconditionally, same transaction. */
      insertRun?: WorkflowRepeatRunInput;
      /**
       * Loop continuation: insert this `waiting_rereview` gate run in the same
       * transaction — but only if its source is not part of ANY active run
       * (same rule as the start entry point). The source was released when the
       * feedback was sent, and this claim is asynchronous; a review the user
       * started in between wins, and the old loop simply does not continue.
       * A skipped insert does not fail the claim: read the id back to tell.
       */
      nextRun?: WorkflowNextRunInput;
      /**
       * A milestone written in the same transaction, so a crash right after
       * the claim cannot lose it. With `unlessNextRunInserted`, it is written
       * only when the loop does not continue: `nextRun` absent, or its
       * conditional insert skipped.
       */
      outbox?: { event: Omit<NotificationOutboxEvent, "seq">; unlessNextRunInserted?: boolean };
    }): Promise<boolean>;
  };
  workflowRunSteps: {
    /**
     * Open the dispatch step for `(run, kind)`: returns the run's existing
     * `dispatched` step of that kind (`reused: true` — a retry must reuse its
     * id, key and payload), otherwise inserts a new one. A new reviewer-side
     * step takes the next round; a `feedback` step shares the round of the
     * review it answers. `id` / `idempotency_key` are used only on insert.
     */
    open(opts: {
      id: string;
      run_id: string;
      role: WorkflowRunStep["role"];
      kind: WorkflowRunStepKind;
      session_id: string;
      idempotency_key: string;
      payload_hash: string;
    }): Promise<{ step: WorkflowRunStep; reused: boolean }>;
    getById(id: string): Promise<WorkflowRunStep | undefined>;
    /** `dispatched` steps targeting this session, oldest first. */
    getOpenBySession(sessionId: string): Promise<WorkflowRunStep[]>;
    /** Every `dispatched` step — restart reconciliation. */
    listAllOpen(): Promise<WorkflowRunStep[]>;
    listByRun(runId: string): Promise<WorkflowRunStep[]>;
    /** `dispatched` steps of these runs, oldest first. */
    getOpenByRuns(runIds: string[]): Promise<WorkflowRunStep[]>;
    /** Whether the run has any step row at all (a pre-upgrade run has none). */
    hasAny(runId: string): Promise<boolean>;
    /** CAS on `dispatched`. Overwrites: a same-key re-send lands a new entry. */
    setUserEntryIndex(id: string, entryIndex: number): Promise<boolean>;
    /** CAS `dispatched` → `abandoned`. */
    abandon(id: string, error: string): Promise<boolean>;
    /** Abandon every `dispatched` step of a run (optionally one role's). Returns the count. */
    abandonOpenByRun(runId: string, error: string, role?: WorkflowRunStep["role"]): Promise<number>;
    /** Record a non-terminal note (e.g. "delivery outcome unknown") on a dispatched step. */
    setError(id: string, error: string | null): Promise<void>;
  };
  turnSnapshots: {
    create(opts: {
      session_id: string;
      turn_end_index: number;
      head: string;
      dirty: Record<string, string>;
    }): Promise<void>;
    getStartBoundary(
      session_id: string,
      turnEndIndex: number,
    ): Promise<{ head: string; dirty: Record<string, string> } | undefined>;
    getSessionStart(
      session_id: string,
    ): Promise<{ head: string; dirty: Record<string, string> } | undefined>;
  };
  close: () => Promise<void>;
}
