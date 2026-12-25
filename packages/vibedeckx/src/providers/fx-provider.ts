import type { AgentProvider, AgentInitializationContext, ParsedAgentEvent, SpawnConfig } from "../agent-provider.js";
import type { ContentPart } from "../agent-types.js";
import type { CrossRemoteMcpConfig } from "../cross-remote-mcp-config.js";
import type { SessionToolsMcpConfig } from "../session-tools-mcp.js";
import { WORKSPACE_INSTRUCTIONS } from "../workspace-instructions.js";
import { detectAgentBinary } from "../protocol/install-specs.js";
import { execFile } from "child_process";
import { buildFxModelsSpawnConfig, buildFxSpawnConfig, parseFxModelsResult } from "../protocol/fx/cli.js";
import { formatFxRequestFailure, isFxLoginFailure } from "../protocol/fx/diagnostics.js";
import { fxAuthSpec } from "../protocol/fx/auth.js";
import type { AgentAuthHint } from "../protocol/agent-auth.js";
import type { AgentInstallHint } from "../protocol/agent-install.js";
import { buildInitialize, buildSessionNew, buildPrompt, buildCancel, buildPermissionDenied, withFxPlanModeInstructions, buildUnsupportedRequest, parseFxLine, toolOutput, unwrapFxMcpOutput, type FxSessionOptions } from "../protocol/fx/codec.js";
import { FX_BINARY_NAME, FX_METHODS, FxInitializeResultSchema, FxNewResultSchema, FxPromptResultSchema } from "../protocol/fx/schema.js";
import { getLogger } from "../logger.js";
import { normalizeFxTool } from "../protocol/fx/tool-mapping.js";

type Input = string | ContentPart[];
/** fx's environment notice (e.g. "[context] skill descriptions shortened: 19;
 * source=compiled default"), sent over ACP as its own one-line message. It is
 * about the fx install, not the conversation, so it is logged, not shown. */
const FX_CONTEXT_NOTICE = /^\[context\] [^\n]*\n?$/;
/** `fx models` asks the provider over the network; ~1s normally. */
const FX_MODELS_TIMEOUT_MS = 15_000;
interface FxSessionState {
  nextId: number;
  pending: Map<string | number, string>;
  nativeId: string | null;
  phase: "created" | "initializing" | "ready" | "failed";
  options: FxSessionOptions;
  /** plan = full-access process + FX_PLAN_MODE_INSTRUCTIONS on every prompt. */
  mode: "plan" | "edit";
  queue: Input[];
  promptId: number | null;
  failure?: string;
  /** messageId of the last agent_message_chunk; a change starts a new entry. */
  lastMessageId?: string;
  /** messageId whose first chunk was dropped as a [context] notice. */
  droppedNoticeId?: string;
  tools: Map<string, { name: string; input: unknown; meta?: unknown; content: unknown[]; emitted: boolean; completed: boolean; lastOutput?: string }>;
}

