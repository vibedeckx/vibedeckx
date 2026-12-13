import { createHash, randomUUID } from "crypto";
import { type AgentType } from "./agent-types.js";
import { stepCountIs, streamText, tool, type ToolSet } from "ai";
import type WebSocket from "ws";
import type { EventBus, GlobalEvent } from "./event-bus.js";
import type {
  ProjectChatMessage,
  ProjectChatMessageType,
  ProjectChatRecoveryCandidate,
  ProjectChatRecoveryCursor,
  ProjectChatThread,
  ProjectChatWorkItem,
  Storage,
} from "./storage/types.js";
import { resolveChatModel } from "./utils/chat-model.js";
import { revertTaskPatch } from "./retention-holds.js";
import { generateConversationTitle, snippetTitle } from "./utils/conversation-title.js";
import {
  listProjectChatPublicContextRefs,
  type ProjectChatPublicContextRef,
} from "./project-chat-context.js";
import {
  applyTaskChangeDirectly,
  createProjectChatTools,
  projectChatPublicOperationContent,
  type CreateProjectChatToolsOptions,
  type ProjectChatTool,
  type ProjectChatTools,
} from "./project-chat-tools.js";
import {
  sanitizeProjectChatPublicError,
  sanitizeProjectChatPublicToolResult,
} from "./project-chat-public-error.js";

export const PROJECT_CHAT_SYSTEM_PROMPT = [
  "You are Project Commander, a project-scoped assistant with a small safe mutation surface.",
  "You can inspect tasks, schedules, agent sessions, and multiple workspaces within the bound project.",
  "Project Chat does not belong to a branch or workspace; never assume one workspace is the whole project.",
  "You may create a task, update a task, create an agent session in an explicitly selected existing workspace, select a requested workspace, send an agent instruction, and run an existing schedule now.",
  "Use supplied tools for factual context and report mutations only from successful tool results.",
  "There is no delete capability, no worktree creation, no schedule configuration, no agent-session stop, and no Git capability.",
  "When you mention a task, workspace, agent session, schedule, or schedule run whose id a tool returned, write it as a Markdown link so the user can click to open it: [label](#ref:<type>:<id>), where <type> is task, workspace, agent_session, schedule, or schedule_run and <id> is the exact id from the tool result (for example [Fix login bug](#ref:agent_session:abc123)).",
  "Never invent ids or link items no tool returned.",
  "Each turn allows at most 16 tool calls; spend them deliberately.",
  "To find past work on something, use search_agent_sessions_content with the most specific term from the request (an identifier, error text, file or function name); its excerpts often answer the question already. To confirm a conclusion, call get_agent_session with a query on the 1-2 most relevant hits. If a search finds nothing, retry once with a broader term, not a string of synonyms; when the session's wording differs from the user's (e.g. a different identifier), say so.",
  "Use list_agent_sessions to browse sessions by branch, recency, or status, not to find a topic.",
  "If a tool reports the turn's tool budget is exhausted, stop calling tools and answer with the results you already have, saying what you could not check.",
].join(" ");
export const PROJECT_CHAT_TOOL_CALL_LIMIT = 16;
/** Model steps per turn; the last one is always forced to be a text answer. */
export const PROJECT_CHAT_MAX_STEPS = 10;
export const PROJECT_CHAT_TOOL_RESULT_BYTE_LIMIT = 64 * 1024;
export const PROJECT_CHAT_LIVE_MESSAGE_LIMIT = 200;
export const PROJECT_CHAT_LIVE_MESSAGE_BYTE_LIMIT = 256 * 1024;
export const PROJECT_CHAT_MODEL_MESSAGE_LIMIT = 80;
export const PROJECT_CHAT_MODEL_MESSAGE_BYTE_LIMIT = 128 * 1024;

export type ProjectChatStatus = "idle" | "running" | "queued";

export interface ProjectChatIdentity {
  projectId: string;
  threadId: string;
  userId: string;
}

export interface ProjectChatSnapshot {
  identity: ProjectChatIdentity;
  thread: ProjectChatThread;
  messages: ProjectChatMessage[];
  hasEarlierMessages: boolean;
  earliestSequence: number | null;
  status: ProjectChatStatus;
  activeTurnId: string | null;
  pendingApprovalIds: string[];
  queueLength: number;
  contextRefs: ProjectChatPublicContextRef[];
}

export type ProjectChatStreamEvent = {
  type: Exclude<ProjectChatMessageType, "user" | "system" | "turn_end" | "operation" | "error">;
  content: string;
  approvalId?: string;
  resolveApproval?: (approved: boolean) => void;
};

const PROJECT_CHAT_RUNNER_EVENT_TYPES = new Set<ProjectChatStreamEvent["type"]>([
  "assistant", "tool_use", "tool_result", "tool_approval_request",
]);

export interface ProjectChatRunInput extends ProjectChatIdentity {
  messages: ProjectChatMessage[];
  signal: AbortSignal;
  tools?: ProjectChatTools;
}

export interface ProjectChatModelRunner {
  run(input: ProjectChatRunInput): AsyncIterable<ProjectChatStreamEvent>;
}

export interface ProjectChatManagerOptions {
  drainTimeoutMs?: number;
  idleEvictionMs?: number;
  terminalRetryDelayMs?: number;
  terminalRetryAttempts?: number;
  terminalAttemptTimeoutMs?: number;
  reconciliationIntervalMs?: number;
  startupReconciliationDeadlineMs?: number;
  reconciliationOperationTimeoutMs?: number;
  recoveryPageSize?: number;
  maxConcurrentTurns?: number;
  maxConcurrentTurnsPerUser?: number;
  toolDependencies?: Pick<CreateProjectChatToolsOptions, "agentSessionManager" | "remoteSessions" | "mutationServices" | "applyTaskChange">;
  eventBus?: EventBus;
  titleGenerator?: typeof generateConversationTitle;
}

export interface ProjectChatReconciliationReport {
  processed: number;
  quarantined: number;
  retryScheduled: number;
  remaining: boolean;
  infrastructureErrors: string[];
}

type OperationReconciliationOutcome =
  | { ok: true }
  | { ok: false; message: string; attempts: number };

export type ProjectChatWsMessage =
  | { type: "project_chat_snapshot"; snapshot: ProjectChatSnapshot }
  | {
    JsonPatch: Array<{
      op: "add" | "replace";
      path: string;
      value:
        | { type: "ENTRY"; content: ProjectChatMessage }
        | {
          type: "MESSAGES";
          content: ProjectChatMessage[];
          hasEarlierMessages: boolean;
          earliestSequence: number | null;
        }
        | { type: "STATUS"; content: ProjectChatStatus }
        | { type: "ACTIVE_TURN"; content: string | null }
        | { type: "APPROVALS"; content: string[] }
        | { type: "QUEUE"; content: number }
        | { type: "CONTEXT"; content: ProjectChatPublicContextRef[] }
        | { type: "THREAD"; content: ProjectChatThread };
    }>;
  };

interface QueuedTurn {
  workId: string;
  userMessageId: string;
  content: string;
  wasRunning: boolean;
  acceptedMessage?: ProjectChatMessage;
}

interface LiveThread {
  thread: ProjectChatThread;
  messages: ProjectChatMessage[];
  hasEarlierMessages: boolean;
  nextSequence: number;
  status: ProjectChatStatus;
  queue: QueuedTurn[];
  contextRefs: ProjectChatPublicContextRef[];
  subscribers: Set<WebSocket>;
  abortController: AbortController | null;
  activeWork: Promise<void> | null;
  activeSlot: TurnSlot | null;
  activeWorkItemId: string | null;
  activeAttempt: number | null;
  activeTurnId: string | null;
  pendingApprovals: Map<string, {
    turnId: string;
    resolve: (approved: boolean) => void;
  }>;
  writeTail: Promise<void>;
  evictionTimer: ReturnType<typeof setTimeout> | null;
  queuedAt: number | null;
  contextRefreshGeneration: number;
  contextRefreshFlight: Promise<void> | null;
  contextRefreshBroadcast: boolean;
}

function boundedRecentMessages(
  messages: ProjectChatMessage[],
  limit: number,
  maxUtf8Bytes: number,
): ProjectChatMessage[] {
  const selected: ProjectChatMessage[] = [];
  let bytes = 0;
  for (let index = messages.length - 1; index >= 0 && selected.length < limit; index -= 1) {
    const message = messages[index];
    const nextBytes = Buffer.byteLength(message.content, "utf8");
    if (bytes + nextBytes > maxUtf8Bytes) break;
    selected.push(message);
    bytes += nextBytes;
  }
  return selected.reverse();
}

function boundedRecentMessagesKeeping(
  messages: ProjectChatMessage[],
  pinned: ProjectChatMessage,
  limit: number,
  maxUtf8Bytes: number,
): ProjectChatMessage[] {
  const pinnedBytes = Buffer.byteLength(pinned.content, "utf8");
  if (limit <= 1 || pinnedBytes >= maxUtf8Bytes) return [pinned];
  const others = messages.filter((message) => message.id !== pinned.id);
  const selectedOthers = boundedRecentMessages(
    others,
    limit - 1,
    maxUtf8Bytes - pinnedBytes,
  );
  const selectedIds = new Set(selectedOthers.map((message) => message.id));
  return messages.filter((message) => message.id === pinned.id || selectedIds.has(message.id));
}

