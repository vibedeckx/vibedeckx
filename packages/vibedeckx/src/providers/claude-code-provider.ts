import type { AgentType, ContentPart } from "../agent-types.js";
import type { ClaudeContentBlock } from "../agent-types.js";
import type { AgentProvider, SpawnConfig, ParsedAgentEvent } from "../agent-provider.js";
import { type CrossRemoteMcpConfig } from "../cross-remote-mcp-config.js";
import {
  SESSION_TOOLS_CANONICAL_NAMES,
  SESSION_TOOLS_MCP_SERVER_NAME,
  SESSION_TOOLS_PROPOSAL_NAMES,
  sessionToolsSystemPromptHint,
  type SessionToolsMcpConfig,
} from "../session-tools-mcp.js";
import { detectBinary } from "../protocol/shared/binary.js";
import { claudeAuthSpec } from "../protocol/claude-code/auth.js";
import { runLineProbe } from "../protocol/shared/line-probe.js";
import { parseClaudeLine, serializeUserInput, extractImageToolResults } from "../protocol/claude-code/codec.js";
import {
  buildClaudeMcpConfigArg,
  buildClaudeSessionSpawnConfig,
  buildClaudeModelsProbe,
  type ClaudeHttpMcpServer,
} from "../protocol/claude-code/cli.js";
import {
  BACKGROUND_TASKS_CHANGED_SUBTYPE,
  CLAUDE_BINARY_NAME,
  INIT_SUBTYPE,
  TASK_NOTIFICATION_SUBTYPE,
  TASK_STARTED_SUBTYPE,
  TASK_UPDATED_SUBTYPE,
  TERMINAL_TASK_STATUSES,
} from "../protocol/claude-code/schema.js";

/** Spawn + handshake; ~1–3 s normally. */
const MODELS_PROBE_TIMEOUT_MS = 20_000;

export class ClaudeCodeProvider implements AgentProvider {
  /**
   * Sessions whose current turn had an assistant message flagged
   * `"error":"authentication_failed"`. The CLI sets that flag for every auth
   * failure (never logged in, expired or revoked OAuth token, 401/403), while
   * the result text varies ("Not logged in · Please run /login", "Failed to
   * authenticate. API Error: 401 …") — so the result is classified by the
   * flag, with the text as the fallback. Cleared on every result.
   */
  private authFailedTurns = new Set<string>();

  getAgentType(): AgentType {
    return "claude-code";
  }

  getDisplayName(): string {
    return "Claude Code";
  }

  getInstallHint(): string {
    return "Claude Code doesn't seem to be installed. Install it with `npm i -g @anthropic-ai/claude-code`, or make sure the `claude` binary is on your PATH. (It also runs via `npx`, which requires network access on first use.)";
  }

  /**
   * This machine's catalog over the CLI's own handshake (no prompt sent).
   * Native binary only: an npx fallback would download the package on a
   * picker open, so a missing binary answers the static suggestions instead.
   */
  listModels(): Promise<string[]> {
    const binary = this.detectBinary();
    if (!binary) return Promise.reject(new Error("claude is not installed"));
    const { config, probe } = buildClaudeModelsProbe(binary, MODELS_PROBE_TIMEOUT_MS);
    return runLineProbe(config, probe);
  }

  detectBinary(): string | null {
    return detectBinary(CLAUDE_BINARY_NAME, { refresh: true });
  }

  buildSpawnConfig(
    _cwd: string,
    permissionMode: "plan" | "edit",
    crossRemoteMcp?: CrossRemoteMcpConfig,
    model?: string | null,
    sessionToolsMcp?: SessionToolsMcpConfig,
  ): SpawnConfig {
    const mcpServers: Record<string, ClaudeHttpMcpServer> = {};
    if (crossRemoteMcp) mcpServers["cross-remote"] = crossRemoteMcp;
    if (sessionToolsMcp) mcpServers[SESSION_TOOLS_MCP_SERVER_NAME] = { url: sessionToolsMcp.url, token: sessionToolsMcp.token };
    const proposalsOnly = sessionToolsMcp?.proposalsOnly === true;

    return buildClaudeSessionSpawnConfig(
      this.detectBinary(),
      permissionMode,
      Object.keys(mcpServers).length > 0 ? buildClaudeMcpConfigArg(mcpServers) : undefined,
      model,
      sessionToolsMcp ? [...(proposalsOnly ? SESSION_TOOLS_PROPOSAL_NAMES : SESSION_TOOLS_CANONICAL_NAMES)] : undefined,
      sessionToolsMcp ? sessionToolsSystemPromptHint(proposalsOnly) : undefined,
    );
  }

