/**
 * Codex app-server protocol contract (JSON-RPC 2.0 over stdio, newline-
 * delimited). Single source of truth for every message shape and method
 * name vibedeckx depends on. Objects are loose (unknown fields pass) so the
 * runtime tolerates upstream additions; compat tests flag them as WARN.
 */
import { z } from "zod";
import type { ContractItem } from "../contracts.js";

export const CODEX_BINARY_NAME = "codex";
export const CODEX_NPM_PACKAGE = "@openai/codex";

// ---- Method names ----

export const CODEX_CLIENT_METHODS = {
  initialize: "initialize",
  threadStart: "thread/start",
  turnStart: "turn/start",
  // Interrupting an in-flight turn. NOT LSP-style `$/cancelRequest` — that is
  // inert against real codex (verified live, 0.144.1): turn/start's JSON-RPC
  // response returns immediately with an in-progress Turn, so there is no
  // pending call left to cancel. The real abort primitive is a distinct
  // request, `turn/interrupt` with params `{ threadId, turnId }` (turn UUID,
  // not the JSON-RPC id), per `codex app-server generate-json-schema`.
  turnInterrupt: "turn/interrupt",
  // Catalog for this machine's login, paginated by `cursor`/`nextCursor`
  // (verified live, 0.170.0).
  modelList: "model/list",
} as const;

export const CODEX_NOTIFICATIONS = {
  itemCompleted: "item/completed",
  turnCompleted: "turn/completed",
  // Fires at the start of every turn. Two uses: on the MAIN thread it is the
  // turn_started signal that cancels a grace-held completion; on a foreign
  // threadId it means a collab subagent's turn began (subagents run as
  // sibling threads multiplexed into the same app-server stdout).
  turnStarted: "turn/started",
  tokenUsageUpdated: "thread/tokenUsage/updated",
  // Environment faults codex reports out-of-band. They matter because codex
  // does NOT emit a commandExecution item for a command whose sandbox failed
  // to start (verified live: a `ls` that returned exit 1 with "bwrap:
  // loopback: Failed RTM_NEWADDR" produced userMessage/agentMessage/reasoning
  // items and nothing else, with Code Mode both on and off). Without these
  // notifications the session record shows only the calls that succeeded, so
  // a session can fail wholesale with no trace of why.
  configWarning: "configWarning",
  warning: "warning",
  // Turn-level error; with `willRetry: true` codex is about to reconnect.
  // Only a 401 from the model endpoint is acted on (provider: stop the turn
  // at once instead of sitting through every reconnect).
  error: "error",
  mcpServerStatus: "mcpServer/startupStatus/updated",
} as const;

/**
 * Terminal `kind` values of a subAgentActivity item. Only these clear the
 * subagent from the pending-task ledger — unknown kinds (upstream may add
 * progress-style updates) must not, or completion would fire while the
 * subagent still runs. "started" is the only kind observed live (0.144.3);
 * the terminal list mirrors Claude's task statuses defensively. The foreign
 * thread's own turn/completed is the primary finish signal either way.
 */
export const CODEX_SUBAGENT_TERMINAL_KINDS = ["completed", "failed", "cancelled", "canceled", "closed", "killed", "error"] as const;

export const CODEX_SERVER_REQUESTS = {
  commandApproval: "item/commandExecution/requestApproval",
  fileChangeApproval: "item/fileChange/requestApproval",
  userInput: "item/tool/requestUserInput",
} as const;

// ---- Enums used in thread/start params ----

export const SandboxModeSchema = z.enum(["read-only", "workspace-write", "danger-full-access"]);
export const AskForApprovalSchema = z.enum(["untrusted", "on-failure", "on-request", "never"]);
export type SandboxMode = z.infer<typeof SandboxModeSchema>;
export type AskForApproval = z.infer<typeof AskForApprovalSchema>;

// ---- thread/start response ----

export const ThreadStartResultSchema = z.looseObject({
  thread: z.looseObject({ id: z.string() }),
});

// ---- Thread items (item/completed) ----

const idish = z.union([z.string(), z.number()]);

export const AgentMessageItemSchema = z.looseObject({
  type: z.literal("agentMessage"),
  id: idish.optional(),
  text: z.string().optional(),
  phase: z.string().optional(),
});

export const ReasoningItemSchema = z.looseObject({
  type: z.literal("reasoning"),
  summary: z.array(z.string()).optional(),
  content: z.array(z.string()).optional(),
});

export const UserMessageItemSchema = z.looseObject({
  type: z.literal("userMessage"),
});

export const CommandExecutionItemSchema = z.looseObject({
  type: z.literal("commandExecution"),
  id: idish.optional(),
  command: z.string(),
  // Real codex (verified live, 0.144.1) sends an explicit `"aggregatedOutput": null`
  // when the executed command produced no stdout, rather than omitting the field.
  aggregatedOutput: z.string().nullable().optional(),
  status: z.string().optional(),
});

export const FileChangeSchema = z.looseObject({
  path: z.string(),
  diff: z.string().optional(),
  kind: z.union([z.string(), z.looseObject({ type: z.string() })]).optional(),
});

export const FileChangeItemSchema = z.looseObject({
  type: z.literal("fileChange"),
  id: idish.optional(),
  changes: z.array(FileChangeSchema).optional(),
  status: z.string().optional(),
});