function splitUtf8Content(content: string, maxUtf8Bytes: number): string[] {
  if (Buffer.byteLength(content, "utf8") <= maxUtf8Bytes) return [content];
  const chunks: string[] = [];
  let chunk = "";
  let bytes = 0;
  for (const character of content) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (bytes + characterBytes > maxUtf8Bytes && chunk) {
      chunks.push(chunk);
      chunk = "";
      bytes = 0;
    }
    chunk += character;
    bytes += characterBytes;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

interface TurnSlot {
  released: boolean;
  userId: string;
}

type RecoveryCandidateOutcome = "processed" | "retry";

interface ThreadLifecycle {
  generation: number;
  deleted: boolean;
}

export class ProjectChatNotFoundError extends Error {
  readonly code = "PROJECT_CHAT_NOT_FOUND";

  constructor() {
    super("Project Chat thread not found");
  }
}

export class ProjectChatActiveTurnConflictError extends Error {
  readonly code = "PROJECT_CHAT_ACTIVE_TURN_CONFLICT";

  constructor() {
    super("Active Project Chat turn changed");
  }
}

export class ProjectChatWorkspaceSelectionConflictError extends Error {
  readonly code = "PROJECT_CHAT_WORKSPACE_SELECTION_CONFLICT";

  constructor(message: string) {
    super(message.slice(0, 512));
  }
}

function isWorkspaceSelectionConflictMessage(message: string): boolean {
  return message === "Workspace selection request is invalid"
    || message === "Workspace was not offered by this selection request"
    || message.startsWith("Workspace selection request is already resolved")
    || message.startsWith("Workspace is no longer available");
}

function boundedStreamError(error: unknown): Error {
  return new Error(sanitizeProjectChatPublicError(error, "Project Chat model stream failed"));
}

export async function* adaptProjectChatFullStream(
  fullStream: AsyncIterable<unknown>,
  signal: AbortSignal,
): AsyncGenerator<ProjectChatStreamEvent> {
  let content = "";
  const flush = (): ProjectChatStreamEvent | undefined => {
    if (!content) return undefined;
    const event: ProjectChatStreamEvent = { type: "assistant", content };
    content = "";
    return event;
  };

  for await (const rawPart of fullStream) {
    if (!rawPart || typeof rawPart !== "object") continue;
    const part = rawPart as Record<string, unknown>;
    if (part.type === "text-delta" && typeof part.text === "string") {
      content += part.text;
      continue;
    }
    const pending = flush();
    if (pending) yield pending;
    if (part.type === "tool-call") {
      yield {
        type: "tool_use",
        content: JSON.stringify({
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          input: part.input,
        }),
      };
    } else if (part.type === "tool-result") {
      const content = sanitizeProjectChatPublicToolResult(JSON.stringify({
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        output: part.output,
      }));
      yield {
        type: "tool_result",
        content,
      };
    } else if (part.type === "tool-error") {
      const error = boundedStreamError(part.error);
      yield {
        type: "tool_result",
        content: sanitizeProjectChatPublicToolResult(JSON.stringify({
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          error: error.message,
        })),
      };
    } else if (part.type === "error") {
      throw boundedStreamError(part.error);
    } else if (part.type === "abort") {
      if (signal.aborted) return;
      throw new Error("Project Chat model stream aborted unexpectedly");
    }
  }
  const pending = flush();
  if (pending) yield pending;
}

class DefaultProjectChatModelRunner implements ProjectChatModelRunner {
  constructor(private readonly storage: Storage) {}

  async *run(input: ProjectChatRunInput): AsyncGenerator<ProjectChatStreamEvent> {
    const budget = createProjectChatToolBudget();
    const tools = input.tools ? projectChatAiTools(input.tools, budget) : {};
    const result = streamText({
      model: await resolveChatModel(this.storage, input.userId, "project-chat"),
      system: PROJECT_CHAT_SYSTEM_PROMPT,
      messages: input.messages
        .filter((message) => message.type === "user" || message.type === "assistant" || message.type === "system")
        .map((message) => ({
          role: message.type === "assistant" ? "assistant" as const : message.type === "system" ? "system" as const : "user" as const,
          content: message.content,
        })),
      abortSignal: input.signal,
      tools,
      // Once the tool budget is spent (or the step cap is one away), take the
      // tools away so the next step is the answer instead of a run of
      // budget errors that ends the turn without one.
      prepareStep: ({ stepNumber }) => projectChatStepOverride(budget, stepNumber),
      stopWhen: stepCountIs(PROJECT_CHAT_MAX_STEPS),
      experimental_telemetry: {
        isEnabled: true,
        functionId: "project-chat",
        metadata: {
          projectId: input.projectId,
          threadId: input.threadId,
          userId: input.userId,
          tags: ["vibedeckx", "project-chat"],
        },
      },
    });

    yield* adaptProjectChatFullStream(result.fullStream, input.signal);
  }
}

/** Per-turn tool budget shared by every adapted tool and the step planner. */
export interface ProjectChatToolBudget {
  reservedCalls: number;
  resultBytes: number;
  exhausted: boolean;
}

export function createProjectChatToolBudget(): ProjectChatToolBudget {
  return { reservedCalls: 0, resultBytes: 0, exhausted: false };
}

export function projectChatStepOverride(
  budget: ProjectChatToolBudget,
  stepNumber: number,
): { toolChoice: "none"; activeTools: [] } | undefined {
  if (budget.exhausted || stepNumber >= PROJECT_CHAT_MAX_STEPS - 1) {
    // Both: some OpenAI-compatible providers ignore tool_choice "none".
    return { toolChoice: "none", activeTools: [] };
  }
  return undefined;
}

const BUDGET_EXHAUSTED_HINT = "Do not call more tools; answer now with the results you already have.";

export function projectChatAiTools(
  domainTools: ProjectChatTools,
  budget: ProjectChatToolBudget = createProjectChatToolBudget(),
): ToolSet {
  const adapted: ToolSet = {};
  for (const [name, entry] of Object.entries(domainTools)) {
    const generic = entry as ProjectChatTool<unknown, unknown>;
    adapted[name] = tool({
      description: generic.description,
      inputSchema: generic.inputSchema,
      execute: async (args) => {
        if (budget.reservedCalls >= PROJECT_CHAT_TOOL_CALL_LIMIT) {
          budget.exhausted = true;
          throw new Error(`Project Chat tool call budget exceeded (${PROJECT_CHAT_TOOL_CALL_LIMIT} per turn). ${BUDGET_EXHAUSTED_HINT}`);
        }
        budget.reservedCalls++;
        if (budget.reservedCalls >= PROJECT_CHAT_TOOL_CALL_LIMIT) budget.exhausted = true;
        const result = await generic.execute(args);
        let serialized: string;
        try {
          serialized = JSON.stringify(result) ?? "null";
        } catch {
          throw new Error("Project Chat tool result could not be serialized");
        }
        const bytes = Buffer.byteLength(serialized, "utf8");
        if (budget.resultBytes + bytes > PROJECT_CHAT_TOOL_RESULT_BYTE_LIMIT) {
          budget.exhausted = true;
          throw new Error(`Project Chat tool result byte budget exceeded (${PROJECT_CHAT_TOOL_RESULT_BYTE_LIMIT} per turn). ${BUDGET_EXHAUSTED_HINT}`);
        }
        budget.resultBytes += bytes;
        // A full byte budget fits no further result (even `null` is 4 bytes);
        // stop offering tools now rather than letting one more call execute.
        if (budget.resultBytes >= PROJECT_CHAT_TOOL_RESULT_BYTE_LIMIT) budget.exhausted = true;
        return result;
      },
    }) as ToolSet[string];
  }
  return adapted;
}

/**
 * Persistent, project-scoped chat runtime. SQLite is the transcript source of
 * truth; this class retains only active queues, abort handles, and subscribers.
 */
export class ProjectChatManager {
  private readonly liveThreads = new Map<string, LiveThread>();
  private readonly loadingThreads = new Map<string, Promise<LiveThread>>();
  private readonly closingThreads = new Set<string>();
  private readonly deletingThreads = new Map<string, {
    userId: string;
    promise: Promise<boolean>;
  }>();
  private readonly lifecycles = new Map<string, ThreadLifecycle>();
  private readonly outstandingOperations = new Set<Promise<unknown>>();
  private readonly operationReconciliationFlights = new Map<string, Promise<OperationReconciliationOutcome>>();
  private readonly runner: ProjectChatModelRunner;
  private readonly titleGenerator: typeof generateConversationTitle;
  private readonly drainTimeoutMs: number;
  private readonly idleEvictionMs: number;
  private readonly terminalRetryDelayMs: number;
  private readonly terminalRetryAttempts: number;
  private readonly terminalAttemptTimeoutMs: number;
  private readonly reconciliationIntervalMs: number;
  private readonly startupReconciliationDeadlineMs: number;
  private readonly reconciliationOperationTimeoutMs: number;
  private readonly recoveryPageSize: number;
  private readonly maxConcurrentTurns: number;
  private readonly maxConcurrentTurnsPerUser: number;
  private readonly toolDependencies?: ProjectChatManagerOptions["toolDependencies"];
  private readonly unsubscribeEvents?: () => void;
  private readonly startupReconciliation: Promise<ProjectChatReconciliationReport>;
  private reconciliationCursor: string | null = null;
  private recoveryCursor: ProjectChatRecoveryCursor | null = null;
  private recoveryPageFlight: {
    key: string;
    promise: ReturnType<Storage["projectChatWorkItems"]["listRecoveryPage"]>;
  } | null = null;
  private readonly recoveryCandidateFlights = new Map<string, Promise<RecoveryCandidateOutcome>>();
  private readonly pendingPumps: LiveThread[] = [];
  private readonly pendingPumpIds = new Set<string>();
  private activeTurnCount = 0;
  private readonly activeTurnsByUser = new Map<string, number>();
  private reconciliationTimer: ReturnType<typeof setTimeout> | null = null;
  private reconciliationDelayMs = 100;
  private shuttingDown = false;

  constructor(
    private readonly storage: Storage,
    runner?: ProjectChatModelRunner,
    options: ProjectChatManagerOptions = {},
  ) {
    this.runner = runner ?? new DefaultProjectChatModelRunner(storage);
    this.titleGenerator = options.titleGenerator ?? generateConversationTitle;
    this.drainTimeoutMs = options.drainTimeoutMs ?? 2_000;
    this.idleEvictionMs = options.idleEvictionMs ?? 30_000;
    this.terminalRetryDelayMs = options.terminalRetryDelayMs ?? 100;
    this.terminalRetryAttempts = Math.max(1, options.terminalRetryAttempts ?? 3);
    this.terminalAttemptTimeoutMs = options.terminalAttemptTimeoutMs ?? this.drainTimeoutMs;
    this.reconciliationIntervalMs = Math.max(1, options.reconciliationIntervalMs ?? 1_000);
    this.startupReconciliationDeadlineMs = Math.max(10, options.startupReconciliationDeadlineMs ?? 1_000);
    this.reconciliationOperationTimeoutMs = Math.max(10, options.reconciliationOperationTimeoutMs ?? 250);
    this.recoveryPageSize = Math.max(1, Math.min(100, options.recoveryPageSize ?? 25));
    // Two tiers: the global cap is a runaway backstop that normal traffic
    // should never reach, while the per-user cap is the fairness policy that
    // keeps one tenant from starving the others.
    this.maxConcurrentTurns = Math.max(1, options.maxConcurrentTurns ?? 50);
    this.maxConcurrentTurnsPerUser = Math.max(1, options.maxConcurrentTurnsPerUser ?? 4);
    this.reconciliationDelayMs = Math.min(100, this.reconciliationIntervalMs);
    this.toolDependencies = options.toolDependencies;
    this.unsubscribeEvents = options.eventBus?.subscribe((event) => {
      if (this.shuttingDown) return;
      void this.trackOperation(this.handleCorrelatedEvent(event)).catch(() => undefined);
    });
    const startupDeadline = Date.now() + this.startupReconciliationDeadlineMs;
    this.startupReconciliation = this.trackOperation(this.recoverAcceptedThreads(startupDeadline)
      .then(() => this.reconcilePersistedOperations(2, startupDeadline)))
      .catch((error) => {
        this.reconciliationDelayMs = Math.min(this.reconciliationDelayMs * 2, 5_000);
        return { processed: 0, quarantined: 0, retryScheduled: 0, remaining: true,
          infrastructureErrors: [boundedStreamError(error).message] };
      })
      .finally(() => this.scheduleReconciliation(
        this.reconciliationCursor === null
          ? Math.max(this.reconciliationIntervalMs, this.reconciliationDelayMs) : 0,
      ));
  }

  /** Resolves after the bounded startup operation-journal reconciliation. */
  ready(): Promise<ProjectChatReconciliationReport> { return this.startupReconciliation; }

  private async recoverAcceptedThreads(deadlineAt = Date.now() + this.reconciliationOperationTimeoutMs): Promise<void> {
    if (this.shuttingDown || Date.now() >= deadlineAt) return;
    const pageRead = await this.settleWithin(
      this.getRecoveryPageFlight(this.recoveryCursor),
      Math.max(1, deadlineAt - Date.now()),
    );
    if (pageRead.status === "timeout") return;
    if (pageRead.status === "rejected") throw pageRead.reason;
    const page = pageRead.value;
    let lastProcessed = this.recoveryCursor;
    let completedPage = true;
    for (const candidate of page.candidates) {
      if (this.shuttingDown || Date.now() >= deadlineAt) {
        completedPage = false;
        break;
      }
      const alreadyLoaded = this.liveThreads.has(candidate.thread.id)
        || this.loadingThreads.has(candidate.thread.id);
      if (!alreadyLoaded
        && this.activeTurnCount + this.pendingPumpIds.size >= this.maxConcurrentTurns * 2) {
        completedPage = false;
        break;
      }
      const candidateRead = await this.settleWithin(
        this.getRecoveryCandidateFlight(candidate, deadlineAt),
        Math.max(1, deadlineAt - Date.now()),
      );
      if (candidateRead.status === "timeout") {
        completedPage = false;
        break;
      }
      if (candidateRead.status === "rejected") throw candidateRead.reason;
      if (candidateRead.value === "retry") {
        completedPage = false;
        break;
      }
      lastProcessed = candidate.cursor;
    }
    if (!completedPage) {
      this.recoveryCursor = lastProcessed;
    } else {
      this.recoveryCursor = page.hasMore ? page.nextCursor : null;
    }
  }

  private getRecoveryPageFlight(cursor: ProjectChatRecoveryCursor | null) {
    const key = cursor ? `${cursor.status}\0${cursor.createdAt}\0${cursor.id}` : "<start>";
    if (this.recoveryPageFlight?.key === key) return this.recoveryPageFlight.promise;
    let promise!: ReturnType<Storage["projectChatWorkItems"]["listRecoveryPage"]>;
    promise = this.trackOperation(this.storage.projectChatWorkItems
      .listRecoveryPage(cursor, this.recoveryPageSize))
      .finally(() => {
        if (this.recoveryPageFlight?.promise === promise) this.recoveryPageFlight = null;
      });
    this.recoveryPageFlight = { key, promise };
    return promise;
  }

  private getRecoveryCandidateFlight(
    candidate: ProjectChatRecoveryCandidate,
    deadlineAt: number,
  ): Promise<RecoveryCandidateOutcome> {
    const existing = this.recoveryCandidateFlights.get(candidate.workItemId);
    if (existing) return existing;
    let flight!: Promise<RecoveryCandidateOutcome>;
    flight = this.trackOperation(this.processRecoveryCandidate(candidate, deadlineAt))
      .finally(() => {
        if (this.recoveryCandidateFlights.get(candidate.workItemId) === flight) {
          this.recoveryCandidateFlights.delete(candidate.workItemId);
        }
      });
    this.recoveryCandidateFlights.set(candidate.workItemId, flight);
    return flight;
  }

  private async processRecoveryCandidate(
    candidate: ProjectChatRecoveryCandidate,
    deadlineAt: number,
  ): Promise<RecoveryCandidateOutcome> {
    if (this.shuttingDown || Date.now() >= deadlineAt) return "retry";
    const authorized = candidate.authorized
      ? await this.findAuthorized(candidate.thread.id, candidate.thread.user_id)
      : undefined;
    if (this.shuttingDown || Date.now() >= deadlineAt) return "retry";
    if (!authorized || authorized.project_id !== candidate.thread.project_id) {
      const reason = "Recovery quarantined: thread owner does not own the referenced project";
      const quarantined = await this.storage.projectChatWorkItems
        .quarantineRecovery(candidate.workItemId, reason);
      if (quarantined) console.warn(`[ProjectChat] ${reason} (${candidate.workItemId})`);
      return "processed";
    }
    const generation = this.lifecycle(authorized.id).generation;
    const live = await this.loadLiveThread(authorized, generation);
    if (this.shuttingDown || Date.now() >= deadlineAt) return "retry";
    this.pump(live);
    return "processed";
  }

  openThread(threadId: string, userId: string): Promise<ProjectChatSnapshot> {
    return this.trackOperation(this.openThreadInternal(threadId, userId));
  }

  private async openThreadInternal(threadId: string, userId: string): Promise<ProjectChatSnapshot> {
    const generation = this.lifecycle(threadId).generation;
    const existingAtStart = this.liveThreads.has(threadId);
    if (this.shuttingDown && !existingAtStart) throw new Error("Project Chat manager is shutting down");
    const thread = await this.authorize(threadId, userId);
    this.assertLifecycle(threadId, generation, existingAtStart);
    const live = await this.loadLiveThread(thread, generation);
    this.assertLifecycle(threadId, generation, existingAtStart);
    live.thread = thread;
    await this.refreshContextRefsBestEffort(live, false);
    const snapshot = this.snapshot(live);
    this.scheduleEviction(live);
    if (live.queue.length > 0) queueMicrotask(() => this.pump(live));
    return snapshot;
  }

  /**
   * Starts work that was durably accepted in the same transaction that
   * created a Thread. Repeated calls only reload the journal and never append
   * another user message or work item.
   */
  startAcceptedThread(threadId: string, userId: string): Promise<void> {
    return this.trackOperation(this.startAcceptedThreadInternal(threadId, userId));
  }

  private async startAcceptedThreadInternal(threadId: string, userId: string): Promise<void> {
    if (this.shuttingDown) throw new Error("Project Chat manager is shutting down");
    const generation = this.lifecycle(threadId).generation;
    const thread = await this.authorize(threadId, userId);
    this.assertLifecycle(threadId, generation);
    const live = await this.loadLiveThread(thread, generation);
    this.assertLifecycle(threadId, generation);
    this.cancelEviction(live);
    this.pump(live);
  }

  sendMessage(threadId: string, userId: string, content: string): Promise<void> {
    return this.trackOperation(this.sendMessageInternal(threadId, userId, content));
  }

  private async sendMessageInternal(threadId: string, userId: string, content: string): Promise<void> {
    if (this.shuttingDown) throw new Error("Project Chat manager is shutting down");
    const generation = this.lifecycle(threadId).generation;
    const trimmed = content.trim();
    if (!trimmed) throw new TypeError("Project Chat message must not be empty");
    const thread = await this.authorize(threadId, userId);
    this.assertLifecycle(threadId, generation);
    const live = await this.loadLiveThread(thread, generation);
    this.assertLifecycle(threadId, generation);
    this.cancelEviction(live);

    const accepted = await this.acceptWork(live, {
      id: randomUUID(),
      userMessageId: randomUUID(),
      content: trimmed,
    });
    this.assertLifecycle(threadId, generation, true);
    if (live.thread.title === null) {
      try {
        const fallbackTitle = snippetTitle(trimmed);
        const written = await this.storage.projectChatThreads.setTitleIfMissing(
          threadId, live.thread.project_id, userId, fallbackTitle,
        );
        const updated = written ?? await this.storage.projectChatThreads.getById(
          threadId, live.thread.project_id, userId,
        );
        if (updated && updated.title !== live.thread.title) {
          live.thread = updated;
          this.broadcast(live, { JsonPatch: [{
            op: "replace", path: "/thread", value: { type: "THREAD", content: updated },
          }] });
        }
        if (updated?.title === fallbackTitle) {
          void this.generateTitle(threadId, userId, trimmed, fallbackTitle);
        }
      } catch (error) {
        // The message is already durable; title failure must not invite a resend.
        console.warn("[ProjectChat] Could not set conversation title:", error);
      }
    }
    if (accepted.acceptedMessage) this.publishMessage(live, accepted.acceptedMessage);
    if (this.shuttingDown) return;
    live.queue.push(accepted);
    this.broadcastStatus(live);
    this.pump(live);
  }

  /** Best-effort AI refinement of the first-message fallback title. */
  async generateTitle(threadId: string, userId: string, firstMessage: string, fallbackTitle: string): Promise<void> {
    try {
      const generated = await this.titleGenerator(this.storage, firstMessage, userId);
      if (!generated || generated === fallbackTitle) return;
      const owned = await this.findAuthorized(threadId, userId);
      if (!owned) return;
      const updated = await this.storage.projectChatThreads.replaceTitleIfCurrent(
        threadId, owned.project_id, userId, fallbackTitle, generated,
      );
      if (!updated) return;
      const live = this.liveThreads.get(threadId);
      if (live && live.thread.project_id === updated.project_id && live.thread.user_id === updated.user_id) {
        live.thread = updated;
        this.broadcast(live, { JsonPatch: [{
          op: "replace", path: "/thread", value: { type: "THREAD", content: updated },
        }] });
      }
    } catch (error) {
      // The fallback is already persisted. Title generation never fails a turn.
      console.warn("[ProjectChat] Could not generate conversation title:", error);
    }
  }

  /** Authorization requires storage I/O, so stopping is deliberately async. */
  async stopGeneration(
    threadId: string,
    userId: string,
    expectedActiveTurnId: string,
  ): Promise<boolean> {
    const thread = await this.findAuthorized(threadId, userId);
    if (!thread) return false;
    const live = this.liveThreads.get(thread.id);
    if (!live || live.activeTurnId !== expectedActiveTurnId) {
      throw new ProjectChatActiveTurnConflictError();
    }
    if (!live.abortController || live.status !== "running") return false;
    this.settlePendingApprovals(live, live.activeTurnId, false);
    live.abortController.abort();
    await this.detachActiveWork(live, "stopped", true);
    return true;
  }

  subscribe(threadId: string, socket: WebSocket): (() => void) | null {
    if (this.closingThreads.has(threadId) || this.lifecycle(threadId).deleted) return null;
    const live = this.liveThreads.get(threadId);
    if (!live) return null;
    const subscriberUserId = (socket as WebSocket & { projectChatUserId?: string }).projectChatUserId;
    if (subscriberUserId !== live.thread.user_id) return null;
    this.sendFrame(socket, { type: "project_chat_snapshot", snapshot: this.snapshot(live) });
    this.cancelEviction(live);
    live.subscribers.add(socket);
    return () => {
      live.subscribers.delete(socket);
      this.scheduleEviction(live);
    };
  }

  /** Authorization requires storage I/O, so approval resolution is async. */
  async resolveToolApproval(
    threadId: string,
    userId: string,
    approvalId: string,
    _approved: boolean,
  ): Promise<boolean> {
    const thread = await this.findAuthorized(threadId, userId);
    if (!thread) return false;
    const live = this.liveThreads.get(thread.id);
    const pending = live?.pendingApprovals.get(approvalId);
    if (!live || !pending || pending.turnId !== live.activeTurnId || live.status !== "running") return false;
    live.pendingApprovals.delete(approvalId);
    this.broadcastApprovals(live);
    pending.resolve(_approved);
    return true;
  }

  /** Resolve an exact candidate from a persisted workspace-selection request. */
  async selectWorkspace(
    threadId: string,
    userId: string,
    requestId: string,
    workspaceId: string,
  ): Promise<{ status: import("./storage/types.js").ProjectChatOperationStatus; sessionId?: string } | null> {
    const thread = await this.findAuthorized(threadId, userId);
    if (!thread) return null;
    if (!this.toolDependencies) throw new Error("Project Chat mutations are not configured");
    const tools = await createProjectChatTools({
      projectId: thread.project_id,
      threadId: thread.id,
      userId: thread.user_id,
      storage: this.storage,
      ...this.toolDependencies,
      onOperationMessage: () => {
        void this.trackOperation(this.publishPersistedThreadProjection(thread)).catch(() => undefined);
      },
    });
    try {
      await tools.select_workspace.execute({ requestId, workspaceId });
    } catch (error) {
      if (error instanceof Error && error.message === "Workspace selection request not found") return null;
      if (error instanceof Error && isWorkspaceSelectionConflictMessage(error.message)) {
        throw new ProjectChatWorkspaceSelectionConflictError(error.message);
      }
      throw error;
    }
    const operation = await this.storage.projectChatOperations.getById(
      requestId, thread.id, thread.project_id, thread.user_id,
    );
    if (!operation || operation.kind !== "agent_session_create"
      || operation.payload.kind !== "agent_session_create") return null;
    await this.publishPersistedThreadProjection(thread);
    return {
      status: operation.status,
      ...(operation.payload.sessionId ? { sessionId: operation.payload.sessionId } : {}),
    };
  }

  async deleteThread(threadId: string, userId: string): Promise<boolean> {
    const pendingAtStart = this.deletingThreads.get(threadId);
    if (pendingAtStart) {
      return pendingAtStart.userId === userId ? pendingAtStart.promise : false;
    }
    const thread = await this.findAuthorized(threadId, userId);
    if (!thread) return false;
    const pendingAfterAuthorization = this.deletingThreads.get(threadId);
    if (pendingAfterAuthorization) {
      return pendingAfterAuthorization.userId === userId
        ? pendingAfterAuthorization.promise
        : false;
    }
    let operation!: Promise<boolean>;
    operation = this.deleteAuthorizedThread(thread, userId).finally(() => {
      if (this.deletingThreads.get(threadId)?.promise !== operation) return;
      this.deletingThreads.delete(threadId);
      this.closingThreads.delete(threadId);
    });
    this.deletingThreads.set(threadId, { userId, promise: operation });
    return operation;
  }

  private async deleteAuthorizedThread(
    thread: ProjectChatThread,
    userId: string,
  ): Promise<boolean> {
    const threadId = thread.id;
    const lifecycle = this.lifecycle(threadId);
    lifecycle.generation++;
    this.closingThreads.add(threadId);
    try {
      const live = this.liveThreads.get(threadId);
      if (live) {
        this.cancelEviction(live);
        this.settlePendingApprovals(live, live.activeTurnId, false);
        live.abortController?.abort();
        live.queue.splice(0);
        await this.detachActiveWork(live, "none", false);
        for (const socket of live.subscribers) {
          try { socket.close(); } catch { /* disconnected */ }
        }
        live.subscribers.clear();
      }
      await this.storage.projectChatThreads.delete(thread.id, thread.project_id, userId);
      lifecycle.deleted = true;
      return true;
    } finally {
      this.liveThreads.delete(threadId);
      this.loadingThreads.delete(threadId);
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.reconciliationTimer) clearTimeout(this.reconciliationTimer);
    this.reconciliationTimer = null;
    this.pendingPumps.splice(0);
    this.pendingPumpIds.clear();
    this.unsubscribeEvents?.();
    for (const live of this.liveThreads.values()) {
      this.cancelEviction(live);
      this.settlePendingApprovals(live, live.activeTurnId, false);
      live.abortController?.abort();
      live.queue.splice(0);
    }
    await Promise.race([
      Promise.allSettled([...this.outstandingOperations]),
      new Promise<void>((resolve) => setTimeout(resolve, this.drainTimeoutMs)),
    ]);
    await Promise.all([...this.liveThreads.values()]
      .map((live) => this.detachActiveWork(live, "accepted", false)));
    for (const live of this.liveThreads.values()) live.subscribers.clear();
  }

  private async handleCorrelatedEvent(event: GlobalEvent): Promise<void> {
    let entityType: "agent_session" | "schedule_run";
    let entityId: string;
    let status: "running" | "completed" | "failed";
    let expectedKind: "agent_session_create" | "schedule_run";
    if (event.type === "session:taskCompleted" || event.type === "session:finished") {
      entityType = "agent_session";
      entityId = event.sessionId;
      status = "completed";
      expectedKind = "agent_session_create";
    } else if (event.type === "session:status" && event.status === "error") {
      entityType = "agent_session";
      entityId = event.sessionId;
      status = "failed";
      expectedKind = "agent_session_create";
    } else if (event.type === "session:status" && event.status === "running") {
      entityType = "agent_session";
      entityId = event.sessionId;
      status = "running";
      expectedKind = "agent_session_create";
    } else if (event.type === "schedule:run-started") {
      entityType = "schedule_run";
      entityId = event.runId;
      status = "running";
      expectedKind = "schedule_run";
    } else if (event.type === "schedule:run-finished") {
      entityType = "schedule_run";
      entityId = event.runId;
      status = event.status === "completed" || event.status === "skipped" ? "completed" : "failed";
      expectedKind = "schedule_run";
    } else {
      return;
    }

    const operations = await this.storage.projectChatOperations.listByCorrelation(
      event.projectId, entityType, entityId, 100,
    );
    for (const operation of operations) {
      if (operation.kind !== expectedKind) continue;
      if (expectedKind === "agent_session_create"
        && (operation.payload.kind !== "agent_session_create"
          || operation.payload.initialInstructionDelivery !== "confirmed")) continue;
      if (expectedKind === "schedule_run") {
        if (operation.payload.kind !== "schedule_run"
          || operation.payload.scheduleId !== (event as { scheduleId: string }).scheduleId
          || operation.payload.contextConfirmed !== true) continue;
      }
      const details = expectedKind === "agent_session_create"
        ? { sessionId: entityId }
        : { scheduleId: (event as { scheduleId: string }).scheduleId, runId: entityId };
      const error = status !== "failed"
        ? null
        : event.type === "schedule:run-finished" && event.status === "timeout"
          ? "Operation timed out"
          : "Operation failed";
      const transitioned = await this.transitionOperation(
        operation, status, details, error,
      );
      if (!transitioned?.changed) continue;
      const live = this.liveThreads.get(operation.thread_id);
      if (live && live.thread.project_id === operation.project_id
        && live.thread.user_id === operation.user_id) {
        this.publishMessage(live, transitioned.message);
        await this.refreshContextRefsBestEffort(live);
      }
    }
  }

  private async transitionOperation(
    operation: import("./storage/types.js").ProjectChatOperation,
    status: "running" | "completed" | "failed",
    details: Record<string, unknown>,
    error: string | null = null,
  ) {
    const publicError = error === null ? null : sanitizeProjectChatPublicError(error, "Operation failed");
    const payload = { ...operation.payload, status, ...details } as import("./storage/types.js").ProjectChatOperationPayload;
    const content = projectChatPublicOperationContent(payload, publicError);
    return this.storage.projectChatOperations.transition({
      id: operation.id, thread_id: operation.thread_id,
      project_id: operation.project_id, user_id: operation.user_id,
      status, payload, error: publicError,
      message: { id: `operation:${operation.id}:${status}`, content },
    });
  }

  private scheduleReconciliation(delayMs: number): void {
    if (this.shuttingDown || this.reconciliationTimer) return;
    this.reconciliationTimer = setTimeout(() => {
      this.reconciliationTimer = null;
      if (this.shuttingDown) return;
      void this.trackOperation(this.recoverAcceptedThreads(
        Date.now() + this.reconciliationOperationTimeoutMs,
      )
        .then(() => this.reconcilePersistedOperations(2))).then(() => {
        this.reconciliationDelayMs = 100;
        this.scheduleReconciliation(
          this.reconciliationCursor === null ? this.reconciliationIntervalMs : 0,
        );
      }).catch(() => {
        this.reconciliationDelayMs = Math.min(this.reconciliationDelayMs * 2, 5_000);
        this.scheduleReconciliation(this.reconciliationDelayMs);
      });
    }, delayMs);
    this.reconciliationTimer.unref?.();
  }

  private async reconcilePersistedOperations(maxPages: number, deadlineAt?: number): Promise<ProjectChatReconciliationReport> {
    const report: ProjectChatReconciliationReport = {
      processed: 0, quarantined: 0, retryScheduled: 0, remaining: false, infrastructureErrors: [],
    };
    for (let pages = 0; pages < maxPages; pages++) {
      if (this.shuttingDown) return report;
      const page = await this.storage.projectChatOperations.listNonterminal(this.reconciliationCursor, 50);
      report.quarantined += page.malformed;
      if (page.malformed > 0) {
        console.warn(`[ProjectChat] quarantined ${page.malformed} malformed operation row(s)`);
      }
      for (const operation of page.operations) {
        if (this.shuttingDown) return report;
        if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
          report.remaining = true;
          report.infrastructureErrors.push("Startup reconciliation deadline reached");
          return report;
        }
        report.processed++;
        const attempt = this.getOperationReconciliationFlight(operation);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const outcome = await Promise.race([
          attempt,
          new Promise<"timeout">((resolve) => {
            const remaining = deadlineAt === undefined ? this.reconciliationOperationTimeoutMs
              : Math.min(this.reconciliationOperationTimeoutMs, Math.max(1, deadlineAt - Date.now()));
            timer = setTimeout(() => resolve("timeout"), remaining);
            timer.unref?.();
          }),
        ]).finally(() => { if (timer) clearTimeout(timer); });
        if (outcome === "timeout") {
          report.remaining = true;
          report.infrastructureErrors.push("Operation reconciliation timed out");
          continue;
        }
        if (!outcome.ok) {
          report.retryScheduled++;
          report.infrastructureErrors.push(outcome.message);
          console.warn(`[ProjectChat] reconciliation failed for ${operation.id}:`, outcome.message);
        }
      }
      if (!page.hasMore || page.nextCursor === null) {
        this.reconciliationCursor = null;
        report.remaining = report.retryScheduled > 0;
        return report;
      }
      this.reconciliationCursor = page.nextCursor;
      report.remaining = true;
    }
    return report;
  }

  private getOperationReconciliationFlight(
    operation: import("./storage/types.js").ProjectChatOperation,
  ): Promise<OperationReconciliationOutcome> {
    const key = `${operation.user_id}\0${operation.project_id}\0${operation.thread_id}\0${operation.id}`;
    const existing = this.operationReconciliationFlights.get(key);
    if (existing) return existing;
    const flight = this.trackOperation((async (): Promise<OperationReconciliationOutcome> => {
      try {
        await this.reconcilePersistedOperation(operation);
      } catch (error) {
        const message = boundedStreamError(error).message;
        try {
          const attempts = await this.storage.projectChatOperations.recordRetry(
            operation.id, operation.thread_id, operation.project_id, operation.user_id,
            20,
          );
          if (attempts >= 5) {
            await this.transitionOperation(operation, "failed", {},
              "Operation could not be confirmed after bounded retries");
          }
          return { ok: false, message, attempts };
        } catch (retryError) {
          return { ok: false, message: boundedStreamError(retryError).message, attempts: 0 };
        }
      }
      try {
        await this.storage.projectChatOperations.clearRetry(
          operation.id, operation.thread_id, operation.project_id, operation.user_id,
        );
        return { ok: true };
      } catch (error) {
        return { ok: false, message: boundedStreamError(error).message, attempts: 0 };
      }
    })());
    this.operationReconciliationFlights.set(key, flight);
    void flight.then(() => {
      if (this.operationReconciliationFlights.get(key) === flight) {
        this.operationReconciliationFlights.delete(key);
      }
    });
    return flight;
  }

  private async projectLocalSession(sessionId: string) {
    const session = await this.storage.agentSessions.getById(sessionId);
    if (!session) return undefined;
    const reader = this.storage.agentSessions.getActivityById;
    const projection = typeof reader === "function"
      ? await reader(sessionId, "project-chat")
      : (session.workspace_checkout_id ? undefined : {
        projectId: session.project_id,
        branch: session.branch || null,
      });
    return projection ? { session, projection } : undefined;
  }

  private async reconcilePersistedOperation(
    operation: import("./storage/types.js").ProjectChatOperation,
  ): Promise<void> {
    const ownedThread = await this.storage.projectChatThreads.getById(
      operation.thread_id, operation.project_id, operation.user_id,
    );
    if (!ownedThread) return;
    if (operation.kind === "task_create" && operation.payload.kind === "task_create") {
      const payload = operation.payload;
      if (!(await this.isAssignedBranchAuthorized(operation.project_id, payload.assignedBranch))) {
        await this.transitionOperation(operation, "failed", {}, "Assigned workspace is no longer authorized");
        return;
      }
      let task = await this.storage.tasks.getById(payload.taskId);
      if (task && task.project_id !== operation.project_id) {
        await this.transitionOperation(operation, "failed", {}, "Task identity is already in use");
        return;
      }
      if (!task) {
        if (!payload.title) return;
        try {
          task = await this.storage.tasks.create({
            id: payload.taskId, project_id: operation.project_id, title: payload.title,
            description: payload.description ?? null, status: payload.taskStatus ?? "todo",
            priority: payload.priority ?? "medium", assigned_branch: payload.assignedBranch ?? null,
          });
        } catch (error) {
          console.warn(`[ProjectChat] task create ${operation.id} remains retryable:`, boundedStreamError(error).message);
          throw error;
        }
      }
      if (!(await this.restoreOperationContext(operation, [
        { entityType: "task", entityId: payload.taskId },
      ]))) return;
      await this.transitionOperation(operation, "completed", { taskId: task.id, title: task.title });
      return;
    }
    if (operation.kind === "task_update" && operation.payload.kind === "task_update") {
      const payload = operation.payload;
      const task = await this.storage.tasks.getById(payload.taskId);
      if (!task || task.project_id !== operation.project_id) {
        await this.transitionOperation(operation, "failed", {}, "Task is no longer authorized");
        return;
      }
      if (!payload.patch || !payload.before) return;
      if (!(await this.isAssignedBranchAuthorized(operation.project_id, payload.patch.assignedBranch))) {
        await this.transitionOperation(operation, "failed", {}, "Assigned workspace is no longer authorized");
        return;
      }
      const current = {
        title: task.title, description: task.description, status: task.status,
        priority: task.priority, assignedBranch: task.assigned_branch,
      };
      const desiredMatches = Object.entries(payload.patch)
        .every(([key, value]) => current[key as keyof typeof current] === value);
      if (!desiredMatches) {
        const beforeMatches = Object.keys(payload.patch)
          .every((key) => current[key as keyof typeof current] === payload.before![key as keyof typeof current]);
        if (!beforeMatches) {
          await this.transitionOperation(operation, "failed", {}, "Task changed while recovery was pending");
          return;
        }
        try {
          const { assignedBranch, ...patch } = payload.patch;
          const storagePatch = {
            ...patch, ...(assignedBranch !== undefined ? { assigned_branch: assignedBranch } : {}),
          };
          // Same hold handling as the tool's first attempt: a reopen whose hold
          // can't land is reverted and stays retryable.
          const updated = await (this.toolDependencies?.applyTaskChange ?? applyTaskChangeDirectly)(
            payload.taskId,
            () => this.storage.tasks.update(payload.taskId, storagePatch),
            revertTaskPatch(this.storage, payload.taskId, storagePatch),
          );
          if (!updated) throw new Error("Task update failed");
        } catch (error) {
          console.warn(`[ProjectChat] task update ${operation.id} remains retryable:`, boundedStreamError(error).message);
          throw error;
        }
      }
      const confirmed = await this.storage.tasks.getById(payload.taskId);
      if (!confirmed || confirmed.project_id !== operation.project_id) return;
      if (!(await this.restoreOperationContext(operation, [
        { entityType: "task", entityId: payload.taskId },
      ]))) return;
      await this.transitionOperation(operation, "completed", { taskId: confirmed.id, title: confirmed.title });
      return;
    }
    if (operation.kind === "agent_session_create" && operation.payload.kind === "agent_session_create") {
      const sessionId = operation.entity_id ?? operation.payload.sessionId;
      if (!operation.entity_id) return; // unresolved user selection
      const payload = operation.payload;
      if (payload.workspaceId && payload.target
        && payload.workspaceId !== JSON.stringify([payload.target, payload.branch ?? null])) {
        await this.transitionOperation(operation, "failed", {}, "Workspace is no longer authorized");
        return;
      }
      const localProjection = await this.projectLocalSession(sessionId);
      const local = localProjection?.session;
      if (local && localProjection?.projection.projectId === operation.project_id && operation.status === "running"
        && operation.payload.initialInstructionDelivery === "confirmed") {
        const status = local.status === "error" ? "failed"
          : local.status === "stopped" && local.last_completed_at ? "completed"
            : local.status === "stopped" ? "failed" : "running";
        if (!(await this.restoreOperationContext(operation, [
          { entityType: "workspace", entityId: operation.payload.workspaceId },
          { entityType: "agent_session", entityId: sessionId },
        ]))) return;
        await this.transitionOperation(operation, status, { sessionId }, status === "failed" ? "Agent session failed" : null);
        return;
      }
      const remote = await this.toolDependencies?.remoteSessions?.getMapping(sessionId);
      if (remote?.projectId === operation.project_id && operation.status === "running"
        && operation.payload.initialInstructionDelivery === "confirmed"
        && remote.remoteServerId === payload.target
        && await this.storage.projectRemotes.getByProjectAndServer(operation.project_id, remote.remoteServerId)) {
        const detail = await this.toolDependencies?.remoteSessions?.getDetail(remote, {
          maxEntries: 1, maxChars: 256,
        });
        const status = detail?.status === "error" ? "failed"
          : detail?.status === "stopped" ? "completed" : "running";
        if (!(await this.restoreOperationContext(operation, [
          { entityType: "workspace", entityId: operation.payload.workspaceId },
          { entityType: "agent_session", entityId: sessionId },
        ]))) return;
        await this.transitionOperation(operation, status, { sessionId }, status === "failed" ? "Agent session failed" : null);
        return;
      }
      const service = this.toolDependencies?.mutationServices;
      if (!service || !payload.workspaceId || !payload.target || payload.instruction === undefined
        || !payload.permissionMode || !payload.agentType) return;
      // A legacy "local" target names no machine: the hub runs nothing itself.
      if (!(await this.storage.projectRemotes.getByProjectAndServer(
        operation.project_id, payload.target,
      ))) {
        await this.transitionOperation(operation, "failed", {}, "Workspace is no longer authorized");
        return;
      }
      try {
        const created = await service.createAgentSession({
          sessionId, workerSessionId: payload.workerSessionId ?? sessionId,
          idempotencyKey: operation.idempotency_key,
          projectId: operation.project_id, userId: operation.user_id,
          target: payload.target, branch: payload.branch ?? null,
          instruction: payload.instruction,
          permissionMode: payload.permissionMode as "plan" | "edit",
          agentType: payload.agentType as AgentType,
          model: payload.model ?? null,
        });
        if (created.sessionId !== sessionId) throw new Error("Session identity mismatch");
        if (!(await this.restoreOperationContext(operation, [
          { entityType: "workspace", entityId: payload.workspaceId },
          { entityType: "agent_session", entityId: sessionId },
        ]))) return;
        const confirmed = await this.transitionOperation(operation, "running", {
          sessionId, initialInstructionDelivery: "confirmed",
        });
        if (confirmed) {
          const latestLocalProjection = await this.projectLocalSession(sessionId);
          const latestLocal = latestLocalProjection?.session;
          if (latestLocalProjection?.projection.projectId === operation.project_id
            && latestLocal && latestLocal.status !== "running") {
            const latestStatus = latestLocal.status === "stopped" && latestLocal.last_completed_at
              ? "completed" : "failed";
            await this.transitionOperation(confirmed.operation, latestStatus, { sessionId },
              latestStatus === "failed" ? "Agent session failed" : null);
          } else {
            const latestRemote = await this.toolDependencies?.remoteSessions?.getMapping(sessionId);
            if (latestRemote?.projectId === operation.project_id) {
              const detail = await this.toolDependencies?.remoteSessions?.getDetail(latestRemote, {
                maxEntries: 1, maxChars: 256,
              });
              if (detail?.status === "error" || detail?.status === "stopped") {
                const latestStatus = detail.status === "stopped" ? "completed" : "failed";
                await this.transitionOperation(confirmed.operation, latestStatus, { sessionId },
                  latestStatus === "failed" ? "Agent session failed" : null);
              }
            }
          }
        }
      } catch (error) {
        const currentRemote = await this.toolDependencies?.remoteSessions?.getMapping(sessionId);
        const exists = (await this.projectLocalSession(sessionId))?.projection.projectId === operation.project_id
          || (currentRemote?.projectId === operation.project_id
            && currentRemote.remoteServerId === payload.target
            && Boolean(await this.storage.projectRemotes.getByProjectAndServer(
              operation.project_id, currentRemote.remoteServerId,
            )));
        if (!exists && error instanceof Error && error.message === "Session identity mismatch") {
          await this.transitionOperation(operation, "failed", { sessionId }, boundedStreamError(error).message);
        } else {
          console.warn(`[ProjectChat] session operation ${operation.id} remains retryable:`, boundedStreamError(error).message);
          throw error;
        }
      }
      return;
    }
    if (operation.kind === "agent_instruction" && operation.payload.kind === "agent_instruction"
      && operation.payload.delivery !== "confirmed") {
      const service = this.toolDependencies?.mutationServices;
      if (!service || !operation.payload.instruction || !operation.payload.target) return;
      try {
        // A legacy "local" target was a session the hub ran itself; there is
        // nothing left to deliver it to.
        const target = operation.payload.target;
        if (target === "local") throw new Error("Agent session is no longer authorized");
        const mapping = await this.toolDependencies?.remoteSessions?.getMapping(operation.payload.sessionId);
        if (!mapping || mapping.projectId !== operation.project_id
          || mapping.remoteServerId !== target.remoteServerId
          || mapping.remoteSessionId !== target.remoteSessionId
          || !(await this.storage.projectRemotes.getByProjectAndServer(
            operation.project_id, mapping.remoteServerId,
          ))) {
          throw new Error("Agent session is no longer authorized");
        }
        const sent = await service.sendAgentInstruction({
          projectId: operation.project_id, userId: operation.user_id,
          sessionId: operation.payload.sessionId, instruction: operation.payload.instruction,
          target, idempotencyKey: operation.idempotency_key,
        });
        if (!sent) throw new Error("Agent session did not accept the instruction");
        if (!(await this.restoreOperationContext(operation, [
          { entityType: "agent_session", entityId: operation.payload.sessionId },
        ]))) return;
        await this.transitionOperation(operation, "completed", { delivery: "confirmed" });
      } catch (error) {
        const message = boundedStreamError(error).message;
        if (message.includes("no longer authorized")) {
          await this.transitionOperation(operation, "failed", { delivery: "pending" }, message);
        } else {
          console.warn(`[ProjectChat] instruction operation ${operation.id} remains retryable:`, message);
          throw error;
        }
      }
      return;
    }
    if (operation.kind === "schedule_run" && operation.payload.kind === "schedule_run") {
      const schedule = await this.storage.scheduledTasks.getById(operation.payload.scheduleId);
      if (!schedule || schedule.project_id !== operation.project_id) {
        await this.transitionOperation(operation, "failed", {}, "Schedule is no longer authorized");
        return;
      }
      const run = await this.storage.scheduledTaskRuns.getById(operation.payload.runId);
      if (run?.project_id === operation.project_id && run.schedule_id === operation.payload.scheduleId) {
        const status = run.status === "starting" || run.status === "running" ? "running"
          : run.status === "completed" || run.status === "skipped" ? "completed" : "failed";
        if (!(await this.restoreOperationContext(operation, [
          { entityType: "schedule", entityId: operation.payload.scheduleId },
          { entityType: "schedule_run", entityId: operation.payload.runId },
        ]))) return;
        await this.transitionOperation(operation, status, {
          scheduleId: operation.payload.scheduleId, runId: operation.payload.runId, contextConfirmed: true,
        }, status === "failed" ? "Schedule run failed" : null);
        return;
      }
      if (operation.status === "pending" && this.toolDependencies?.mutationServices) {
        const result = await this.toolDependencies.mutationServices.runScheduleNow(
          operation.payload.scheduleId, operation.payload.runId,
        );
        const [persisted, authorizedSchedule] = await Promise.all([
          this.storage.scheduledTaskRuns.getById(operation.payload.runId),
          this.storage.scheduledTasks.getById(operation.payload.scheduleId),
        ]);
        if (!authorizedSchedule || authorizedSchedule.project_id !== operation.project_id) {
          await this.transitionOperation(operation, "failed", {}, "Schedule is no longer authorized");
        } else if (!("error" in result) && result.runId !== operation.payload.runId) {
          await this.transitionOperation(operation, "failed", {}, "Schedule run identity mismatch");
        } else if (persisted?.project_id === operation.project_id
          && persisted.schedule_id === operation.payload.scheduleId) {
          if (!(await this.restoreOperationContext(operation, [
            { entityType: "schedule", entityId: operation.payload.scheduleId },
            { entityType: "schedule_run", entityId: operation.payload.runId },
          ]))) return;
          const status = persisted.status === "starting" || persisted.status === "running" ? "running"
            : persisted.status === "completed" || persisted.status === "skipped" ? "completed" : "failed";
          const confirmed = await this.transitionOperation(operation, status, { contextConfirmed: true },
            status === "failed" ? "Schedule run failed" : null);
          if (confirmed && status === "running") {
            const latest = await this.storage.scheduledTaskRuns.getById(operation.payload.runId);
            if (latest?.project_id === operation.project_id
              && latest.schedule_id === operation.payload.scheduleId
              && latest.status !== "starting" && latest.status !== "running") {
              const latestStatus = latest.status === "completed" || latest.status === "skipped"
                ? "completed" : "failed";
              await this.transitionOperation(confirmed.operation, latestStatus, {},
                latestStatus === "failed" ? "Schedule run failed" : null);
            }
          }
        } else if ("error" in result) {
          console.warn(`[ProjectChat] schedule operation ${operation.id} remains retryable:`, boundedStreamError(result.error).message);
          throw new Error(result.error);
        }
      }
    }
  }

  private async restoreOperationContext(
    operation: import("./storage/types.js").ProjectChatOperation,
    refs: Array<{ entityType: import("./storage/types.js").ProjectChatContextEntityType; entityId?: string }>,
  ): Promise<boolean> {
    if (refs.some(({ entityId }) => !entityId)) return false;
    try {
      return Boolean(await this.storage.projectChatContextRefs.touchMany(
        operation.thread_id, operation.project_id, operation.user_id,
        refs as Array<{ entityType: import("./storage/types.js").ProjectChatContextEntityType; entityId: string }>,
      ));
    } catch {
      return false;
    }
  }

  private async isAssignedBranchAuthorized(projectId: string, branch: string | null | undefined): Promise<boolean> {
    if (branch === null || branch === undefined) return true;
    const workspaces = await this.storage.searchCache.listWorkspacesByProject(projectId, 20);
    for (const workspace of workspaces) {
      if (workspace.branch !== branch) continue;
      if (await this.storage.projectRemotes.getByProjectAndServer(projectId, workspace.targetId)) return true;
    }
    return false;
  }

  private async findAuthorized(threadId: string, userId: string): Promise<ProjectChatThread | undefined> {
    if (!userId || this.closingThreads.has(threadId) || this.lifecycle(threadId).deleted) return undefined;
    const thread = await this.storage.projectChatThreads.getOwnedById(threadId, userId);
    if (!thread) return undefined;
    const project = await this.storage.projects.getById(thread.project_id, userId);
    if (!project) return undefined;
    return this.storage.projectChatThreads.getById(thread.id, thread.project_id, userId);
  }

  private async authorize(threadId: string, userId: string): Promise<ProjectChatThread> {
    const thread = await this.findAuthorized(threadId, userId);
    if (!thread) throw new ProjectChatNotFoundError();
    return thread;
  }

  private async loadLiveThread(thread: ProjectChatThread, generation: number): Promise<LiveThread> {
    const existing = this.liveThreads.get(thread.id);
    if (existing) return existing;
    const loading = this.loadingThreads.get(thread.id);
    if (loading) return loading;

    let promise!: Promise<LiveThread>;
    promise = Promise.all([
      this.storage.projectChatMessages.listPageBefore(
        thread.id,
        thread.project_id,
        thread.user_id,
        {
          beforeSequence: null,
          limit: PROJECT_CHAT_LIVE_MESSAGE_LIMIT,
          maxUtf8Bytes: PROJECT_CHAT_LIVE_MESSAGE_BYTE_LIMIT,
        },
      ),
      this.storage.projectChatWorkItems.listNonterminal(thread.id, thread.project_id, thread.user_id),
    ])
      .then(async ([messagePage, workItems]): Promise<LiveThread> => {
        if (!messagePage) throw new ProjectChatNotFoundError();
        const messages = messagePage.messages;
        const contextRefs = await listProjectChatPublicContextRefs(this.storage, thread).catch(() => []);
        this.assertLifecycle(thread.id, generation);
        const live: LiveThread = {
          thread,
          messages,
          hasEarlierMessages: messagePage.hasMore,
          nextSequence: messagePage.newestSequence + 1,
          status: "idle",
          queue: workItems.map((work) => this.queueFromWorkItem(work)),
          contextRefs,
          subscribers: new Set(),
          abortController: null,
          activeWork: null,
          activeSlot: null,
          activeWorkItemId: null,
          activeAttempt: null,
          activeTurnId: null,
          pendingApprovals: new Map(),
          writeTail: Promise.resolve(),
          evictionTimer: null,
          queuedAt: null,
          contextRefreshGeneration: 0,
          contextRefreshFlight: null,
          contextRefreshBroadcast: false,
        };
        this.liveThreads.set(thread.id, live);
        return live;
      })
      .finally(() => {
        if (this.loadingThreads.get(thread.id) === promise) this.loadingThreads.delete(thread.id);
      });
    this.loadingThreads.set(thread.id, promise);
    return promise;
  }

  private lifecycle(threadId: string): ThreadLifecycle {
    let lifecycle = this.lifecycles.get(threadId);
    if (!lifecycle) {
      lifecycle = { generation: 0, deleted: false };
      this.lifecycles.set(threadId, lifecycle);
    }
    return lifecycle;
  }

  private assertLifecycle(threadId: string, generation: number, allowShutdown = false): void {
    const lifecycle = this.lifecycle(threadId);
    if (lifecycle.deleted || lifecycle.generation !== generation || this.closingThreads.has(threadId)) {
      throw new ProjectChatNotFoundError();
    }
    if (this.shuttingDown && !allowShutdown) throw new Error("Project Chat manager is shutting down");
  }

  private trackOperation<T>(operation: Promise<T>): Promise<T> {
    const tracked = operation.finally(() => this.outstandingOperations.delete(tracked));
    this.outstandingOperations.add(tracked);
    return tracked;
  }

  private canPersistTurn(live: LiveThread, turnId: string): boolean {
    return live.activeTurnId === turnId &&
      !this.lifecycle(live.thread.id).deleted &&
      !this.closingThreads.has(live.thread.id);
  }

  private terminalMessageId(workItemId: string, attempt: number): string {
    const digest = createHash("sha256").update(`${workItemId}\0${attempt}`).digest("hex");
    return `turn-end-${digest}`;
  }

  private async settleWithin<T>(promise: Promise<T>, timeoutMs = this.drainTimeoutMs): Promise<
    | { status: "fulfilled"; value: T }
    | { status: "rejected"; reason: unknown }
    | { status: "timeout" }
  > {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      promise.then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason: unknown) => ({ status: "rejected" as const, reason }),
      ),
      new Promise<{ status: "timeout" }>((resolve) => {
        timeout = setTimeout(() => resolve({ status: "timeout" }), timeoutMs);
      }),
    ]);
    if (timeout) clearTimeout(timeout);
    return result;
  }

  private async detachActiveWork(
    live: LiveThread,
    persistence: "accepted" | "stopped" | "none",
    resumeQueue: boolean,
  ): Promise<void> {
    const work = live.activeWork;
    if (!work) return;
    const drained = await this.settleWithin(work);
    if (drained.status !== "timeout" || live.activeWork !== work) return;
    const workItemId = live.activeWorkItemId;
    const attempt = live.activeAttempt;
    const slot = live.activeSlot;
    live.activeTurnId = null;
    live.abortController = null;
    live.activeWork = null;
    live.activeSlot = null;
    live.activeWorkItemId = null;
    live.activeAttempt = null;
    live.writeTail = Promise.resolve();
    live.status = "idle";
    if (slot) this.releaseTurnSlot(slot);

    if (workItemId && attempt !== null && persistence === "accepted") {
      await this.settleWithin(this.storage.projectChatWorkItems.markAccepted(
        workItemId,
        live.thread.id,
        live.thread.project_id,
        live.thread.user_id,
        attempt,
      ));
    } else if (workItemId && attempt !== null && persistence === "stopped") {
      const terminal = this.storage.projectChatWorkItems.finish({
        id: workItemId,
        thread_id: live.thread.id,
        project_id: live.thread.project_id,
        user_id: live.thread.user_id,
        attempt,
        status: "stopped",
        error: null,
        turn_end_id: this.terminalMessageId(workItemId, attempt),
        turn_end_content: JSON.stringify({ status: "stopped" }),
      }).then((result) => {
        if (this.liveThreads.get(live.thread.id) === live &&
          !this.lifecycle(live.thread.id).deleted) this.publishMessage(live, result.turnEnd);
        return result;
      });
      await this.settleWithin(terminal);
    }

    if (!resumeQueue) return;
    if (live.queue.length > 0 && !this.shuttingDown && !this.closingThreads.has(live.thread.id)) {
      this.pump(live);
    } else {
      this.broadcastStatus(live);
      this.scheduleEviction(live);
    }
  }

  private cancelEviction(live: LiveThread): void {
    if (!live.evictionTimer) return;
    clearTimeout(live.evictionTimer);
    live.evictionTimer = null;
  }

  private scheduleEviction(live: LiveThread): void {
    this.cancelEviction(live);
    if (this.shuttingDown || this.lifecycle(live.thread.id).deleted || live.activeWork ||
      live.status !== "idle" || live.queue.length > 0 || live.subscribers.size > 0) return;
    live.evictionTimer = setTimeout(() => {
      live.evictionTimer = null;
      if (this.liveThreads.get(live.thread.id) !== live || live.activeWork ||
        live.status !== "idle" || live.queue.length > 0 || live.subscribers.size > 0) return;
      this.liveThreads.delete(live.thread.id);
    }, this.idleEvictionMs);
    live.evictionTimer.unref?.();
  }

  private pump(live: LiveThread): void {
    if (live.activeWork || this.shuttingDown || this.closingThreads.has(live.thread.id)) return;
    if (live.queue.length === 0) return;
    if (!this.canStartTurn(live)) {
      this.enqueuePump(live);
      return;
    }
    this.startPump(live);
  }

  /**
   * Park a thread that has work but no slot. Queueing is invisible to the
   * caller and only shows up as latency, so every entry into this state is
   * logged once with the cap that caused it.
   */
  private enqueuePump(live: LiveThread): void {
    if (!this.pendingPumpIds.has(live.thread.id)) {
      this.pendingPumpIds.add(live.thread.id);
      this.pendingPumps.push(live);
    }
    if (live.queuedAt === null) {
      live.queuedAt = Date.now();
      const reason = this.activeTurnCount >= this.maxConcurrentTurns ? "global" : "per-user";
      console.warn(`[ProjectChat] turn queued (thread=${live.thread.id} `
        + `user=${live.thread.user_id} reason=${reason} `
        + `active=${this.activeTurnCount}/${this.maxConcurrentTurns} `
        + `userActive=${this.activeTurnsByUser.get(live.thread.user_id) ?? 0}`
        + `/${this.maxConcurrentTurnsPerUser} waiting=${this.pendingPumps.length})`);
    }
    if (live.status !== "queued") {
      live.status = "queued";
      this.broadcastStatus(live);
    }
  }

  /** A turn may start only when both the global and the per-user cap allow it. */
  private canStartTurn(live: LiveThread): boolean {
    if (this.activeTurnCount >= this.maxConcurrentTurns) return false;
    const active = this.activeTurnsByUser.get(live.thread.user_id) ?? 0;
    return active < this.maxConcurrentTurnsPerUser;
  }

  private startPump(live: LiveThread): void {
    if (live.activeWork || this.shuttingDown || this.closingThreads.has(live.thread.id)) return;
    const queued = live.queue.shift();
    if (!queued) return;
    this.pendingPumpIds.delete(live.thread.id);
    const userId = live.thread.user_id;
    if (live.queuedAt !== null) {
      console.warn(`[ProjectChat] queued turn started after ${Date.now() - live.queuedAt}ms `
        + `(thread=${live.thread.id} user=${userId})`);
      live.queuedAt = null;
    }
    const slot: TurnSlot = { released: false, userId };
    this.activeTurnCount++;
    this.activeTurnsByUser.set(userId, (this.activeTurnsByUser.get(userId) ?? 0) + 1);
    live.activeSlot = slot;
    this.cancelEviction(live);
    let work!: Promise<void>;
    work = this.runTurn(live, queued)
      .catch(() => undefined)
      .finally(() => {
        if (live.activeWork === work) {
          live.activeWork = null;
          live.activeSlot = null;
          live.activeWorkItemId = null;
          live.activeAttempt = null;
          live.abortController = null;
          if (live.queue.length > 0 && !this.shuttingDown && !this.closingThreads.has(live.thread.id)) {
            if (this.pendingPumps.length > 0) {
              this.enqueuePump(live);
            } else {
              this.pump(live);
            }
          } else {
            live.status = "idle";
            this.broadcastStatus(live);
            this.scheduleEviction(live);
          }
        }
        this.releaseTurnSlot(slot);
      });
    live.activeWork = work;
  }

  private releaseTurnSlot(slot: TurnSlot): void {
    if (slot.released) return;
    slot.released = true;
    this.activeTurnCount = Math.max(0, this.activeTurnCount - 1);
    const remaining = (this.activeTurnsByUser.get(slot.userId) ?? 0) - 1;
    if (remaining > 0) this.activeTurnsByUser.set(slot.userId, remaining);
    else this.activeTurnsByUser.delete(slot.userId);
    this.drainPendingPumps();
  }

  private drainPendingPumps(): void {
    // Entries that lost their work are dropped up front: with a per-user cap a
    // blind shift can no longer be relied on to reach and discard them.
    for (let index = this.pendingPumps.length - 1; index >= 0; index -= 1) {
      const live = this.pendingPumps[index];
      if (!live.activeWork && live.queue.length > 0 && !this.closingThreads.has(live.thread.id)
        && this.liveThreads.get(live.thread.id) === live) continue;
      this.pendingPumps.splice(index, 1);
      this.pendingPumpIds.delete(live.thread.id);
    }
    while (!this.shuttingDown && this.activeTurnCount < this.maxConcurrentTurns) {
      // Skip past users already at their cap so they cannot hold the head of
      // the queue against another tenant waiting behind them.
      const index = this.pendingPumps.findIndex((live) => this.canStartTurn(live));
      if (index < 0) return;
      const [live] = this.pendingPumps.splice(index, 1);
      this.pendingPumpIds.delete(live.thread.id);
      this.startPump(live);
    }
  }

  private async runTurn(live: LiveThread, queued: QueuedTurn): Promise<void> {
    const abortController = new AbortController();
    const turnId = randomUUID();
    live.abortController = abortController;
    live.activeWorkItemId = queued.workId;
    live.activeTurnId = turnId;
    let attempt: number | null = null;
    try {
      const running = await this.storage.projectChatWorkItems.markRunning(
        queued.workId,
        live.thread.id,
        live.thread.project_id,
        live.thread.user_id,
      );
      if (!running) return;
      attempt = running.attempt;
      live.activeAttempt = attempt;
      live.status = "running";
      this.broadcastStatus(live);
      const futureUserMessages = new Set(live.queue.map((item) => item.userMessageId));
      const currentUserMessage = live.messages.find((message) => message.id === queued.userMessageId) ?? {
        id: queued.userMessageId,
        thread_id: live.thread.id,
        sequence: 0,
        type: "user" as const,
        content: queued.content,
        created_at: live.thread.updated_at,
      };
      const transcript = live.messages.filter((message) =>
        message.type !== "turn_end" && !futureUserMessages.has(message.id));
      const currentIsInTranscript = transcript.some((message) => message.id === queued.userMessageId);
      const history = transcript.filter((message) => message.id !== queued.userMessageId);
      // The live transcript is bounded and may no longer contain the user
      // message for a recovered running work item. A recovered running turn's
      // partial output follows that instruction, while a not-yet-started turn
      // belongs after prior history. Preserve an in-window copy in place and
      // synthesize the missing copy at the corresponding logical boundary.
      const completeInput = queued.wasRunning
        ? currentIsInTranscript ? transcript : [currentUserMessage, ...transcript]
        : [...history, currentUserMessage];
      const conversationalInput = completeInput.filter((message) => message.type === "user"
        || message.type === "assistant" || message.type === "system");
      const input: ProjectChatRunInput = {
        projectId: live.thread.project_id,
        threadId: live.thread.id,
        userId: live.thread.user_id,
        messages: boundedRecentMessagesKeeping(
          conversationalInput,
          currentUserMessage,
          PROJECT_CHAT_MODEL_MESSAGE_LIMIT,
          PROJECT_CHAT_MODEL_MESSAGE_BYTE_LIMIT,
        ),
        signal: abortController.signal,
        tools: this.toolDependencies
          ? await createProjectChatTools({
            projectId: live.thread.project_id,
            threadId: live.thread.id,
            userId: live.thread.user_id,
            storage: this.storage,
            ...this.toolDependencies,
            onOperationMessage: async () => {
              await this.publishPersistedThreadProjection(live.thread);
            },
          })
          : undefined,
      };
      for await (const event of this.runner.run(input)) {
        if (!event || !PROJECT_CHAT_RUNNER_EVENT_TYPES.has(event.type)
          || typeof event.content !== "string") {
          throw new Error("Project Chat runner emitted an unsupported event type");
        }
        if (abortController.signal.aborted) {
          if (event.type === "tool_approval_request" && event.resolveApproval) {
            try { event.resolveApproval(false); } catch { /* runner already settled */ }
          }
          break;
        }
        if (event.type === "tool_approval_request") {
          const approvalId = event.approvalId ?? this.readApprovalId(event.content);
          const resolveApproval = event.resolveApproval;
          let registered = false;
          let settled = false;
          const settleApproval = (decision: boolean): void => {
            if (settled || !resolveApproval) return;
            settled = true;
            try { resolveApproval(decision); } catch { /* runner already settled */ }
          };
          try {
            await this.append(live, queued, turnId, attempt, event.type, event.content, () => {
              if (!approvalId || !resolveApproval || abortController.signal.aborted ||
                live.activeTurnId !== turnId) {
                settleApproval(false);
                return;
              }
              const previous = live.pendingApprovals.get(approvalId);
              if (previous) previous.resolve(false);
              live.pendingApprovals.set(approvalId, { turnId, resolve: settleApproval });
              this.broadcastApprovals(live);
              registered = true;
            });
          } catch (error) {
            if (!registered) settleApproval(false);
            throw error;
          }
        } else {
          const contents = event.type === "assistant"
            ? splitUtf8Content(event.content, PROJECT_CHAT_LIVE_MESSAGE_BYTE_LIMIT)
            : [event.content];
          for (const content of contents) {
            await this.append(live, queued, turnId, attempt, event.type, content);
          }
        }
      }
      if (!this.canPersistTurn(live, turnId)) return;
      const status = abortController.signal.aborted ? "stopped" : "completed";
      try {
        await this.finishWorkWithRetry(live, queued, turnId, attempt, status, null);
      } catch {
        // A terminal write failure leaves the work nonterminal for recovery.
      }
    } catch (error) {
      if (!this.canPersistTurn(live, turnId)) return;
      if (attempt === null) return;
      if (abortController.signal.aborted) {
        try {
          await this.finishWorkWithRetry(live, queued, turnId, attempt, "stopped", null);
        } catch {
          // A terminal write failure leaves the work nonterminal for recovery.
        }
        return;
      }
      const publicError = sanitizeProjectChatPublicError(error);
      try {
        await this.append(
          live,
          queued,
          turnId,
          attempt,
          "error",
          publicError,
        );
        await this.finishWorkWithRetry(
          live,
          queued,
          turnId,
          attempt,
          "failed",
          publicError,
        );
      } catch {
        // Preserve the original failure when persistence is also unavailable.
      }
    } finally {
      this.settlePendingApprovals(live, turnId, false);
      if (live.activeTurnId === turnId) live.activeTurnId = null;
    }
  }

  private async acceptWork(
    live: LiveThread,
    input: { id: string; userMessageId: string; content: string },
  ): Promise<QueuedTurn> {
    const accepted = await this.storage.projectChatWorkItems.accept({
      id: input.id,
      user_message_id: input.userMessageId,
      thread_id: live.thread.id,
      project_id: live.thread.project_id,
      user_id: live.thread.user_id,
      content: input.content,
    });
    return {
      ...this.queueFromWorkItem(accepted.workItem),
      acceptedMessage: accepted.userMessage,
    };
  }

  private async finishWork(
    live: LiveThread,
    queued: QueuedTurn,
    turnId: string,
    attempt: number,
    status: "completed" | "stopped" | "failed",
    error: string | null,
    turnEndId: string = randomUUID(),
  ): Promise<ProjectChatMessage> {
    const previousWrite = live.writeTail;
    let release!: () => void;
    live.writeTail = new Promise<void>((resolve) => { release = resolve; });
    await previousWrite;
    try {
      if (!this.canPersistTurn(live, turnId)) throw new ProjectChatNotFoundError();
      const publicError = error === null ? null : sanitizeProjectChatPublicError(error);
      const result = await this.storage.projectChatWorkItems.finish({
        id: queued.workId,
        thread_id: live.thread.id,
        project_id: live.thread.project_id,
        user_id: live.thread.user_id,
        attempt,
        is_current: () => this.canPersistTurn(live, turnId),
        status,
        error: publicError,
        turn_end_id: turnEndId,
        turn_end_content: JSON.stringify({
          status: status === "failed" ? "error" : status,
        }),
      });
      if (!this.canPersistTurn(live, turnId)) throw new ProjectChatNotFoundError();
      this.publishMessage(live, result.turnEnd);
      return result.turnEnd;
    } finally {
      release();
    }
  }

  private async finishWorkWithRetry(
    live: LiveThread,
    queued: QueuedTurn,
    turnId: string,
    attempt: number,
    status: "completed" | "stopped" | "failed",
    error: string | null,
  ): Promise<ProjectChatMessage> {
    const turnEndId = this.terminalMessageId(queued.workId, attempt);
    let lastError: unknown;
    for (let retry = 0; retry < this.terminalRetryAttempts; retry++) {
      const settled = await this.settleWithin(
        this.finishWork(live, queued, turnId, attempt, status, error, turnEndId),
        this.terminalAttemptTimeoutMs,
      );
      if (settled.status === "fulfilled") return settled.value;
      lastError = settled.status === "rejected"
        ? settled.reason
        : new Error("Project Chat terminal persistence timed out");
      if (settled.status === "timeout") live.writeTail = Promise.resolve();
      if (!this.canPersistTurn(live, turnId) || retry + 1 >= this.terminalRetryAttempts) break;
      await new Promise<void>((resolve) => setTimeout(resolve, this.terminalRetryDelayMs));
    }
    throw lastError;
  }

  private async append(
    live: LiveThread,
    queued: QueuedTurn,
    turnId: string,
    attempt: number,
    type: ProjectChatStreamEvent["type"] | "error",
    content: string,
    beforeBroadcast?: (message: ProjectChatMessage) => void,
  ): Promise<ProjectChatMessage> {
    const previousWrite = live.writeTail;
    let release!: () => void;
    live.writeTail = new Promise<void>((resolve) => { release = resolve; });
    await previousWrite;
    let message: ProjectChatMessage;
    try {
      if (!this.canPersistTurn(live, turnId)) throw new ProjectChatNotFoundError();
      const publicContent = type === "error"
        ? sanitizeProjectChatPublicError(content)
        : type === "tool_result"
          ? sanitizeProjectChatPublicToolResult(content)
          : content;
      const persisted = await this.storage.projectChatWorkItems.appendEvent({
        id: queued.workId,
        thread_id: live.thread.id,
        project_id: live.thread.project_id,
        user_id: live.thread.user_id,
        attempt,
        is_current: () => this.canPersistTurn(live, turnId),
        message_id: randomUUID(),
        type,
        content: publicContent,
      });
      if (!persisted) throw new ProjectChatNotFoundError();
      if (!this.canPersistTurn(live, turnId)) throw new ProjectChatNotFoundError();
      beforeBroadcast?.(persisted);
      this.publishMessage(live, persisted);
      message = persisted;
    } finally {
      release();
    }
    if (type === "tool_result") void this.refreshContextRefsBestEffort(live);
    return message;
  }

  private publishMessage(live: LiveThread, message: ProjectChatMessage): void {
    if (message.thread_id !== live.thread.id) return;
    const existingIndex = live.messages.findIndex((existing) => existing.id === message.id);
    if (existingIndex >= 0) {
      const existing = live.messages[existingIndex];
      if (existing.sequence !== message.sequence || existing.type !== message.type) return;
      if (existing.content === message.content) return;
      live.messages[existingIndex] = message;
      live.nextSequence = Math.max(live.nextSequence, message.sequence + 1);
      const bounded = boundedRecentMessages(
        live.messages, PROJECT_CHAT_LIVE_MESSAGE_LIMIT, PROJECT_CHAT_LIVE_MESSAGE_BYTE_LIMIT,
      );
      if (bounded.length !== live.messages.length) {
        live.messages = bounded;
        live.hasEarlierMessages = true;
        this.broadcastMessages(live);
        return;
      }
      this.broadcast(live, {
        JsonPatch: [{
          op: "replace",
          path: `/messages/${existingIndex}`,
          value: { type: "ENTRY", content: message },
        }],
      });
      return;
    }
    live.messages.push(message);
    live.messages.sort((left, right) => left.sequence - right.sequence);
    live.nextSequence = Math.max(live.nextSequence, message.sequence + 1);
    const bounded = boundedRecentMessages(
      live.messages, PROJECT_CHAT_LIVE_MESSAGE_LIMIT, PROJECT_CHAT_LIVE_MESSAGE_BYTE_LIMIT,
    );
    if (bounded.length !== live.messages.length) {
      live.messages = bounded;
      live.hasEarlierMessages = true;
      this.broadcastMessages(live);
      return;
    }
    const index = live.messages.findIndex((existing) => existing.id === message.id);
    this.broadcast(live, {
      JsonPatch: [{
        op: "add",
        path: `/messages/${index}`,
        value: { type: "ENTRY", content: message },
      }],
    });
  }

  private async publishPersistedThreadProjection(thread: ProjectChatThread): Promise<void> {
    const page = await this.storage.projectChatMessages.listPageBefore(
      thread.id, thread.project_id, thread.user_id,
      {
        beforeSequence: null,
        limit: PROJECT_CHAT_LIVE_MESSAGE_LIMIT,
        maxUtf8Bytes: PROJECT_CHAT_LIVE_MESSAGE_BYTE_LIMIT,
      },
    );
    const live = this.liveThreads.get(thread.id);
    if (!live || live.thread.project_id !== thread.project_id || live.thread.user_id !== thread.user_id
      || this.lifecycle(thread.id).deleted || this.closingThreads.has(thread.id)) return;
    if (!page) return;
    live.hasEarlierMessages ||= page.hasMore;
    for (const message of page.messages) this.publishMessage(live, message);
    await this.refreshContextRefsBestEffort(live);
  }

  private snapshot(live: LiveThread): ProjectChatSnapshot {
    return {
      identity: {
        projectId: live.thread.project_id,
        threadId: live.thread.id,
        userId: live.thread.user_id,
      },
      thread: live.thread,
      messages: [...live.messages],
      hasEarlierMessages: live.hasEarlierMessages,
      earliestSequence: live.messages[0]?.sequence ?? null,
      status: live.status,
      activeTurnId: live.activeTurnId,
      pendingApprovalIds: [...live.pendingApprovals.keys()].sort(),
      queueLength: live.queue.length,
      contextRefs: [...live.contextRefs],
    };
  }

  private broadcastMessages(live: LiveThread): void {
    this.broadcast(live, {
      JsonPatch: [{
        op: "replace",
        path: "/messages",
        value: {
          type: "MESSAGES",
          content: [...live.messages],
          hasEarlierMessages: live.hasEarlierMessages,
          earliestSequence: live.messages[0]?.sequence ?? null,
        },
      }],
    });
  }

  private async refreshContextRefs(live: LiveThread, broadcast = true): Promise<void> {
    live.contextRefreshGeneration += 1;
    live.contextRefreshBroadcast ||= broadcast;
    if (live.contextRefreshFlight) return live.contextRefreshFlight;
    const flight = (async () => {
      while (true) {
        const generation = live.contextRefreshGeneration;
        const next = await listProjectChatPublicContextRefs(this.storage, live.thread);
        if (generation !== live.contextRefreshGeneration) continue;
        const shouldBroadcast = live.contextRefreshBroadcast;
        live.contextRefreshBroadcast = false;
        if (JSON.stringify(next) !== JSON.stringify(live.contextRefs)) {
          live.contextRefs = next;
          if (shouldBroadcast) {
            this.broadcast(live, {
              JsonPatch: [{
                op: "replace",
                path: "/contextRefs",
                value: { type: "CONTEXT", content: [...next] },
              }],
            });
          }
        }
        return;
      }
    })();
    const wrapped = flight.finally(() => {
      if (live.contextRefreshFlight === wrapped) live.contextRefreshFlight = null;
    });
    live.contextRefreshFlight = wrapped;
    return wrapped;
  }

  private async refreshContextRefsBestEffort(live: LiveThread, broadcast = true): Promise<void> {
    try {
      await this.refreshContextRefs(live, broadcast);
    } catch {
      // Context is a recoverable projection of already-durable references.
      // A transient projection read must not turn a successfully persisted
      // conversation event into a failed commander turn; reconnect/open will
      // send a fresh authoritative snapshot.
    }
  }

  private broadcastStatus(live: LiveThread): void {
    this.broadcast(live, {
      JsonPatch: [
        {
          op: "replace",
          path: "/status",
          value: { type: "STATUS", content: live.status },
        },
        {
          op: "replace",
          path: "/activeTurnId",
          value: { type: "ACTIVE_TURN", content: live.activeTurnId },
        },
        {
          op: "replace",
          path: "/queueLength",
          value: { type: "QUEUE", content: live.queue.length },
        },
      ],
    });
  }

  private broadcast(live: LiveThread, frame: ProjectChatWsMessage): void {
    for (const socket of live.subscribers) this.sendFrame(socket, frame);
  }

  private sendFrame(socket: WebSocket, frame: ProjectChatWsMessage): void {
    if (typeof socket.readyState === "number" && socket.readyState !== 1) return;
    try { socket.send(JSON.stringify(frame)); } catch { /* disconnected */ }
  }

  private readApprovalId(content: string): string | null {
    try {
      const parsed = JSON.parse(content) as { approvalId?: unknown };
      return typeof parsed.approvalId === "string" && parsed.approvalId ? parsed.approvalId : null;
    } catch {
      return null;
    }
  }

  private settlePendingApprovals(
    live: LiveThread,
    turnId: string | null,
    decision: boolean,
  ): void {
    if (!turnId) return;
    let changed = false;
    for (const [approvalId, pending] of live.pendingApprovals) {
      if (pending.turnId !== turnId) continue;
      live.pendingApprovals.delete(approvalId);
      changed = true;
      try { pending.resolve(decision); } catch { /* runner already settled */ }
    }
    if (changed) this.broadcastApprovals(live);
  }

  private broadcastApprovals(live: LiveThread): void {
    this.broadcast(live, {
      JsonPatch: [{
        op: "replace",
        path: "/pendingApprovalIds",
        value: { type: "APPROVALS", content: [...live.pendingApprovals.keys()].sort() },
      }],
    });
  }

  private queueFromWorkItem(work: ProjectChatWorkItem): QueuedTurn {
    return {
      workId: work.id,
      userMessageId: work.user_message_id,
      content: work.content,
      wasRunning: work.attempt > 0,
    };
  }
}