  parseStdoutLine(line: string, sessionId: string): ParsedAgentEvent[] {
    const msg = parseClaudeLine(line);
    if (!msg) {
      return [];
    }

    if (msg.type === "user") {
      // Tool results ride back on `user` lines. Only image-bearing ones are
      // surfaced (see extractImageToolResults); the tool name is filled in by
      // the session manager from the matching tool_use entry.
      return extractImageToolResults(msg).map((r) => ({
        type: "tool_result" as const,
        tool: "",
        output: r.output,
        toolUseId: r.toolUseId,
      }));
    }

    if (msg.type === "assistant") {
      // A logged-out CLI sends "Not logged in · Please run /login" as a
      // synthetic assistant message, then the same text as the failed result.
      // The result becomes the login error entry; showing it twice is noise.
      if ((msg as { error?: unknown }).error === "authentication_failed") {
        this.authFailedTurns.add(sessionId);
        return [];
      }
      const content = (msg as { type: "assistant"; message?: { content?: ClaudeContentBlock[] } }).message?.content;
      if (!content) return [];
      const events: ParsedAgentEvent[] = [];
      for (const block of content) {
        switch (block.type) {
          case "text":
            events.push({ type: "text", content: block.text });
            break;
          case "tool_use":
            events.push({ type: "tool_use", tool: block.name, input: block.input, toolUseId: block.id });
            break;
          case "tool_result":
            events.push({
              type: "tool_result",
              tool: "",
              output: typeof block.content === "string" ? block.content : JSON.stringify(block.content),
              toolUseId: block.tool_use_id,
            });
            break;
          case "thinking":
            events.push({ type: "thinking", content: block.thinking });
            break;
        }
      }
      return events;
    }

    if (msg.type === "system") {
      const systemMsg = msg as {
        type: "system";
        subtype?: string;
        message?: string;
        task_id?: string;
        task_type?: string;
        description?: string;
        status?: string;
      };
      // Background-task lifecycle events (`--verbose` stream-json). task_started
      // fires when the agent launches background work (task_type "local_agent"
      // for background subagents, "local_bash" for background commands);
      // task_notification fires when it finishes — right before the harness
      // auto-resumes the main agent. These feed the session manager's pending-
      // background-task ledger, which defers completion handling on `result`.
      if (systemMsg.subtype === TASK_STARTED_SUBTYPE && systemMsg.task_id) {
        return [{
          type: "task_started",
          taskId: systemMsg.task_id,
          taskType: systemMsg.task_type,
          description: systemMsg.description,
        }];
      }
      if (systemMsg.subtype === TASK_NOTIFICATION_SUBTYPE && systemMsg.task_id) {
        return [{ type: "task_finished", taskId: systemMsg.task_id, status: systemMsg.status }];
      }
      // Redundant clear channel: task_updated with a terminal patch.status
      // fires alongside task_notification for the same task. The ledger is a
      // Set (idempotent delete), so parsing both means a future rename of
      // either event name alone can't wedge the ledger.
      if (systemMsg.subtype === TASK_UPDATED_SUBTYPE && systemMsg.task_id) {
        const patchStatus = (msg as { patch?: { status?: string } }).patch?.status;
        if (patchStatus && (TERMINAL_TASK_STATUSES as readonly string[]).includes(patchStatus)) {
          return [{ type: "task_finished", taskId: systemMsg.task_id, status: patchStatus }];
        }
        return [];
      }
      // Authoritative running-task snapshot — fires on every change to the
      // background-task set (including tasks launched by subagents). Resyncs
      // the ledger; a missing tasks array (upstream drift) is ignored rather
      // than treated as "no tasks".
      if (systemMsg.subtype === BACKGROUND_TASKS_CHANGED_SUBTYPE) {
        const tasks = (msg as {
          tasks?: Array<{ task_id?: string; task_type?: string; description?: string }>;
        }).tasks;
        if (!Array.isArray(tasks)) return [];
        const parsed = tasks.flatMap((t) =>
          typeof t.task_id === "string"
            ? [{ taskId: t.task_id, taskType: t.task_type, description: t.description }]
            : [],
        );
        return [{ type: "task_list_changed", tasks: parsed }];
      }
      // Turn start (fires for auto-resume turns too) — the timely cancel
      // signal for a grace-held completion; the resume's first assistant
      // event arrives a full LLM roundtrip later. init also carries the CLI's
      // own session_id — the filename of its JSONL under ~/.claude/projects.
      if (systemMsg.subtype === INIT_SUBTYPE) {
        const nativeId = (msg as { session_id?: string }).session_id;
        return nativeId
          ? [{ type: "turn_started" }, { type: "native_session_id", id: nativeId }]
          : [{ type: "turn_started" }];
      }
      if (systemMsg.message) {
        return [{ type: "system", content: systemMsg.message }];
      }
      return [];
    }

    if (msg.type === "result") {
      const resultMsg = msg as {
        type: "result"; subtype?: string; is_error?: boolean; result?: string; terminal_reason?: string;
        error?: string; duration_ms?: number; cost_usd?: number;
      };
      // Auth, usage-limit and API errors end the turn as `subtype: "success"`
      // with `is_error: true` and the message in `result` — `is_error` is the
      // real failure flag; `subtype: "error"` is kept for older CLIs.
      const failed = resultMsg.subtype === "error" || resultMsg.is_error === true;
      // A logged-out CLI: the assistant message before this result carried
      // `error: "authentication_failed"`, and the result says to run /login.
      const flagged = this.authFailedTurns.delete(sessionId);
      const login = !failed ? null
        : flagged ? { suggestedMethodId: "claude.claudeai" }
        : claudeAuthSpec.classifyError(resultMsg);
      // The error rides on the result only: the session manager turns it into
      // the transcript's error entry (one entry, not one per event).
      return [{
        type: "result",
        subtype: failed ? "error" : "success",
        error: failed
          ? resultMsg.error || resultMsg.result
            || `Claude Code ended the turn with an error (${resultMsg.terminal_reason ?? resultMsg.subtype ?? "unknown"})`
          : resultMsg.error,
        duration_ms: resultMsg.duration_ms,
        cost_usd: resultMsg.cost_usd,
        ...(login ? { auth: { agentType: "claude-code" as const, ...login } } : {}),
      }];
    }

    return [];
  }

  formatUserInput(content: string | ContentPart[], _sessionId: string): string {
    return serializeUserInput(content);
  }

  /**
   * `stop_task` control_request — the documented Agent SDK primitive for
   * killing one background task, verified live against claude 2.1.238: the CLI
   * answers `control_response { subtype: "success" }`, empties its task list
   * and the process really dies.
   *
   * `request_id` is namespaced by task id so a response could be correlated;
   * nothing reads control_response today, and it does not need to — the
   * authoritative `background_tasks_changed` snapshot that follows is what
   * updates the ledger. An older CLI that does not know the subtype answers an
   * error and simply changes nothing.
   */
  formatStopBackgroundTask(taskId: string, _sessionId: string): string {
    return JSON.stringify({
      type: "control_request",
      request_id: `stop_task-${taskId}`,
      request: { subtype: "stop_task", task_id: taskId },
    }) + "\n";
  }

  // Lifecycle hooks are no-ops for Claude (stateless per-session)
  onSessionCreated(_sessionId: string, _permissionMode?: "plan" | "edit"): void {}
  onSessionDestroyed(sessionId: string): void {
    this.authFailedTurns.delete(sessionId);
  }
}
