import type { AgentType, ContentPart } from "../agent-types.js";
import type { AgentProvider, SpawnConfig, ParsedAgentEvent } from "../agent-provider.js";
import type { CrossRemoteMcpConfig } from "../cross-remote-mcp-config.js";
import { canonicalizeSessionToolName, type SessionToolsMcpConfig } from "../session-tools-mcp.js";
import { qualifiedMcpToolName } from "../protocol/mcp/tool-names.js";
import { detectBinary } from "../protocol/shared/binary.js";
import { codexAuthSpec, codexErrorHttpStatus, isCodexLoginTransportWarning } from "../protocol/codex/auth.js";
import { runLineProbe } from "../protocol/shared/line-probe.js";
import {
  buildApprovalResponse,
  buildInitialize,
  buildThreadStart,
  buildTurnInterrupt,
  buildTurnStart,
  parseCodexLine,
} from "../protocol/codex/codec.js";
import { buildCodexAppServerSpawnConfig, buildCodexModelsProbe } from "../protocol/codex/cli.js";
import {
  CODEX_BINARY_NAME,
  CODEX_CLIENT_METHODS,
  CODEX_NOTIFICATIONS,
  CODEX_SERVER_REQUESTS,
  CODEX_SUBAGENT_TERMINAL_KINDS,
} from "../protocol/codex/schema.js";

/** Cap on the payload echoed for an item type this provider does not model. */
const ITEM_PAYLOAD_SUMMARY_LIMIT = 500;

/**
 * How many completed turn UUIDs to remember per session, for attributing late
 * item notifications (a backgrounded exec can complete after its turn ends).
 * Late items realistically trail their turn by one or two turns; the bound
 * only stops an immortal session from growing the set forever. An item whose
 * turn was evicted degrades to being treated as live turn activity — the
 * pre-existing behavior.
 */
const MAX_COMPLETED_TURN_IDS = 32;

/** First non-blank string among the candidates, trimmed. */
function firstText(...candidates: unknown[]): string {
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
  }
  return "";
}

/**
 * Codex's warning payloads are not in the app-server JSON schema, and the two
 * shapes seen live differ (`configWarning` carries summary/details; a bare
 * `warning` was observed without its shape being pinned). Probe the plausible
 * fields and fall back to the raw JSON rather than dropping the warning — a
 * warning rendered awkwardly is strictly better than a session that fails with
 * no recorded reason.
 */
function warningText(params: any): string {
  const head = firstText(params?.summary, params?.message, params?.text, params?.warning);
  const detail = firstText(params?.details, params?.detail);
  if (head) return detail ? `${head} ${detail}` : head;
  return params == null ? "Codex reported a warning." : `Codex warning: ${JSON.stringify(params)}`;
}

function systemEventFor(content: string): ParsedAgentEvent[] {
  return content ? [{ type: "system", content }] : [];
}

interface CodexSessionState {
  threadId: string | null;
  rpcIdCounter: number;
  initialized: boolean;
  pendingRequests: Map<number, string>;
  permissionMode: "plan" | "edit";
  /** Buffered first-turn content, sent after thread/start response provides threadId */
  pendingTurnContent: string | ContentPart[] | null;
  lastTokenUsage: { input_tokens?: number; output_tokens?: number };
  turnsWithFinalMessage: Set<string>;
  /**
   * Codex's UUID for the in-flight turn (from the turn/start response's
   * `result.turn.id`, refreshed by `params.turnId` on item/completed).
   * Needed by formatInterrupt: the real interrupt primitive is
   * `turn/interrupt { threadId, turnId }`. Cleared on turn/completed.
   */
  currentTurnId: string | null;
  /**
   * Recently completed main-thread turn UUIDs (insertion order, capped at
   * MAX_COMPLETED_TURN_IDS). An item/completed whose turnId is in here is
   * late output of a finished turn — persisted but stripped of every
   * turn-lifecycle meaning. See handleItemCompleted.
   */
  completedTurnIds: Set<string>;
  /**
   * Turns already ended on a 401 from the model endpoint (see the `error`
   * notification). Their later reconnect errors and the turn/completed that
   * follows the interrupt are dropped — the turn was reported once.
   */
  authFailedTurnIds: Set<string>;
}

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Spawn + handshake; ~1–3 s normally. */
const MODELS_PROBE_TIMEOUT_MS = 20_000;