export class FxProvider implements AgentProvider {
  readonly requiresExplicitTurnResult = true;
  private sessions = new Map<string, FxSessionState>();
  getAgentType() { return "fx" as const; }
  getDisplayName() { return "fx"; }
  detectBinary() { return detectAgentBinary("fx", { refresh: true }); }
  // Both modes start full-access: fx has no read-only mode. Plan is carried by
  // the per-prompt instructions (see flush), not by the process.
  buildSpawnConfig(_cwd: string, _mode: "plan" | "edit", _cross?: CrossRemoteMcpConfig, model?: string | null, _tools?: SessionToolsMcpConfig): SpawnConfig {
    return buildFxSpawnConfig(this.detectBinary(), model);
  }
  listModels(): Promise<string[]> {
    const binary = this.detectBinary();
    if (!binary) return Promise.reject(new Error("fx is not installed"));
    const config = buildFxModelsSpawnConfig(binary);
    return new Promise((resolve, reject) => {
      execFile(config.command, config.args, {
        env: { ...process.env, ...config.env },
        timeout: FX_MODELS_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      }, (err, stdout) => {
        if (err) return reject(err);
        try { resolve(parseFxModelsResult(stdout)); } catch (parseErr) { reject(parseErr); }
      });
    });
  }
  onSessionCreated(id: string, mode: "plan" | "edit" = "edit") {
    this.sessions.set(id, { nextId: 1, pending: new Map(), nativeId: null, phase: "created", options: { cwd: process.cwd() }, mode, queue: [], promptId: null, tools: new Map() });
  }
  onSessionDestroyed(id: string) { this.sessions.delete(id); }
  private state(id: string): FxSessionState {
    const state = this.sessions.get(id);
    if (!state) throw new Error("fx session has not been created.");
    return state;
  }
  private request(state: FxSessionState, method: string, build: (id: number) => string): string {
    const id = state.nextId++;
    state.pending.set(id, method);
    return build(id);
  }
  getInitializationMessages(id: string, context?: AgentInitializationContext): string | null {
    const state = this.state(id);
    if (state.phase !== "created") return null;
    if (context) state.options = { ...context };
    state.phase = "initializing";
    return this.request(state, FX_METHODS.initialize, buildInitialize);
  }
  formatUserInput(content: Input, id: string): string {
    const state = this.state(id);
    if (state.phase === "failed") throw new Error(state.failure ?? "fx initialization failed; restart the session.");
    state.queue.push(content);
    return this.getInitializationMessages(id) ?? this.flush(state);
  }
  private flush(state: FxSessionState): string {
    if (state.phase !== "ready" || state.promptId !== null || !state.nativeId || !state.queue.length) return "";
    const content = state.queue.shift()!;
    // Tool IDs live for the native session: cancelled children and yielded
    // shells can report during a later prompt. Keep their card identity until
    // onSessionDestroyed removes the session state.
    return this.request(state, FX_METHODS.prompt, id => {
      state.promptId = id;
      return buildPrompt(id, state.nativeId!, state.mode === "plan" ? withFxPlanModeInstructions(content) : content);
    });
  }
  formatInterrupt(id: string): string | null {
    const state = this.sessions.get(id);
    if (!state) return null;
    if (!state.nativeId || state.promptId === null) return null;
    return buildCancel(state.nativeId);
  }
  private fail(state: FxSessionState, message: string, auth?: AgentAuthHint, install?: AgentInstallHint): ParsedAgentEvent[] {
    const cancel = state.nativeId && state.promptId !== null ? buildCancel(state.nativeId) : "";
    state.phase = "failed";
    state.failure = message;
    state.pending.clear(); state.queue = []; state.promptId = null;
    return [...(cancel ? [{ type: "stdin_write" as const, content: cancel }] : []), { type: "result", subtype: "error", error: message, restartRequired: true, ...(auth ? { auth } : {}), ...(install ? { install } : {}) }];
  }
  private finishPrompt(state: FxSessionState, events: ParsedAgentEvent[]): ParsedAgentEvent[] {
    const content = this.flush(state);
    // Close the previous turn before opening the queued prompt.
    if (content) events.push({ type: "turn_started" }, { type: "stdin_write", content });
    return events;
  }
  parseStdoutLine(line: string, id: string): ParsedAgentEvent[] {
    const state = this.sessions.get(id);
    if (!state) return [];
    const incoming = parseFxLine(line);
    if (incoming.kind === "permission") {
      return [
        { type: "stdin_write", content: buildPermissionDenied(incoming.id) },
        { type: "error", message: "fx requested approval despite full-access mode. The tool request was cancelled." },
      ];
    }
    if (incoming.kind === "server_request") return [{ type: "stdin_write", content: buildUnsupportedRequest(incoming.id) }];
    if (state.phase === "failed") return [];
    if (incoming.kind === "invalid") return this.fail(state, incoming.message);
    if (incoming.kind === "error_response") {
      const method = incoming.id === null ? undefined : state.pending.get(incoming.id);
      if (!method) return [];
      if (method !== FX_METHODS.prompt) {
        const login = isFxLoginFailure(method, incoming.message) ? fxAuthSpec.classifyError(incoming.message) : null;
        // A login failure carries fx's own words only: the session manager
        // writes the shared login text and keeps these as the entry's detail.
        if (login) return this.fail(state, withoutRpcCode(incoming.message), { agentType: "fx", ...login });
        return this.fail(state, formatFxRequestFailure(method, incoming.message));
      }
      state.pending.delete(incoming.id!);
      state.promptId = null;
      // A login that lapsed mid-session surfaces here, not at the handshake.
      // classifyError needs explicit wording ("not logged in", "run fx login"),
      // so an ordinary prompt failure (rate limit, model error) stays plain.
      const login = fxAuthSpec.classifyError(incoming.message);
      return this.finishPrompt(state, [{
        type: "result",
        subtype: "error",
        error: login ? withoutRpcCode(incoming.message) : `fx request failed: ${incoming.message}`,
        ...(login ? { auth: { agentType: "fx" as const, ...login } } : {}),
      }]);
    }
    if (incoming.kind === "ignored") return [];
    if (incoming.kind === "response") {
      const method = state.pending.get(incoming.id);
      if (!method) return [];
      state.pending.delete(incoming.id);
      if (method === FX_METHODS.initialize) {
        if (!FxInitializeResultSchema.safeParse(incoming.result).success) return this.fail(state, "fx returned an invalid initialize response (ACP v1 required).");
        return [{ type: "stdin_write", content: this.request(state, FX_METHODS.newSession, n => buildSessionNew(n, { systemPrompt: WORKSPACE_INSTRUCTIONS, ...state.options })) }];
      }
      if (method === FX_METHODS.newSession) {
        const result = FxNewResultSchema.safeParse(incoming.result);
        if (!result.success) return this.fail(state, "fx returned an invalid session/new response.");
        if (result.data.modes?.currentModeId !== "full-access") {
          return this.fail(state, "fx requires full-access permission mode for edit sessions. Upgrade to fx 0.0.17 or newer, or select full-access in fx before retrying. No global permission settings were changed.", undefined, { agentType: "fx" });
        }
        state.nativeId = result.data.sessionId;
        state.phase = "ready";
        const content = this.flush(state);
        return [{ type: "native_session_id", id: state.nativeId }, ...(content ? [{ type: "turn_started" as const }, { type: "stdin_write" as const, content }] : [])];
      }
      if (method === FX_METHODS.prompt) {
        const result = FxPromptResultSchema.safeParse(incoming.result);
        if (!result.success) return this.fail(state, "fx returned an invalid session/prompt response.");
        state.promptId = null;
        const { stopReason, usage } = result.data;
        const events: ParsedAgentEvent[] = [{
          type: "result", subtype: stopReason === "end_turn" ? "success" : "error",
          ...(stopReason !== "end_turn" ? { error: `fx stopped: ${stopReason}` } : {}),
          input_tokens: usage?.inputTokens, output_tokens: usage?.outputTokens,
        }];
        return this.finishPrompt(state, events);
      }
      return [];
    }
    if (incoming.params.sessionId !== state.nativeId || state.promptId === null) return [];
    const update = incoming.params.update;
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const { messageId } = update;
        const isNew = messageId !== undefined && messageId !== state.lastMessageId;
        if (messageId !== undefined) state.lastMessageId = messageId;
        if (isNew && FX_CONTEXT_NOTICE.test(update.content.text)) {
          getLogger().child({ mod: "fx" }).debug({ sessionId: id, notice: update.content.text.trim() }, "fx context notice");
          state.droppedNoticeId = messageId;
          return [];
        }
        // Only the first chunk is ever filtered. If the dropped chunk had a
        // continuation, its first kept chunk still opens a fresh entry.
        const afterNotice = messageId !== undefined && messageId === state.droppedNoticeId;
        if (afterNotice) state.droppedNoticeId = undefined;
        return [{ type: "text", content: update.content.text, delta: true, ...(isNew || afterNotice ? { newMessage: true as const } : {}) }];
      }
      case "agent_thought_chunk": return [{ type: "thinking", content: update.content.text, delta: true }];
      case "tool_call":
      case "tool_call_update": {
        const tool = state.tools.get(update.toolCallId) ?? { name: update.name ?? "Tool", input: update.rawInput ?? {}, content: [], emitted: false, completed: false };
        if (update.name) tool.name = update.name;
        if (update.rawInput !== undefined) tool.input = update.rawInput;
        if (update._meta !== undefined) tool.meta = update._meta;
        if (update.content) tool.content = update.content;
        state.tools.set(update.toolCallId, tool);
        const normalized = normalizeFxTool(tool.name, tool.input, tool.meta);
        const events: ParsedAgentEvent[] = [];
        if (!tool.emitted) { tool.emitted = true; events.push({ type: "tool_use", tool: normalized.name, input: normalized.input, toolUseId: update.toolCallId }); }
        const terminal = update.status === "completed" || update.status === "failed";
        if (terminal || (tool.completed && update.content)) {
          tool.completed = true;
          const rawOutput = toolOutput(tool.content) || (terminal ? update.status : tool.lastOutput) || "completed";
          const output = normalized.name.startsWith("mcp__") ? unwrapFxMcpOutput(rawOutput) : rawOutput;
          // fx can send a second completed snapshot containing the actual child
          // report, or shell output after the run call has yielded. Replace the
          // same result entry; suppress only identical snapshots.
          if (output !== tool.lastOutput) {
            tool.lastOutput = output;
            events.push({ type: "tool_result", tool: normalized.name, output, toolUseId: update.toolCallId });
          }
        }
        return events;
      }
      // usage_update is context occupancy, NOT per-turn token usage.
      default: return [];
    }
  }
}

/** "-32600: fx needs access…" → "fx needs access…" (the JSON-RPC code means nothing to a user). */
function withoutRpcCode(message: string): string {
  return message.replace(/^-?\d+:\s*/, "");
}