export const PlanItemSchema = z.looseObject({
  type: z.literal("plan"),
  text: z.string().optional(),
});

export const WebSearchItemSchema = z.looseObject({
  type: z.literal("webSearch"),
  id: idish.optional(),
  query: z.string().optional(),
});

export const McpToolCallItemSchema = z.looseObject({
  type: z.literal("mcpToolCall"),
  id: idish.optional(),
  /** MCP server the tool belongs to; `tool` is the bare name within it. */
  server: z.string().optional(),
  tool: z.string().optional(),
  arguments: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.looseObject({ message: z.string().optional() }).optional(),
});

export const CollabAgentToolCallItemSchema = z.looseObject({
  type: z.literal("collabAgentToolCall"),
  id: idish.optional(),
  tool: z.string().optional(),
  prompt: z.string().optional(),
});

/**
 * Collab-subagent lifecycle marker on the MAIN thread. `agentThreadId` is the
 * sibling thread the subagent runs as — the key the pending-task ledger uses
 * to pair this with the foreign thread's turn/started and turn/completed.
 */
export const SubAgentActivityItemSchema = z.looseObject({
  type: z.literal("subAgentActivity"),
  id: idish.optional(),
  kind: z.string().optional(),
  agentThreadId: z.string().optional(),
  agentPath: z.string().optional(),
});

export const KnownThreadItemSchema = z.discriminatedUnion("type", [
  AgentMessageItemSchema,
  ReasoningItemSchema,
  UserMessageItemSchema,
  CommandExecutionItemSchema,
  FileChangeItemSchema,
  PlanItemSchema,
  WebSearchItemSchema,
  McpToolCallItemSchema,
  CollabAgentToolCallItemSchema,
  SubAgentActivityItemSchema,
]);

// ---- Notification params ----

export const ItemCompletedParamsSchema = z.looseObject({
  turnId: idish.optional(),
  item: z.looseObject({ type: z.string() }),
});

export const TurnCompletedParamsSchema = z.looseObject({
  // Which thread this turn belongs to — REQUIRED for correctness: a missing
  // threadId would make a subagent's completion indistinguishable from the
  // main turn's (premature result + spurious chime).
  threadId: z.string().optional(),
  turn: z.looseObject({
    id: idish.optional(),
    status: z.string().optional(),
    // Real codex (verified live, 0.144.1) sends an explicit `"error": null` on
    // successful turns rather than omitting the field.
    error: z.looseObject({ message: z.string().optional() }).nullable().optional(),
  }),
});

export const TurnStartedParamsSchema = z.looseObject({
  threadId: z.string().optional(),
  turn: z.looseObject({
    id: idish.optional(),
    status: z.string().optional(),
  }),
});

export const TokenUsageParamsSchema = z.looseObject({
  tokenUsage: z.looseObject({
    last: z
      .looseObject({
        inputTokens: z.number().optional(),
        outputTokens: z.number().optional(),
      })
      .optional(),
  }),
});

// ---- Server request params (approvals) ----

export const CommandApprovalParamsSchema = z.looseObject({
  command: z.string().optional(),
  cwd: z.string().optional(),
});

export const FileChangeApprovalParamsSchema = z.looseObject({
  changes: z.array(FileChangeSchema).optional(),
});

export const UserInputParamsSchema = z.looseObject({
  questions: z.unknown().optional(),
});

// ---- Contract registry ----

export const CODEX_CONTRACTS: ContractItem[] = [
  { id: "CX-RESP-thread_start", schema: ThreadStartResultSchema, consumers: ["src/providers/codex-provider.ts parseStdoutLine"] },
  { id: "CX-NOTIF-item_completed", schema: ItemCompletedParamsSchema, consumers: ["src/providers/codex-provider.ts handleItemCompleted"] },
  { id: "CX-ITEM-known_types", schema: KnownThreadItemSchema, consumers: ["src/providers/codex-provider.ts handleItemCompleted"] },
  { id: "CX-NOTIF-turn_completed", schema: TurnCompletedParamsSchema, consumers: ["src/providers/codex-provider.ts handleTurnCompleted"] },
  { id: "CX-NOTIF-turn_started", schema: TurnStartedParamsSchema, consumers: ["src/providers/codex-provider.ts handleNotification (turn_started / subagent ledger)"] },
  { id: "CX-NOTIF-token_usage", schema: TokenUsageParamsSchema, consumers: ["src/providers/codex-provider.ts handleTokenUsage"] },
  { id: "CX-REQ-command_approval", schema: CommandApprovalParamsSchema, consumers: ["src/providers/codex-provider.ts handleServerRequest", "apps/vibedeckx-ui/components/agent/approval-request.tsx"] },
  { id: "CX-REQ-file_change_approval", schema: FileChangeApprovalParamsSchema, consumers: ["src/providers/codex-provider.ts handleServerRequest"] },
  { id: "CX-REQ-user_input", schema: UserInputParamsSchema, consumers: ["src/providers/codex-provider.ts handleServerRequest", "apps/vibedeckx-ui/components/agent/ask-user-question.tsx"] },
];

/** `model/list` result page (codex app-server 0.170.0). */
export const CodexModelListResultSchema = z.looseObject({
  data: z.array(z.looseObject({ id: z.string(), model: z.string().optional(), hidden: z.boolean().optional() })),
  nextCursor: z.string().nullable().optional(),
});