export class CodexProvider implements AgentProvider {
  private sessions = new Map<string, CodexSessionState>();
  private static idCounter = 0;
  private lastPermissionMode: "plan" | "edit" = "edit";

  getAgentType(): AgentType {
    return "codex";
  }

  getDisplayName(): string {
    return "Codex";
  }

  getInstallHint(): string {
    return "Codex doesn't seem to be installed. Install it with `npm i -g @openai/codex`, or make sure the `codex` binary is on your PATH. (It also runs via `npx`, which requires network access on first use.)";
  }

  /**
   * This machine's catalog over the CLI's own handshake (no prompt sent).
   * Native binary only: an npx fallback would download the package on a
   * picker open, so a missing binary answers the static suggestions instead.
   */
  listModels(): Promise<string[]> {
    const binary = this.detectBinary();
    if (!binary) return Promise.reject(new Error("codex is not installed"));
    const { config, probe } = buildCodexModelsProbe(binary, MODELS_PROBE_TIMEOUT_MS);
    return runLineProbe(config, probe);
  }

  detectBinary(): string | null {
    return detectBinary(CODEX_BINARY_NAME, { refresh: true });
  }

  buildSpawnConfig(
    _cwd: string,
    permissionMode: "plan" | "edit",
    crossRemoteMcp?: CrossRemoteMcpConfig,
    model?: string | null,
    sessionToolsMcp?: SessionToolsMcpConfig,
  ): SpawnConfig {
    // Store permissionMode for use in formatUserInput's turn/start params
    this.lastPermissionMode = permissionMode;
    // NOTE: `model` is deliberately NOT stored on `this`. It only affects the
    // process being spawned right now; this provider instance is shared by
    // every session in the server.
    return buildCodexAppServerSpawnConfig(this.detectBinary(), crossRemoteMcp, model, sessionToolsMcp);
  }

  // ============ Task 5.5: parseStdoutLine — JSON-RPC message routing ============

  parseStdoutLine(line: string, sessionId: string): ParsedAgentEvent[] {
    const incoming = parseCodexLine(line);
    const state = this.getSessionState(sessionId);

    switch (incoming.kind) {
      case "error_response": {
        // Every request we send (initialize / thread/start / turn/start) is
        // turn-fatal on failure, so surface it as an error result.
        const reqMethod = state.pendingRequests.get(Number(incoming.id));
        state.pendingRequests.delete(Number(incoming.id));
        console.error(
          `[CodexProvider] JSON-RPC error response for ${reqMethod ?? "unknown request"} (id=${incoming.id}, session=${sessionId}): ${JSON.stringify(incoming.error)}`,
        );
        if (reqMethod === CODEX_CLIENT_METHODS.threadStart) {
          // The buffered first turn can never be flushed without a threadId
          state.pendingTurnContent = null;
        }
        if (reqMethod === CODEX_CLIENT_METHODS.turnInterrupt) {
          // A failed interrupt (e.g. the turn finished in the race window) is
          // not turn-fatal — the turn's own completion/error still arrives.
          return [];
        }
        const errText = typeof incoming.error?.message === "string" ? incoming.error.message : JSON.stringify(incoming.error);
        return [{
          type: "result",
          subtype: "error",
          error: `Codex ${reqMethod ?? "request"} failed: ${errText}`,
        }];
      }

      case "response": {
        const reqMethod = state.pendingRequests.get(Number(incoming.id));
        state.pendingRequests.delete(Number(incoming.id));
        const result = incoming.result as { thread?: { id?: string }; turn?: { id?: string | number } } | undefined;
        if (reqMethod === CODEX_CLIENT_METHODS.turnStart && result?.turn?.id != null) {
          // turn/start responds immediately with the in-progress Turn — its
          // UUID is what turn/interrupt needs to target this turn.
          state.currentTurnId = String(result.turn.id);
        }
        if (reqMethod === CODEX_CLIENT_METHODS.threadStart && result?.thread?.id) {
          state.threadId = result.thread.id;
          // thread.id is also the uuid in the rollout filename under
          // ~/.codex/sessions — surface it for persistence.
          const events: ParsedAgentEvent[] = [
            { type: "native_session_id", id: result.thread.id },
          ];
          // Send buffered first turn now that we have threadId
          if (state.pendingTurnContent !== null) {
            const content = state.pendingTurnContent;
            state.pendingTurnContent = null;
            const id = state.rpcIdCounter++;
            state.pendingRequests.set(id, CODEX_CLIENT_METHODS.turnStart);
            events.push({ type: "stdin_write", content: buildTurnStart(id, state.threadId, content) });
          }
          return events;
        }
        return [];
      }

      case "server_request":
        return this.handleServerRequest(incoming.id, incoming.method, incoming.params);

      case "notification":
        return this.handleNotification(incoming.method, incoming.params, sessionId);

      case "ignored":
        return [];
    }
  }

