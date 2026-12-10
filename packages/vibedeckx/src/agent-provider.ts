/**
 * Agent Provider Interface
 *
 * Defines the contract that all agent providers must implement.
 * Providers handle agent-specific logic: binary detection, spawn config,
 * stdout parsing, and stdin formatting.
 */

import type { AgentType, ContentPart } from "./agent-types.js";
import type { CrossRemoteMcpConfig } from "./cross-remote-mcp-config.js";
import type { SessionToolsMcpConfig } from "./session-tools-mcp.js";
import type { AgentAuthHint } from "./protocol/agent-auth.js";
export type { AgentType };

// ============ SpawnConfig (task 1.3) ============

export interface SpawnConfig {
  command: string;
  args: string[];
  env?: Record<string, string>;
  shell?: boolean;
}

// ============ ParsedAgentEvent (task 1.2) ============

export type ParsedAgentEvent =
  // `newMessage`: the provider saw a message boundary (e.g. fx's ACP
  // messageId changed) — start a fresh assistant entry instead of appending.
  | { type: "text"; content: string; delta?: true; newMessage?: true }
  // `outOfTurn`: the provider attributed this event to an already-completed
  // turn (e.g. a codex backgrounded exec whose item/completed lands after
  // turn/completed, with no follow-up turn behind it). The session manager
  // persists and broadcasts it but runs none of the turn-lifecycle side
  // effects — opening a turn on it would leave that turn open forever.
  | { type: "tool_use"; tool: string; input: unknown; toolUseId: string; outOfTurn?: true }
  | { type: "tool_result"; tool: string; output: string; toolUseId: string; outOfTurn?: true }
  | { type: "thinking"; content: string; delta?: true }
  | { type: "system"; content: string }
  // `auth`: the failure is the agent CLI not being logged in on this machine
  // (protocol/<agent>/auth.ts classifyError). Carried onto the error entry so
  // the UI can offer an in-window login.
  | { type: "error"; message: string; auth?: AgentAuthHint }
  | { type: "result"; subtype: "success" | "error"; restartRequired?: true; error?: string; auth?: AgentAuthHint; duration_ms?: number; cost_usd?: number; input_tokens?: number; output_tokens?: number }
  // Background-task lifecycle (Claude Code `system/task_started` and
  // `system/task_notification` stream events). The session manager keeps a
  // per-session ledger of these so a `result` arriving while background tasks
  // are still pending is treated as an intermediate turn (the process will
  // auto-resume when the task completes), not a session completion.
  | { type: "task_started"; taskId: string; taskType?: string; description?: string }
  | { type: "task_finished"; taskId: string; status?: string }
  // Authoritative snapshot of the running background-task set (Claude Code
  // `system/background_tasks_changed`). Resyncs the ledger so add/delete
  // drift in the started/finished pairs can't accumulate. Carries the same
  // descriptors as `task_started`: the snapshot is the only event that fires
  // for a task promoted to the background by a Bash-tool timeout, so dropping
  // to bare IDs here would leave those tasks unlabelled in the UI.
  | { type: "task_list_changed"; tasks: Array<{ taskId: string; taskType?: string; description?: string }> }
  // A new turn began (Claude Code `system/init`, emitted for auto-resume
  // turns too). Cancels a grace-held completion — it beats the resume's
  // first assistant event by an LLM roundtrip.
  | { type: "turn_started" }
  // The agent CLI's own session identity (Claude Code `system/init`
  // session_id; Codex `thread/start` thread.id — also the uuid in its rollout
  // filename). Persisted on agent_sessions so a session can be joined to the
  // CLI's on-disk transcript. Re-emitted per turn; the write is idempotent.
  | { type: "native_session_id"; id: string }
  | { type: "approval_request"; requestType: "command"; requestId: string; command: string; cwd?: string }
  | { type: "approval_request"; requestType: "fileChange"; requestId: string; changes: Array<{path: string; diff?: string; kind: string}> }
  | { type: "stdin_write"; content: string };

export interface AgentInitializationContext {
  cwd: string;
  crossRemoteMcp?: CrossRemoteMcpConfig;
  sessionToolsMcp?: SessionToolsMcpConfig;
}

// ============ AgentProvider Interface (task 1.1) ============

export interface AgentProvider {
  /** A process exit cannot substitute for a protocol turn result. */
  readonly requiresExplicitTurnResult?: boolean;
  /** Detect the agent binary on the system. Returns path or null if not found. */
  detectBinary(): string | null;

  /**
   * Build the spawn configuration for launching the agent process.
   *
   * `model` is an optional, UNVALIDATED model name for this session only.
   * Implementations must pass it straight into the spawn arguments and must
   * NOT store it on the provider instance — providers are singletons shared
   * by every session.
   *
   * `sessionToolsMcp` points at the hub's `vibedeckx` MCP endpoint
   * (session-tools-mcp.ts); undefined means those tools are not offered.
   */
  buildSpawnConfig(
    cwd: string,
    permissionMode: "plan" | "edit",
    crossRemoteMcp?: CrossRemoteMcpConfig,
    model?: string | null,
    sessionToolsMcp?: SessionToolsMcpConfig,
  ): SpawnConfig;

  /** Parse a single stdout line into zero or more agent events. */
  parseStdoutLine(line: string, sessionId: string): ParsedAgentEvent[];

  /** Format user input for writing to the agent's stdin. */
  formatUserInput(content: string | ContentPart[], sessionId: string): string;

  /** Format an approval response (optional — only needed for agents with approval flow). */
  formatApprovalResponse?(requestId: string, decision: string, sessionId: string): string;

  /** Called when a new session is created for this agent type. */
  onSessionCreated?(sessionId: string, permissionMode?: "plan" | "edit"): void;

  /** Called when a session is destroyed/deleted for this agent type. */
  onSessionDestroyed?(sessionId: string): void;

  /** Return initialization messages to write to stdin immediately after spawn (optional). */
  getInitializationMessages?(sessionId: string, context?: AgentInitializationContext): string | null;

  /**
   * Format an interrupt/cancel message to send via stdin (optional).
   * Returns a string to write to stdin to cancel the current execution,
   * or null to fall back to SIGTERM.
   */
  formatInterrupt?(sessionId: string): string | null;

  /**
   * Format a "stop this one background task" message for stdin, or null when
   * the agent has no such primitive.
   *
   * Claude Code exposes `stop_task` as a control_request; Codex has nothing
   * equivalent (its only terminate method targets client-launched processes,
   * not the ones the model started), so it omits this and the UI degrades to
   * offering only "stop the session".
   *
   * Note the CLI does NOT auto-resume after a stop_task — the model is never
   * told its task was killed — so the caller owns whatever the user sees.
   */
  formatStopBackgroundTask?(taskId: string, sessionId: string): string | null;

  /**
   * List the model names THIS machine's CLI install can use (optional) — the
   * catalog depends on the local login (fx: `fx models`; Claude Code: the
   * `initialize` handshake's `models`; Codex: app-server `model/list`).
   * Rejects when the CLI is missing or answers unexpectedly; callers fall
   * back to MODEL_SUGGESTIONS. Never a whitelist.
   */
  listModels?(): Promise<string[]>;

  /** Human-readable display name for this agent. */
  getDisplayName(): string;

  /**
   * Install/setup instructions shown to the user when the agent process fails
   * to start (e.g. neither a native binary nor the npx fallback is runnable).
   * Optional — providers without a clear install path can omit it.
   */
  getInstallHint?(): string;

  /** The agent type identifier. */
  getAgentType(): AgentType;
}