  // ============ Notification routing ============

  private handleNotification(method: string, params: any, sessionId: string): ParsedAgentEvent[] {
    // Collab subagents run as sibling THREADS inside the same app-server
    // process — their turn/item/tokenUsage notifications are multiplexed into
    // this stdout, distinguished only by params.threadId (verified live,
    // 0.144.3). A notification for a foreign thread must never be treated as
    // main-session activity: the subagent's turn/completed would emit a
    // spurious `result` (premature completion + extra chime), its messages
    // would render into the main conversation, and its turnIds would clobber
    // the interrupt target. Instead, foreign turn lifecycle feeds the
    // pending-task ledger. When state.threadId is still unknown (thread/start
    // in flight) everything is treated as main-thread, matching pre-collab
    // behavior.
    const state = this.getSessionState(sessionId);
    const notifThreadId = params?.threadId != null ? String(params.threadId) : null;
    if (state.threadId && notifThreadId && notifThreadId !== state.threadId) {
      switch (method) {
        case CODEX_NOTIFICATIONS.turnStarted:
          return [{ type: "task_started", taskId: notifThreadId, taskType: "codex_subagent" }];
        case CODEX_NOTIFICATIONS.turnCompleted:
          return [{ type: "task_finished", taskId: notifThreadId, status: params?.turn?.status }];
        default:
          return [];
      }
    }

    switch (method) {
      case CODEX_NOTIFICATIONS.itemCompleted:
        return this.handleItemCompleted(params, sessionId);
      case CODEX_NOTIFICATIONS.turnCompleted:
        return this.handleTurnCompleted(params, sessionId);
      case CODEX_NOTIFICATIONS.turnStarted:
        // Main-thread turn start — cancels a grace-held completion (analog
        // of Claude Code's system/init).
        return [{ type: "turn_started" }];
      case CODEX_NOTIFICATIONS.tokenUsageUpdated:
        return this.handleTokenUsage(params, sessionId);
      case CODEX_NOTIFICATIONS.configWarning:
        return systemEventFor(warningText(params));
      case CODEX_NOTIFICATIONS.error:
        return this.handleTurnError(params, sessionId);
      case CODEX_NOTIFICATIONS.warning: {
        const text = warningText(params);
        // Not signed in: the turn fails next and shows the sign-in card.
        if (isCodexLoginTransportWarning(text)) return [];
        return systemEventFor(text);
      }
      case CODEX_NOTIFICATIONS.mcpServerStatus: {
        // Only the terminal failure is worth an entry — starting/ready fire
        // for every server on every session start.
        if (params?.status !== "failed") return [];
        const name = params?.name ?? "unknown";
        const reason = firstText(params?.error, params?.failureReason);
        return systemEventFor(`MCP server "${name}" failed to start.${reason ? ` ${reason}` : ""}`);
      }
      default:
        return [];
    }
  }

  // ============ Task 5.6: item/completed — ThreadItem parsing ============

  private handleItemCompleted(params: any, sessionId: string): ParsedAgentEvent[] {
    const item = params?.item;
    if (!item?.type) return [];
    const state = this.getSessionState(sessionId);

    // A backgrounded exec (unified exec with yield_time_ms, polled via
    // `wait`) can outlive its turn: codex sends turn/completed when the model
    // answers without waiting, then a lone item/completed for the command
    // when it finally exits — no turn/started before it, no turn/completed
    // after (observed live, codex 0.147). Attribute by turnId rather than
    // arrival time: a temporal "between turns" window would misclassify a
    // live item whose turn/started was lost, and miss a late item landing
    // after the next turn already began.
    const itemTurnId = params?.turnId != null ? String(params.turnId) : null;
    const outOfTurn = itemTurnId !== null && state.completedTurnIds.has(itemTurnId);

    // Every live item notification carries the in-flight turn's UUID — keep
    // it fresh so formatInterrupt can target the turn (covers sessions where
    // the turn/start response was missed, e.g. state re-created mid-turn). A
    // late item must not re-arm the interrupt target with its dead turn.
    if (itemTurnId !== null && !outOfTurn) {
      state.currentTurnId = itemTurnId;
    }

    const events = this.itemEvents(item, itemTurnId, outOfTurn, state);
    if (!outOfTurn) return events;
    // Tag the renderable payload so the session manager persists and
    // broadcasts it without any turn-lifecycle side effects (grace discard,
    // turn open, stopped→running flip) — an opened turn would never close.
    return events.map((e) =>
      e.type === "tool_use" || e.type === "tool_result" ? { ...e, outOfTurn: true as const } : e,
    );
  }

  private itemEvents(
    item: any,
    itemTurnId: string | null,
    outOfTurn: boolean,
    state: CodexSessionState,
  ): ParsedAgentEvent[] {
    switch (item.type) {
      case "agentMessage": {
        // An out-of-turn final message must not re-add its completed turn to
        // turnsWithFinalMessage — turn/completed already removed it, and
        // nothing would ever delete it again.
        if (itemTurnId && !outOfTurn && (item.phase === "final_answer" || item.text)) {
          state.turnsWithFinalMessage.add(itemTurnId);
        }
        return [{ type: "text", content: item.text ?? "" }];
      }

      case "reasoning": {
        const parts: string[] = item.summary ?? item.content ?? [];
        const text = parts.join("\n");
        if (!text) return [];
        return [{ type: "thinking", content: text }];
      }

      case "userMessage":
        // Codex echoes the user's input — already rendered by sendUserMessage, skip
        return [];

      case "commandExecution": {
        const id = item.id ?? this.generateId();
        return [
          { type: "tool_use", tool: "Bash", input: { command: item.command }, toolUseId: id },
          { type: "tool_result", tool: "Bash", output: item.aggregatedOutput ?? "", toolUseId: id },
        ];
      }

      case "fileChange": {
        const id = item.id ?? this.generateId();
        const changes = (item.changes ?? []).map((c: any) => ({
          path: c.path,
          diff: c.diff,
          kind: typeof c.kind === "object" ? c.kind.type : String(c.kind),
        }));
        return [
          { type: "tool_use", tool: "FileChange", input: { changes }, toolUseId: id },
          { type: "tool_result", tool: "FileChange", output: item.status ?? "completed", toolUseId: id },
        ];
      }

      case "imageView": {
        const id = item.id ?? this.generateId();
        return [{
          type: "tool_use",
          tool: "ImageView",
          input: { path: item.path ?? "" },
          toolUseId: id,
        }];
      }

      case "plan":
        return [{ type: "text", content: item.text ?? "" }];

      case "webSearch": {
        const id = item.id ?? this.generateId();
        return [{ type: "tool_use", tool: "WebSearch", input: { query: item.query }, toolUseId: id }];
      }

      case "mcpToolCall": {
        const id = item.id ?? this.generateId();
        // Normalize onto the canonical `mcp__server__tool` name Claude reports,
        // so the frontend matches one name per tool rather than tracking whatever
        // shape each CLI version happens to emit. Our own tools have their own
        // alias table; everyone else's are qualified with the reporting server,
        // which is what lets the cross-remote cards recognize a Codex-reported
        // `remote_bash`.
        const toolName = item.tool
          ? qualifiedMcpToolName(canonicalizeSessionToolName(item.tool, item.server), item.server)
          : "MCP";
        const output = item.error?.message ?? (item.result ? JSON.stringify(item.result) : "");
        return [
          { type: "tool_use", tool: toolName, input: item.arguments, toolUseId: id },
          { type: "tool_result", tool: toolName, output, toolUseId: id },
        ];
      }

      case "collabAgentToolCall": {
        const id = item.id ?? this.generateId();
        return [
          { type: "tool_use", tool: "Agent", input: { tool: item.tool, prompt: item.prompt }, toolUseId: id },
        ];
      }

      // Subagent lifecycle marker on the main thread. kind="started" pairs
      // with the foreign thread's turn/completed (or a terminal kind here)
      // in the pending-task ledger, so the session doesn't complete while a
      // fire-and-forget collab agent is still working.
      case "subAgentActivity": {
        const agentThreadId = item.agentThreadId != null ? String(item.agentThreadId) : null;
        if (!agentThreadId) return [];
        if (item.kind === "started") {
          return [{ type: "task_started", taskId: agentThreadId, taskType: "codex_subagent", description: item.agentPath }];
        }
        if ((CODEX_SUBAGENT_TERMINAL_KINDS as readonly string[]).includes(item.kind)) {
          return [{ type: "task_finished", taskId: agentThreadId, status: item.kind }];
        }
        return [];
      }

      default: {
        // contextCompaction, enteredReviewMode, exitedReviewMode, dynamicToolCall, etc.
        // Some of these are tool calls under a name this switch does not know
        // yet, so a bare `[type]` marker records that something happened while
        // discarding what it was. Keep a bounded payload summary instead —
        // enough to tell a silently-dropped tool call from a mode switch.
        const { id: _id, type: _type, ...rest } = item;
        const payload = JSON.stringify(rest);
        const summary = payload && payload !== "{}"
          ? ` ${payload.length > ITEM_PAYLOAD_SUMMARY_LIMIT ? `${payload.slice(0, ITEM_PAYLOAD_SUMMARY_LIMIT)}…` : payload}`
          : "";
        return [{ type: "system", content: `[${item.type}]${summary}` }];
      }
    }
  }

  /**
   * A logged-out codex gets a 401 from the model endpoint within about a
   * second, then sits through ~10 reconnects (~15 s) before failing the turn
   * (fixture unauthenticated-app-server.jsonl). A 401 there never heals on
   * retry, so the first one ends the turn: the sign-in card shows at once and
   * turn/interrupt stops the reconnects. Every other error notification is
   * left to the turn's own completion, as before.
   */
  private handleTurnError(params: any, sessionId: string): ParsedAgentEvent[] {
    if (codexErrorHttpStatus(params?.error) !== 401) return [];
    const state = this.getSessionState(sessionId);
    const turnId = params?.turnId != null ? String(params.turnId) : state.currentTurnId;
    if (!turnId || state.authFailedTurnIds.has(turnId) || state.completedTurnIds.has(turnId)) return [];
    state.authFailedTurnIds.add(turnId);
    while (state.authFailedTurnIds.size > MAX_COMPLETED_TURN_IDS) {
      state.authFailedTurnIds.delete(state.authFailedTurnIds.values().next().value!);
    }
    const events: ParsedAgentEvent[] = [];
    const threadId = params?.threadId != null ? String(params.threadId) : state.threadId;
    if (threadId) {
      const id = state.rpcIdCounter++;
      state.pendingRequests.set(id, CODEX_CLIENT_METHODS.turnInterrupt);
      events.push({ type: "stdin_write", content: buildTurnInterrupt(id, threadId, turnId) });
    }
    const details = typeof params?.error?.additionalDetails === "string" ? params.error.additionalDetails : "";
    const message = typeof params?.error?.message === "string" ? params.error.message : "";
    events.push({
      type: "result",
      subtype: "error",
      // The reconnect message ("Reconnecting... 2/5") says nothing; the 401
      // itself is in additionalDetails.
      error: details || message || "Codex request failed with 401 Unauthorized",
      auth: { agentType: "codex", suggestedMethodId: "codex.device" },
      ...state.lastTokenUsage,
    });
    return events;
  }

  // ============ Task 5.7: turn/completed ============

  private handleTurnCompleted(params: any, sessionId: string): ParsedAgentEvent[] {
    const turn = params?.turn;
    if (!turn) return [];
    const state = this.getSessionState(sessionId);
    const turnId = turn.id == null ? null : String(turn.id);
    if (turnId != null && state.authFailedTurnIds.has(turnId)) {
      // Already reported when the first 401 arrived; this is the completion
      // of the interrupt (or of the retries, if it raced).
      state.completedTurnIds.add(turnId);
      state.currentTurnId = null;
      return [];
    }
    const hadFinalMessage = turnId != null && state.turnsWithFinalMessage.has(turnId);
    if (turnId != null) {
      state.turnsWithFinalMessage.delete(turnId);
      // From now on, items carrying this turnId are late output (backgrounded
      // exec finishing post-turn) — recorded even on the suppressed path
      // below, since the turn is over either way. Bounded FIFO eviction.
      state.completedTurnIds.add(turnId);
      while (state.completedTurnIds.size > MAX_COMPLETED_TURN_IDS) {
        state.completedTurnIds.delete(state.completedTurnIds.values().next().value!);
      }
    }
    // Turn is over (one turn in flight per thread) — nothing left to interrupt.
    state.currentTurnId = null;

    if (turn.status === "completed" && !hadFinalMessage) {
      console.log(
        `[CodexProvider] turn/completed (turnId=${turnId}) suppressed — no final agentMessage seen this turn (session stays "running")`,
      );
      return [];
    }

    const result: ParsedAgentEvent = {
      type: "result",
      subtype: turn.status === "completed" ? "success" : "error",
      ...state?.lastTokenUsage,
    };
    if (turn.error?.message) {
      result.error = turn.error.message;
    }
    if (turn.status !== "completed" && turn.error) {
      // A logged-out app-server fails the turn with a 401 (fixture
      // unauthenticated-app-server.jsonl).
      const login = codexAuthSpec.classifyError(turn.error);
      if (login) result.auth = { agentType: "codex", ...login };
    }
    return [result];
  }

  // ============ Task 5.8: thread/tokenUsage/updated ============

  private handleTokenUsage(params: any, sessionId: string): ParsedAgentEvent[] {
    const usage = params?.tokenUsage;
    if (!usage) return [];
    const last = usage.last;
    if (!last) return [];
    const state = this.getSessionState(sessionId);
    state.lastTokenUsage = {
      input_tokens: last.inputTokens,
      output_tokens: last.outputTokens,
    };
    return [];
  }

  // ============ Task 5.9: Server requests (approvals) ============

  private handleServerRequest(id: string | number, method: string, params: any): ParsedAgentEvent[] {
    switch (method) {
      case CODEX_SERVER_REQUESTS.commandApproval:
        return [{
          type: "approval_request",
          requestType: "command",
          requestId: String(id),
          command: params?.command ?? "",
          cwd: params?.cwd,
        }];

      case CODEX_SERVER_REQUESTS.fileChangeApproval:
        return [{
          type: "approval_request",
          requestType: "fileChange",
          requestId: String(id),
          changes: params?.changes ?? [],
        }];

      case CODEX_SERVER_REQUESTS.userInput:
        return [{
          type: "tool_use",
          tool: "AskUserQuestion",
          input: { questions: params?.questions },
          toolUseId: String(id),
        }];

      default:
        return [];
    }
  }

  // ============ Pre-initialization: send initialize + thread/start right after spawn ============

  getInitializationMessages(sessionId: string): string | null {
    const state = this.getSessionState(sessionId);
    if (state.initialized) return null;

    const id1 = state.rpcIdCounter++;
    const id2 = state.rpcIdCounter++;
    state.pendingRequests.set(id1, CODEX_CLIENT_METHODS.initialize);
    state.pendingRequests.set(id2, CODEX_CLIENT_METHODS.threadStart);
    state.initialized = true;

    return buildInitialize(id1) + buildThreadStart(id2, state.permissionMode);
  }

  // ============ Task 5.10: formatUserInput — JSON-RPC message construction ============

  formatUserInput(content: string | ContentPart[], sessionId: string): string {
    const state = this.getSessionState(sessionId);
    // Sync permissionMode from last buildSpawnConfig call
    state.permissionMode = this.lastPermissionMode;

    // Fast path: threadId already available (pre-initialization completed)
    if (state.threadId) {
      const id = state.rpcIdCounter++;
      state.pendingRequests.set(id, CODEX_CLIENT_METHODS.turnStart);
      return buildTurnStart(id, state.threadId, content);
    }

    // Edge case: getInitializationMessages wasn't called (e.g. dormant session wake)
    if (!state.initialized) {
      const id1 = state.rpcIdCounter++;
      const id2 = state.rpcIdCounter++;
      state.pendingRequests.set(id1, CODEX_CLIENT_METHODS.initialize);
      state.pendingRequests.set(id2, CODEX_CLIENT_METHODS.threadStart);
      state.initialized = true;
      state.pendingTurnContent = content;
      return buildInitialize(id1) + buildThreadStart(id2, state.permissionMode);
    }

    // Initialized but threadId not yet available (race: user sent message before thread/start responded)
    // Buffer content — will be sent when parseStdoutLine receives thread/start response
    if (state.pendingTurnContent !== null) {
      console.warn(
        `[CodexProvider] formatUserInput: overwriting previously buffered turn content for session ${sessionId} — thread/start response still missing`,
      );
    } else {
      console.warn(
        `[CodexProvider] formatUserInput: no threadId yet for session ${sessionId} — buffering turn content until thread/start responds`,
      );
    }
    state.pendingTurnContent = content;
    return "";
  }

  // ============ Task 5.11: formatApprovalResponse ============

  formatApprovalResponse(requestId: string, decision: string, _sessionId: string): string {
    return buildApprovalResponse(requestId, decision);
  }

  // ============ Interrupt (cancel current turn) ============

  formatInterrupt(sessionId: string): string | null {
    const state = this.getSessionState(sessionId);
    // Real codex interrupts via `turn/interrupt { threadId, turnId }` (turn
    // UUID). The previous `$/cancelRequest { id: <turn/start rpc id> }` was
    // verified inert against codex 0.144.1 — turn/start's response returns
    // immediately, so there was never a pending call to cancel. Returning
    // null lets the caller fall back to killing the process.
    if (!state.threadId || !state.currentTurnId) return null;
    const id = state.rpcIdCounter++;
    state.pendingRequests.set(id, CODEX_CLIENT_METHODS.turnInterrupt);
    return buildTurnInterrupt(id, state.threadId, state.currentTurnId);
  }

  // ============ Lifecycle hooks ============

  onSessionCreated(sessionId: string, permissionMode: "plan" | "edit" = "plan"): void {
    this.sessions.set(sessionId, {
      threadId: null,
      rpcIdCounter: 1,
      initialized: false,
      pendingRequests: new Map(),
      permissionMode,
      pendingTurnContent: null,
      lastTokenUsage: {},
      turnsWithFinalMessage: new Set(),
      currentTurnId: null,
      completedTurnIds: new Set(),
      authFailedTurnIds: new Set(),
    });
  }

  onSessionDestroyed(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /** Get session state, creating default if missing (defensive). */
  getSessionState(sessionId: string): CodexSessionState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = {
        threadId: null,
        rpcIdCounter: 1,
        initialized: false,
        pendingRequests: new Map(),
        permissionMode: "plan",
        pendingTurnContent: null,
        lastTokenUsage: {},
        turnsWithFinalMessage: new Set(),
        currentTurnId: null,
        completedTurnIds: new Set(),
      authFailedTurnIds: new Set(),
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  private generateId(): string {
    return `codex-${++CodexProvider.idCounter}`;
  }
}
