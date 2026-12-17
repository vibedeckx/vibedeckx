import { randomUUID } from "crypto";
import { AGENT_TYPES, DEFAULT_AGENT_TYPE } from "./agent-types.js";
import type { AgentSession, ReviewSpan, Storage, WorkflowRun, WorkflowRunStep, WorkflowRunStepKind, WorkflowVerdict } from "./storage/types.js";
import type { EventBus, GlobalEvent } from "./event-bus.js";
import type { AgentMessage, AgentType, NotificationDisposition, TextPart } from "./agent-types.js";
import { findTurnOpeningUserEntryIndex, reviewReadyId, sessionResultReadyId, workflowFailedId } from "./notification-milestones.js";
import { deliverInstruction, instructionContentHash, serializeSessionMutation } from "./instruction-delivery.js";
import { captureReviewTarget, hasDrifted, type ReviewTarget } from "./utils/review-target.js";
import { captureSnapshot, computeScope, resolveStartSnapshot, type SnapshotState } from "./utils/review-snapshot.js";
import { snippetTitle } from "./utils/conversation-title.js";
import { parseVerdict } from "./utils/review-verdict.js";
import { parseRepeatParams, RepeatLoopError, RepeatLoopRunner, type RepeatLoopHost, type StartRepeatLoopOptions } from "./workflow-repeat-loop.js";
import { resolveWorktreePath } from "./utils/worktree-paths.js";
import type {
  ActivateAgentSessionInput,
  ActivationResult,
  CancelPreparedSessionInput,
  CancelResult,
  PrepareAgentSessionInput,
  PrepareResult,
} from "./agent-session-lifecycle.js";

/**
 * Minimal surface the engine needs from the agent runtime (structural): the
 * prepared-session lifecycle for a fresh reviewer (design §10.4 — prepare
 * without spawning, activate with the prompt, cancel to a tombstone) and the
 * plain message path for everything that talks to an already-active session.
 */
export interface AgentOps {
  /** Lifecycle `prepare`: a pending reviewer identity — no process, no sidebar. */
  prepareReviewer(input: PrepareAgentSessionInput): Promise<PrepareResult>;
  /** Lifecycle `activate`: spawn + first instruction under a run-scoped key. */
  activateReviewer(input: ActivateAgentSessionInput): Promise<ActivationResult>;
  /** Lifecycle `cancel`: a pending reviewer becomes a tombstone; active rows are left alone. */
  cancelReviewer(input: CancelPreparedSessionInput): Promise<CancelResult>;
  sendUserMessage(
    sessionId: string,
    content: string,
    projectPath?: string,
    userId?: string,
    opts?: {
      origin?: "workflow";
      notificationDisposition?: NotificationDisposition;
      /**
       * Runs after the user entry is durable and strictly BEFORE stdin. The
       * engine records a dispatch step's `user_entry_index` here; a throw
       * aborts the send with stdin untouched.
       */
      onUserEntryPersisted?: (entryIndex: number) => Promise<void>;
    },
  ): Promise<boolean>;
  /** Write a final title and claim the one-shot slot (AI titling never fires). */
  setFinalSessionTitle(sessionId: string, title: string): Promise<void>;
  switchMode(sessionId: string, projectPath: string, newMode: "plan" | "edit"): Promise<boolean>;
  /**
   * Raw sparse entries (holes preserved) — index space matches entry indices.
   * Async because a dormant session's transcript is read from storage.
   */
  getRawMessages(sessionId: string): Promise<AgentMessage[]>;
  /** Optional: push a raw WS frame to a session's stream subscribers. */
  broadcastRawToSession?(sessionId: string, payload: Record<string, unknown>): void;
  /** Stop a session's process (repeat loop: one item per session). Optional for review-only hosts. */
  stopSession?(sessionId: string, opts?: { note?: string }): Promise<unknown>;
}

export class WorkflowError extends Error {
  constructor(public code: "session-busy" | "no-completed-turn" | "spawn-failed" | "bad-state" | "send-failed" | "source-running" | "reviewer-unavailable", message: string) {
    super(message);
  }
}

const LOOP_DEADLINE_CHECK_MS = 60_000;
/** Reason of an automatic hop the user took over just before it was sent. */
const HANDED_OVER = "handed over to the user";

/** Grace before re-reading a source transcript whose turn_end may not be written yet. */
const SOURCE_IDLE_RECHECK_MS = 1_500;

/**
 * What a review run keeps in `params`. Only one field today: the user ended
 * the loop while the source was still applying this round's feedback, so the
 * fix finishes but no next round is opened.
 */
export interface ReviewRunParams {
  stopAfterCurrent?: boolean;
}

export function parseReviewParams(run: Pick<WorkflowRun, "kind" | "params">): ReviewRunParams {
  if (run.kind === "repeat" || !run.params) return {};
  try {
    const parsed: unknown = JSON.parse(run.params);
    return parsed && typeof parsed === "object" ? parsed as ReviewRunParams : {};
  } catch {
    return {};
  }
}

/** Statuses a run can never leave — see failRun / cancelRun. */
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(["completed", "cancelled", "failed"]);

/**
 * Prefix of `run.error` while a dispatch's outcome is unknown: the run stays in
 * its waiting state, so a real completion is still attributed.
 */
export const DELIVERY_UNKNOWN_PREFIX = "投递结果未知";
const REREVIEW_DELIVERY_UNKNOWN =
  `${DELIVERY_UNKNOWN_PREFIX}：复审任务可能已送达 reviewer。若其完成，结果会自动归属；否则请结束本次 review 后重新发起。`;

/** The engine's own abort: the step was abandoned (cancel/takeover) while the send was in flight. */
class DispatchSupersededError extends Error {}

/**
 * Outcome of one dispatch (Phase 2 prerequisite design §2.4).
 * `accepted`: the runtime took it; the step waits to be claimed.
 * `no_side_effect`: provably nothing reached stdin; the step is abandoned and
 *   the caller rolls the run back. `busy` = the target was mid-turn.
 * `unknown`: we cannot tell; the step stays dispatched and the run stays in
 *   its waiting state so a real completion is still accepted.
 */
type DispatchOutcome =
  | { kind: "accepted"; step: WorkflowRunStep }
  | { kind: "no_side_effect"; busy: boolean; reason: string }
  | { kind: "unknown"; step: WorkflowRunStep; reason: string };

// ---------- notification dispositions for workflow-authored turns ----------

/**
 * A reviewer's turn: the run — not the session — owns the attention event. Its
 * completion becomes exactly one `review_ready` on the
 * waiting_reviewer → waiting_feedback transition, so suppressing the generic
 * session milestone here is what stops one review from dinging twice.
 */
const REVIEWER_TURN = {
  origin: "workflow",
  notificationDisposition: "milestone-managed",
} as const satisfies { origin: "workflow"; notificationDisposition: NotificationDisposition };

/**
 * Approved feedback delivered to the source session. Workflow-authored, but the
 * source's *modification* is a separate user-facing deliverable — reviewer
 * feedback and the fix that follows it are two distinct attention milestones —
 * so this turn is a plain `result`.
 */
const FEEDBACK_TURN = {
  origin: "workflow",
  notificationDisposition: "result",
} as const satisfies { origin: "workflow"; notificationDisposition: NotificationDisposition };

/**
 * Feedback an unattended loop relayed by itself. The fix is not the user's
 * deliverable yet — the loop re-reviews it straight away, and the next
 * review_ready is the attention event — so only a failure rings here. When the
 * loop stops at the re-review gate after all, the claim writes the result
 * milestone itself (see notifyUnattendedFixStopped).
 */
const AUTO_FEEDBACK_TURN = {
  origin: "workflow",
  notificationDisposition: "failures-only",
} as const satisfies { origin: "workflow"; notificationDisposition: NotificationDisposition };

// ---------- pure helpers (exported for tests / reuse) ----------

const MAX_CONTEXT_CHARS = 2000;
const MAX_SELF_REPORT_CHARS = 4000;
/** Below this length an assistant message is treated as a "done" stub, not a self-report. */
const SELF_REPORT_MIN_CHARS = 80;

function cap(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + "…" : text;
}

function userTextOf(e: AgentMessage): string | null {
  if (e.type !== "user") return null;
  if (typeof e.content === "string") return e.content;
  const text = e.content
    .filter((p): p is TextPart => p.type === "text")
    .map((p) => p.text)
    .join("\n");
  return text || null;
}

export function extractLatestTurnEndIndex(entries: AgentMessage[]): number | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.type === "turn_end") return i;
  }
  return null;
}

export function extractLastAssistantBefore(entries: AgentMessage[], beforeIndex: number): string | null {
  for (let i = beforeIndex - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.type === "assistant" && typeof e.content === "string" && e.content.trim()) return e.content;
  }
  return null;
}

export function extractLastAssistantInTurn(entries: AgentMessage[], beforeIndex: number): string | null {
  for (let i = beforeIndex - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.type === "user") return null;
    if (e?.type === "assistant" && typeof e.content === "string" && e.content.trim()) return e.content;
  }
  return null;
}

export function extractTaskContextBefore(entries: AgentMessage[], turnEndIndex: number): string | null {
  for (let i = turnEndIndex - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.type === "user" && typeof e.content === "string" && e.content.trim()) {
      return e.content.length > 2000 ? e.content.slice(0, 2000) + "…" : e.content;
    }
  }
  return null;
}

/**
 * First real user message of the session — the original intent, verbatim.
 * Skips harness-injected event notifications (they are user-typed but not
 * something the user wrote).
 */
export function extractFirstUserMessage(entries: AgentMessage[]): string | null {
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e?.type !== "user" || e.event) continue;
    const text = userTextOf(e)?.trim();
    if (text) return cap(text, MAX_CONTEXT_CHARS);
  }
  return null;
}

/**
 * The author's own account of the work: last substantial assistant message
 * before `beforeIndex`. Short "done"-style stubs are skipped in favor of an
 * earlier substantial summary; if nothing substantial exists, the last
 * non-empty stub is returned rather than nothing. `withinTurn` stops the walk
 * at the previous user message — used for re-reviews, where an older turn's
 * summary would describe stale work.
 */
export function extractAuthorSelfReport(
  entries: AgentMessage[],
  beforeIndex: number,
  opts?: { withinTurn?: boolean },
): string | null {
  let fallback: string | null = null;
  for (let i = beforeIndex - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.type === "user" && opts?.withinTurn) break;
    if (e?.type !== "assistant" || typeof e.content !== "string") continue;
    const text = e.content.trim();
    if (!text) continue;
    if (text.length >= SELF_REPORT_MIN_CHARS) return cap(text, MAX_SELF_REPORT_CHARS);
    if (fallback === null) fallback = text;
  }
  return fallback;
}

/**
 * Frames the author's summary as claims to verify, not facts (anchoring
 * antidote): reviewers inherit confidence from context, so the self-report is
 * explicitly re-labeled as the object under review. Tag-delimited because the
 * report may itself contain markdown fences.
 *
 * "Unverified" is scoped to claims about the code. An author's reading of what
 * the user asked for cannot be checked against code, and a blanket "unverified"
 * let the reviewer discard it unweighed and side with the brief's paraphrase.
 */
function selfReportSection(report: string | null): string | null {
  if (!report) return null;
  return [
    "\n## Author's self-report (unverified)",
    "The implementing agent described its own work as follows. Treat every claim as unverified — verify first the claims that bear on whether the work achieves its goal, and look for problems the self-report does not mention.",
    "This applies to claims about what the code does. Where the author explains how they read the user's request, the code cannot settle it — weigh that reading against the user's own words in the brief instead of dismissing it as unverified.",
    "<author-self-report>",
    report,
    "</author-self-report>",
  ].join("\n");
}

/**
 * Shared ending for first review and re-review. Three-way verdict rather than
 * ship/no-ship: "cannot-verify" gives a reviewer with thin evidence an honest
 * exit instead of an overconfident ship. Blocking and non-blocking findings are
 * separated so polish notes cannot dilute blockers. The verdict line IS parsed
 * (utils/review-verdict.ts, exact match on the three values) to pick the
 * gate's primary action — change its label or values there in lockstep. The
 * rest is relayed verbatim through the human approval gate, never parsed.
 *
 * The blocking bar is stated before the list because "blocking" is otherwise
 * read as "anything I would have done differently": reviewers with no cost
 * model escalate speculative hardening and taste into blockers, and the author
 * side of the loop then pays for it in complexity. Worth-fixing AND real is the
 * bar in both directions — it licenses genuine defects as much as it filters
 * over-engineering.
 */
const VERDICT_INSTRUCTIONS = [
  "\nThe bar for blocking: a real defect that is worth fixing — wrong behavior, a case a user or caller will actually hit, a security or data-loss risk, or a missing test for logic that matters. Report those plainly; do not soften a real problem because the fix is inconvenient.",
  "Not blocking: over-engineering — speculative hardening, defenses against inputs this code cannot receive, abstractions or configurability for cases nobody has asked for, or a rewrite in your preferred style. When the fix would add more complexity than the problem it prevents is worth, it is a non-blocking note at most.",
  "Both halves matter equally: solve real problems, and do not over-engineer.",
  "Return the complete review in your final response. Do not create a plan file, ask to start implementation, or replace the verdict with a reference to an earlier message or file.",
  "\nEnd your final message with:",
  "1. Verdict — exactly one of: ship / needs-changes / cannot-verify, alone on its own line (e.g. `Verdict: ship`). Use cannot-verify when you could not gather enough evidence to judge, rather than guessing.",
  "2. Blocking findings — what must change before shipping, each specific and actionable (say explicitly when there are none).",
  "3. Non-blocking notes — style and polish, briefly, clearly separated from the blocking list.",
] as const;

export function buildReviewerPrompt(opts: {
  taskContext: string | null;
  originalIntent: string | null;
  authorSelfReport: string | null;
  /**
   * Tier 1: LLM-distilled brief; replaces both verbatim conversation
   * sections (original request + latest user message) — the distiller has
   * read the whole conversation, so a verbatim excerpt adds nothing but
   * noise (often a bare "ok" confirming a proposal). The author self-report
   * stays alongside it — the brief carries intent, the self-report carries
   * the author's claims to audit; they are orthogonal (distillation
   * deliberately strips completion claims).
   */
  intentBrief?: string | null;
  /**
   * Blind review ("Blind" in the review dialog): withhold every
   * session-derived section — brief, verbatim excerpts, author self-report —
   * and tell the reviewer to infer intent from the repository alone. The
   * point is an unanchored second look: any author narrative would re-import
   * the assumptions the user asked to escape. Repo-derived context (scope,
   * git history) stays — it is evidence, not narrative.
   */
  blind?: boolean;
  reviewFocus: string | null;
  target: ReviewTarget;
  /**
   * Files the reviewed turn actually changed, from snapshot delta. When set
   * with a non-empty list, the prompt confines the reviewer to these files and
   * treats everything else in the worktree as out of scope. Null when snapshots
   * were unavailable (pre-feature session or capture failure) — the prompt then
   * tells the reviewer the scope is unknown.
   */
  scope?: { changedFiles: string[]; startHead: string } | null;
}): string {
  const blind = opts.blind === true;
  // In single-turn sessions the first user message IS the turn's task — don't
  // print it twice.
  const intent = !blind && opts.originalIntent !== opts.taskContext ? opts.originalIntent : null;
  const brief = blind ? null : opts.intentBrief || null;
  const taskContext = blind ? null : opts.taskContext;
  const selfReport = blind ? null : opts.authorSelfReport;
  const hasExcerpt = Boolean(intent || taskContext || selfReport);
  const scope = opts.scope && opts.scope.changedFiles.length > 0 ? opts.scope : null;
  // A no-diff turn whose author left a substantial self-report was almost
  // certainly an analysis/plan turn: the deliverable IS that reasoning, not a
  // diff. Point the reviewer at it instead of declaring "nothing in scope".
  const noDiffWithAnalysis =
    Boolean(selfReport) && (selfReport as string).trim().length >= SELF_REPORT_MIN_CHARS;
  return [
    "You are a code reviewer agent. Another agent just completed work in this workspace; review it critically and independently.",
    blind
      ? "\n## Independent review\nBy design you have been given no context from the conversation that produced this work — no task statement, no author summary. Infer the intent from the change itself, the repository, and its history, and open your verdict message by stating that inferred intent in one or two sentences. Do not assume any agreement, exemption, or constraint that is not evidenced in the repository; if a behavior looks wrong but could plausibly be intentional, report it marked \"possibly intended — needs author confirmation\" rather than staying silent."
      : null,
    brief ? `\n## Intent brief (distilled from the source conversation)\n${brief}` : null,
    !brief && intent ? `\n## Original request (the user's first message in this session, verbatim)\n${intent}` : null,
    // Deliberately not titled "Original task": in confirmation-style
    // conversations the latest message is often just "ok" — informative as
    // the user's last word, misleading as a statement of the task.
    !brief && taskContext ? `\n## Latest user message (verbatim)\n${taskContext}` : null,
    selfReportSection(selfReport),
    opts.reviewFocus ? `\n## Review focus (from the user)\n${opts.reviewFocus}` : null,
    scope
      ? `\n## Scope — the change under review\n\nThe reviewed turn changed exactly these files:\n${scope.changedFiles.map((f) => `- \`${f}\``).join("\n")}\n\nIt starts from commit \`${scope.startHead}\` — use \`git diff ${scope.startHead} -- <file>\` and \`git log ${scope.startHead}..HEAD\` to see the content.\n\nConfine your review to these files and changes. Other uncommitted or pre-existing changes in the worktree, or changes from other turns, are out of scope unless this change depends on them.`
      : opts.scope != null && opts.scope.changedFiles.length === 0
        ? noDiffWithAnalysis
          ? "\n## Scope — the change under review\n\nThe reviewed turn changed no files. Its deliverable is the analysis and proposed approach in the author self-report above, not a diff — review THAT. Verify the diagnosis against the actual code: are the cited files/lines real and the described mechanism correct? Then stress-test the proposed fix as a plan, before implementation — correctness, side-effects, and completeness. If you instead conclude the turn should have produced a code change and didn't, say so. Do not review unrelated uncommitted or pre-existing changes in the worktree."
          : "\n## Scope — the change under review\n\nThe reviewed turn changed no files. Do not review unrelated uncommitted or pre-existing changes in the worktree — there is nothing in scope for this turn. If you believe the turn should have changed something, say so rather than reviewing out-of-scope code."
        : opts.scope === null
          ? "\n## Scope\n\nThe changed-file set could not be determined (scope unknown) — inspect `git diff`/`git status`/`git log` and judge the relevant range yourself."
          : null,
    "\n## How to review",
    "- Do NOT modify any files — you are in read-only review mode.",
    "- Inspect the actual workspace state yourself: read the relevant files, run `git diff`, `git status` and `git log`.",
    reviewTargetPromptLine(opts.target),
    blind
      ? "- Judge correctness and code quality on the change's own evidence — there is no task statement to judge completeness against. Be specific: reference files and lines."
      : noDiffWithAnalysis
        ? "- Judge correctness and completeness against the task. For this analysis/plan turn the work under review is the reasoning and the proposal, not code quality of a diff. Be specific: reference files and lines."
        : "- Judge correctness, completeness against the task, and code quality. Be specific: reference files and lines.",
    // These two only make sense against a distilled brief: tier 2 has no
    // [settled]/[tentative] marks and no stated scope, and implying it does
    // would suppress findings on the strength of data that doesn't exist.
    brief
      ? "- Where the brief marks a decision, non-goal, or accepted limitation as [settled], do not re-raise the choice itself as a finding; DO report concrete consequences it causes — failure of the core goal, or a correctness, security, or data loss problem. Items marked [tentative] (or unmarked) get normal review. A violated hard constraint is always blocking."
      : null,
    // The brief is a paraphrase: its tightest literal reading can be stricter
    // than what the user said (e.g. "only one model call — the translation"
    // read as a request count when it meant "no cleanup call").
    brief
      ? "- Read each requirement as the user framed it — use the quoted wording and its reason, not the strictest literal reading of a paraphrase. If a requirement supports more than one reasonable reading and the work follows one of them, raise it as a non-blocking note marked \"needs user decision\" rather than blocking on the other."
      : null,
    brief
      ? "- Do not propose enhancements beyond the brief's stated scope — scope expansion is a product decision, not a review finding."
      : null,
    ...VERDICT_INSTRUCTIONS,
    // "deliberately withheld" vs the tier-3 "was unavailable": both are
    // workspace-only prompts, but post-hoc attribution must be able to tell a
    // user choice from a degradation.
    blind
      ? "\n(review context: independent review — session context deliberately withheld; live workspace only)"
      : brief
        ? opts.authorSelfReport
          ? "\n(review context: distilled intent brief + author self-report + live workspace)"
          : "\n(review context: distilled intent brief + live workspace)"
        : hasExcerpt
          ? "\n(review context: deterministic excerpt of the source conversation + live workspace)"
          : "\n(review context: live workspace only — the source conversation was unavailable)",
  ]
    .filter((l): l is string => l !== null)
    .join("\n");
}

function reviewTargetPromptLine(target: ReviewTarget): string | null {
  return target.baseHead
    ? `- The work was captured at commit ${target.baseHead}${target.diffStat ? ` with uncommitted changes (${target.diffStat})` : " with no uncommitted changes"}.`
    : null;
}

/**
 * The pushback rule exists because a reviewer that answers a reasoned
 * "not fixed" by restating its finding turns the loop into a standoff: holding
 * a position is fine, holding it without engaging the counter-argument is not.
 * Requirement-reading disputes are routed to the user because neither agent
 * saw more than a paraphrase of what the user said.
 */
export function buildRereviewerPrompt(opts: {
  taskContext: string | null;
  authorSelfReport: string | null;
  reviewFocus: string | null;
  target: ReviewTarget;
}): string {
  return [
    "The source agent has addressed feedback from your previous review.",
    "Review the latest workspace state again.",
    opts.taskContext ? `\n## Latest source turn\n${opts.taskContext}` : null,
    selfReportSection(opts.authorSelfReport),
    opts.reviewFocus ? `\n## Review focus\n${opts.reviewFocus}` : null,
    "\n## How to review",
    "- Verify whether your previous feedback was addressed correctly.",
    "- Where the author declined a finding and gave reasons, weigh those reasons on their merits before restating it:",
    "  - Persuaded → withdraw the finding and say so explicitly.",
    "  - Not persuaded → you may keep it, but say what in their reasoning is wrong — a fact the code contradicts, a case it misses, a requirement it misreads — with the evidence. Repeating the original finding or the requirement's wording is not a reason; it ends the discussion instead of advancing it.",
    "  - The disagreement is over what the user meant, and the brief's wording supports either reading → do not block on the stricter one. Give both readings, which you find more likely and why, and list it under non-blocking notes as \"needs user decision\" — unless the author's reading causes a concrete defect that meets the blocking bar below.",
    "- Treat the changed areas as new code: look for bugs the fix itself may have introduced, not only whether your old items were closed.",
    "- Check for regressions and remaining correctness or test gaps.",
    "- Do not expand scope: no new enhancement asks, refactors, or abstractions for hypothetical cases. A new blocking finding must be a real defect the fix introduced or exposed — anything else is at most a non-blocking note.",
    "- Do NOT modify files — remain in read-only review mode.",
    reviewTargetPromptLine(opts.target),
    ...VERDICT_INSTRUCTIONS,
  ]
    .filter((line): line is string => line !== null)
    .join("\n");
}

/**
 * The source side of the review loop. Symmetric to `buildReviewerPrompt`: that
 * one labels the author's self-report as unverified, this one labels the
 * reviewer's findings the same way, and for the same reason — the reviewer is
 * read-only and saw only this turn's diff plus a distilled brief, so it can be
 * wrong on the facts while sounding authoritative.
 *
 * The escape hatch is deliberately paired with a per-item accounting duty: an
 * unqualified "use your judgment" makes "I looked, it's fine" the cheapest path
 * and the loop spins. Disagreeing has to cost more than complying. That
 * accounting is also what the next `buildRereviewerPrompt` turn reads as the
 * author self-report — otherwise a re-review can only infer what was done from
 * the workspace.
 */
export function buildFeedbackMessage(feedback: string): string {
  return [
    "[Review Feedback]",
    "A reviewer agent examined your last completed work. It was in read-only mode and saw only this turn's diff plus a distilled brief of the conversation, so it may be working from wrong premises. Treat its findings as input to verify, not as conclusions.",
    "",
    "- Verify each item against the code before changing anything.",
    "- Push back when you have grounds: say what the item gets wrong and leave the code as it is. Do not change code to be agreeable.",
    "- When the dispute is over what the user asked for, quote the user's own words from this conversation — the reviewer cannot see them, so your account of what was meant is otherwise just your claim.",
    "- Address blocking findings first; non-blocking notes need not be done this turn.",
    "- Do not widen the scope: no fixes the reviewer did not raise, no abstractions for hypothetical cases.",
    "- Close with a per-item account: fixed, or not fixed and why.",
    "",
    feedback,
  ].join("\n");
}

/**
 * Injected when the user finishes a discussion round and asks for a clean
 * final verdict. The reviewer's discussion replies are conversational and
 * unsuitable as feedback payloads; this prompt forces one turn whose output
 * IS the payload, which handleTaskCompleted then snapshots verbatim.
 */
export const FINAL_VERDICT_PROMPT = [
  "[Final verdict request]",
  "请把讨论后的最终 review 意见完整输出为面向作者的定稿。这段输出将原样发送给作者——不要包含对话性内容：不要引用讨论过程本身，不要向我提问。",
  "- 吸收讨论中达成一致的修正：撤回的条目不再出现，修订过的条目以修订后的形式给出。",
  "- 保持具体：每条指明文件/位置与问题，以及期望的修复方向。",
  ...VERDICT_INSTRUCTIONS,
].join("\n");

// ---------- engine ----------

interface Participant {
  runId: string;
  /** `task` = a repeat-loop iteration's session: engine-created, engine-driven. */
  role: "source" | "reviewer" | "task";
}

export type ReviewerCandidateUnavailableReason =
  | "deleted"
  | "project-mismatch"
  | "branch-mismatch"
  | "running"
  | "busy"
  | "unsupported-agent"
  | "unavailable";

export interface ReviewerCandidate {
  available: boolean;
  sessionId: string | null;
  title: string | null;
  agentType: AgentType | null;
  /**
   * Epoch ms of the reviewer session's last activity, so the UI can say how
   * stale the reused context is. Optional on the wire: workers older than the
   * field simply omit it and the caller shows no timestamp.
   */
  lastActiveAt?: number | null;
  reason: ReviewerCandidateUnavailableReason | null;
}

/** Valid agent types for reviewer / loop requests, from the shared type list. */
export const REVIEWER_AGENT_TYPES: ReadonlySet<AgentType> = new Set(AGENT_TYPES);

/**
 * How long a run may sit in `preparing` before the engine fails it. The
 * activation call comes from whoever distills the intent brief — this process
 * for local reviews, the hub over the tunnel for remote ones — and that caller
 * can die without a trace (hub restart mid-distill, tunnel drop). Distillation
 * normally takes 1–2 minutes; ten is decisively "not coming back".
 */
export const PREPARE_TIMEOUT_MS = 10 * 60_000;

/**
 * Prompt inputs captured at prepare time and carried in memory to activation.
 * Captured then, not rebuilt at activation, because the source conversation
 * may keep moving while the brief distills — a late rebuild could read past
 * the reviewed turn. Lost on restart; activation then recomputes from the
 * stored cutoff (and degrades scope to null, since the snapshots backing it
 * were in memory too).
 */
interface PendingActivation {
  scope: { changedFiles: string[]; startHead: string } | null;
  taskContext: string | null;
  originalIntent: string | null;
  authorSelfReport: string | null;
}

function parsePreparedContext(raw: string | null | undefined): PendingActivation | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<PendingActivation>;
    if (!parsed || typeof parsed !== "object") return undefined;
    return {
      scope: parsed.scope ?? null,
      taskContext: parsed.taskContext ?? null,
      originalIntent: parsed.originalIntent ?? null,
      authorSelfReport: parsed.authorSelfReport ?? null,
    };
  } catch {
    return undefined;
  }
}

/** The run-scoped activation key: one prompt per run, replay-safe (§10.4). */
export function reviewerActivationKey(runId: string): string {
  return `review:${runId}`;
}

function describePrepareFailure(result: Exclude<PrepareResult, { kind: "prepared" | "replayed" }>): string {
  switch (result.kind) {
    case "expired": return "reviewer 的准备身份已过期或被取消";
    case "idempotency_conflict": return `reviewer 身份冲突：${result.detail}`;
    case "workspace_unavailable": return `workspace 不可用：${result.detail}`;
  }
}

function describeActivationFailure(result: Exclude<ActivationResult, { kind: "activated" | "replayed" | "uncertain" | "in_progress" }>): string {
  switch (result.kind) {
    case "resident_limit": return "常驻 agent 进程已达上限，无法启动 reviewer";
    case "expired": return "reviewer 的准备身份已过期或被取消";
    case "not_found": return "reviewer session 不存在";
    case "idempotency_conflict": return "reviewer 首条指令与已记录的内容不一致";
    case "activation_conflict": return "reviewer 已被其它操作激活";
    case "retryable_failure": return `向 reviewer 投递任务失败（${result.errorCode}）`;
    case "permanent_failure": return `reviewer 无法启动（${result.errorCode}）`;
  }
}

export interface AdhocReviewOptions {
  project: { id: string; path: string };
  branch: string | null;
  sourceSessionId: string;
  reviewFocus?: string;
  sourceTurnEndIndex?: number;
  reviewSpan?: ReviewSpan;
  /**
   * Tier-1 context: LLM-distilled brief of the source conversation, produced
   * front-side (that's where chat-provider keys live). Opaque text to the
   * engine; when absent the prompt falls back to the deterministic excerpt.
   * Fresh reviews only — re-reviews keep their own turn-scoped context.
   * Consumed at activation, not preparation.
   */
  intentBrief?: string;
  /**
   * Blind review: withhold all session-derived context from the reviewer
   * prompt (see buildReviewerPrompt). Fresh reviewers only — a reused
   * reviewer already carries earlier rounds' context, so blind would be a
   * fiction there; routes reject the combination.
   */
  blind?: boolean;
  /** Existing reviewer session to continue. Mutually exclusive with reviewerAgentType. */
  reviewerSessionId?: string;
  /** Agent that runs the review; defaults to claude-code. */
  reviewerAgentType?: AgentType;
  /** Stable identities supplied by a hub durable-intent replay. */
  runId?: string;
  newReviewerSessionId?: string;
  /**
   * Review loop (Phase 2 cut 1): after the source finishes the turn the
   * feedback opened, the engine puts up a gate for the next re-review round —
   * every hop still user-confirmed. Absent = today's single-pass review.
   */
  loop?: { maxRounds: number };
}

export const LOOP_MAX_ROUNDS_DEFAULT = 3;
export const LOOP_MAX_ROUNDS_LIMIT = 10;

export class WorkflowEngine {
  private eventBus?: EventBus;
  /** sessionId → participation in an active run (rebuilt on boot). */
  private participants = new Map<string, Participant>();
  /**
   * Source session → the loop run whose automatic next hop (relaying the
   * feedback, or starting the re-review) waits for the source to go idle. The
   * completion event fires before the source's status leaves `running`, so a
   * first attempt can land too early.
   */
  private autoWaiting = new Map<string, { runId: string; action: "relay" | "rereview" }>();
  /** runId → prompt inputs captured at prepare time (see PendingActivation). */
  private pendingActivations = new Map<string, PendingActivation>();
  /** runId → armed preparation-timeout timer. */
  private prepareTimers = new Map<string, NodeJS.Timeout>();
  /** runId → in-flight activation, so concurrent calls join instead of double-sending. */
  private activationFlights = new Map<string, Promise<WorkflowRun>>();

  constructor(
    private storage: Storage,
    private agentOps: AgentOps,
    /** Test seams only. */
    private testHooks?: { runCheckCommand?: RepeatLoopHost["runCheckCommand"] },
  ) {}

  setEventBus(bus: EventBus): void {
    this.eventBus = bus;
    bus.subscribe((event: GlobalEvent) => {
      if (event.type === "session:taskCompleted") {
        void this.handleTaskCompleted(event).catch((err) =>
          console.error("[WorkflowEngine] handleTaskCompleted failed:", err),
        );
      } else if (event.type === "session:status" && event.status !== "running"
          && this.autoWaiting.has(event.sessionId)) {
        const { runId, action } = this.autoWaiting.get(event.sessionId)!;
        this.autoWaiting.delete(event.sessionId);
        void (action === "relay" ? this.autoRelay(runId, true) : this.autoRereview(runId, true));
      } else if (event.type === "session:status" && event.status !== "running"
          && this.participants.get(event.sessionId)?.role === "task") {
        // A turn that did NOT complete emits no taskCompleted at all; for an
        // unattended loop that would be a silent stall.
        void this.repeat.onSessionIdle(event.sessionId).catch((err) =>
          console.error("[WorkflowEngine] repeat-loop idle check failed:", err),
        );
      }
      if (event.type === "session:status" && event.status !== "running") {
        // Independent of the branches above: a source applying feedback is no
        // longer a tracked participant (it was released when the feedback went
        // out), so this looks at open feedback steps instead.
        void this.onSourceIdle(event.sessionId).catch((err) =>
          console.error("[WorkflowEngine] feedback idle check failed:", err),
        );
      }
    });
  }

  // ---------- repeat-until-done loops (workflow-repeat-loop.ts) ----------

  private repeatRunner?: RepeatLoopRunner;
  private get repeat(): RepeatLoopRunner {
    return this.repeatRunner ??= new RepeatLoopRunner({
      storage: this.storage,
      agentOps: this.agentOps,
      emitRunUpdated: (run) => this.emitRunUpdated(run),
      track: (run) => this.trackParticipants(run),
      untrack: (run) => this.untrackRun(run),
      milestoneCreated: () => this.onMilestoneCreated?.(),
      runCheckCommand: this.testHooks?.runCheckCommand,
    });
  }

  startRepeatLoop(opts: StartRepeatLoopOptions): Promise<WorkflowRun> {
    return this.mapRepeatErrors(() => this.repeat.start(opts));
  }

  private loopDeadlineTimer?: NodeJS.Timeout;

  shutdown(): void {
    if (this.loopDeadlineTimer) clearInterval(this.loopDeadlineTimer);
  }

  /** Repeat loops' time cap for iterations that never end. `now` is a test seam. */
  checkLoopDeadlines(now: number = Date.now()): Promise<void> {
    return this.repeat.checkDeadlines(now);
  }

  /** `pause` = finish the current item, then stop at a gate. */
  async pauseLoop(runId: string): Promise<WorkflowRun> {
    const run = await this.requireRepeatRun(runId);
    return this.mapRepeatErrors(() => this.repeat.pause(run));
  }

  async resumeLoop(runId: string): Promise<WorkflowRun> {
    const run = await this.requireRepeatRun(runId);
    return this.mapRepeatErrors(() => this.repeat.resume(run));
  }

  /** Set (`at`, epoch ms) or clear (`null`) a loop gate's scheduled resume. */
  async scheduleLoopResume(runId: string, at: number | null): Promise<WorkflowRun> {
    const run = await this.requireRepeatRun(runId);
    return this.mapRepeatErrors(() => this.repeat.scheduleResume(run, at));
  }

  /** Close a finished loop's card in Main Chat. Idempotent: closing a closed card is a no-op. */
  async dismissFinishedLoop(runId: string): Promise<WorkflowRun> {
    const run = await this.requireRepeatRun(runId);
    if (run.status !== "completed") throw new WorkflowError("bad-state", "The loop has not finished yet");
    if (!(await this.storage.workflowRuns.dismiss(runId))) return run;
    const done = (await this.storage.workflowRuns.getById(runId))!;
    this.emitRunUpdated(done);
    return done;
  }

  private async requireRepeatRun(runId: string): Promise<WorkflowRun> {
    const run = await this.storage.workflowRuns.getById(runId);
    if (!run || run.kind !== "repeat") throw new WorkflowError("bad-state", "This run is not a loop");
    return run;
  }

  private async mapRepeatErrors<T>(effect: () => Promise<T>): Promise<T> {
    try {
      return await effect();
    } catch (err) {
      if (err instanceof RepeatLoopError) throw new WorkflowError(err.code, err.message);
      throw err;
    }
  }

  /** Boot recovery (spec §3.4). Call once after storage is ready. */
  async init(): Promise<void> {
    // Steps first: they know, per dispatch, whether stdin was ever written.
    // Runs they settle skip the blanket "something may have been missed"
    // notes below, which remain for pre-step runs and undecidable cases.
    const settled = await this.reconcileOpenSteps();
    const active = await this.storage.workflowRuns.getAllActive();
    // Dead-man's switch for repeat loops. An interval rather than a timer per
    // run: nothing to re-arm after a restart or a resume.
    this.loopDeadlineTimer = setInterval(() => {
      void this.checkLoopDeadlines().catch((err) => console.warn("[WorkflowEngine] loop deadline check failed:", err));
    }, LOOP_DEADLINE_CHECK_MS);
    this.loopDeadlineTimer.unref();
    for (const run of active) {
      if (settled.has(run.id)) {
        // nothing: reconciliation already wrote this run's state and note
      } else if (run.kind === "repeat") {
        await this.repeat.recover(run);
      } else if (run.status === "sending_feedback") {
        // Crash mid-send: honest at-most-once — never auto-resend.
        await this.storage.workflowRuns.update(run.id, {
          status: "waiting_feedback",
          error:
            "发送状态未知：服务在发送反馈期间重启。请检查 source session 是否已收到反馈，再决定重发或结束。",
        });
        run.status = "waiting_feedback";
      } else if (run.status === "waiting_feedback" && run.loop_id) {
        // A restart between an unattended claim and its relay leaves a gate
        // nobody was told about. Idempotent for every gate that did ring.
        await this.notifyFeedbackGate(run);
      } else if (run.status === "waiting_reviewer") {
        await this.storage.workflowRuns.update(run.id, {
          error: "服务重启，可能错过 reviewer 完成事件。若 reviewer 已完成，请打开其窗口查看，或结束本次 review。",
        });
      } else if (run.status === "preparing") {
        // Restart lost the in-memory prompt inputs, but the activation call
        // may still arrive (a hub distilling for a remote review survives a
        // worker restart). Give it the remainder of the window, then fail
        // visibly instead of leaving the placeholder spinning forever.
        const createdAt = Date.parse(
          run.created_at.includes("T") ? run.created_at : run.created_at.replace(" ", "T") + "Z",
        );
        const elapsed = Number.isFinite(createdAt) ? Date.now() - createdAt : PREPARE_TIMEOUT_MS;
        this.armPrepareTimeout(run.id, PREPARE_TIMEOUT_MS - elapsed);
      }
      this.trackParticipants(run);
    }
  }

  /**
   * Restart reconciliation (design §2.7). A crash emits no completion event —
   * crash repair writes `turn_end{server_restart}` silently — so every step
   * still `dispatched` is decided here, from evidence:
   *
   *  - no entry index (for a fresh reviewer: neither on the step nor on the
   *    session row) ⇒ stdin was never written ⇒ proven no side effect: abandon
   *    and roll the run back exactly as a live send failure would. The user
   *    gets the ordinary button back and may even edit before re-sending.
   *  - an index, and the turn it opened completed ⇒ late claim, same
   *    transaction as a live one.
   *  - an index, and that turn ended any other way ⇒ abandon; whether the
   *    instruction was acted on is unprovable, so the run keeps an honest note.
   *  - an index and no turn_end after it ⇒ leave it; nothing to decide yet.
   *
   * Returns the ids of runs whose state this pass decided.
   */
  private async reconcileOpenSteps(): Promise<Set<string>> {
    const settled = new Set<string>();
    const steps = this.storage.workflowRunSteps;
    for (const step of await steps.listAllOpen()) {
      try {
        const run = await this.storage.workflowRuns.getById(step.run_id);
        if (!run) { await steps.abandon(step.id, "run no longer exists"); continue; }

        const entryIndex = await this.effectiveEntryIndex(step);
        if (step.kind === "task_prompt" && entryIndex === null) {
          // Never reached stdin. A run still `preparing` is simply dispatched
          // again by recover(); one already past it has lost its iteration.
          if (run.status === "running_task") { await this.repeat.abnormalEnd(step, "server_restart"); settled.add(run.id); }
          else await steps.abandon(step.id, "never delivered: no entry index was recorded before the restart");
          continue;
        }
        if (entryIndex === null) {
          await steps.abandon(step.id, "never delivered: no entry index was recorded before the restart");
          if (await this.rollBackUndeliveredStep(run, step)) settled.add(run.id);
          continue;
        }

        const entries = await this.agentOps.getRawMessages(step.session_id);
        let turnEndIndex: number | null = null;
        for (let i = entryIndex + 1; i < entries.length; i++) {
          if (entries[i]?.type === "turn_end") { turnEndIndex = i; break; }
        }
        if (turnEndIndex === null) continue;

        const turnEnd = entries[turnEndIndex] as Extract<AgentMessage, { type: "turn_end" }>;
        // Entries written before outcomes existed only ever marked completions.
        const outcome = turnEnd.outcome ?? "completed";
        const completed = outcome === "completed" || outcome === "completed_with_pending_tasks";
        if (completed && findTurnOpeningUserEntryIndex(entries, turnEndIndex) === entryIndex) {
          await this.claimStep(step, entries, turnEndIndex, { live: false });
          settled.add(run.id);
          continue;
        }

        if (step.kind === "task_prompt") {
          // Interrupted mid-item: never re-run on its own — whether the item's
          // side effects happened is not ours to know. A gate, and the bell.
          await this.repeat.abnormalEnd(step, outcome);
          settled.add(run.id);
          continue;
        }
        await steps.abandon(step.id, `turn ended: ${outcome}`);
        if (TERMINAL_STATUSES.has(run.status)) continue;
        if (step.kind === "feedback") {
          await this.storage.workflowRuns.transition(run.id, "sending_feedback", "waiting_feedback", {
            error: "发送状态未知：服务在发送反馈期间重启。请检查 source session 是否已收到反馈，再决定重发或结束。",
          });
        } else if (run.status === "waiting_reviewer") {
          await this.storage.workflowRuns.update(run.id, {
            error: "reviewer 的这一轮因服务重启而中断，没有产出可用的结论。可在其窗口中继续对话后重新生成终稿，或结束本次 review。",
          });
        }
        settled.add(run.id);
      } catch (err) {
        console.error(`[WorkflowEngine] reconciling step ${step.id} failed; left dispatched:`, err);
      }
    }
    return settled;
  }

  /** The run-side half of "this dispatch provably never reached stdin". */
  private async rollBackUndeliveredStep(run: WorkflowRun, step: WorkflowRunStep): Promise<boolean> {
    if (TERMINAL_STATUSES.has(run.status)) return false;
    const note = "上次投递因服务重启未送达（目标 session 没有收到任何内容），可直接重新操作。";
    switch (step.kind) {
      case "feedback":
        // From sending_feedback (crashed mid-send) — or already back at the
        // gate with an "unknown" note that this evidence now resolves.
        if (!(await this.storage.workflowRuns.transition(run.id, "sending_feedback", "waiting_feedback", { error: note }))
            && run.status === "waiting_feedback") {
          await this.storage.workflowRuns.update(run.id, { error: note });
        }
        return true;
      case "final_verdict":
        return this.storage.workflowRuns.transition(run.id, "waiting_reviewer", "discussing", { error: note });
      case "rereview_prompt":
        // A loop's later round has a gate to go back to — same choice as the
        // live path (approveRereview): unbind the reviewer and let the user
        // confirm again. `init()` rebuilds participants from the row afterwards,
        // so the unbound reviewer is simply not tracked. A one-shot re-review
        // has nothing to return to and fails, as its live send failure does.
        if (run.loop_id && run.round > 1) {
          return this.storage.workflowRuns.transition(run.id, "waiting_reviewer", "waiting_rereview", {
            reviewer_session_id: null,
            error: "复审任务因服务重启未送达 reviewer，可直接重新发起这一轮复审。",
          });
        }
        await this.failRun(run, "复审任务因服务重启未送达 reviewer。请重新发起 review。");
        return true;
      case "reviewer_prompt":
        // Still `preparing`: the activation may be replayed (a hub distilling
        // for a remote review survives a worker restart); it re-opens a step.
        // Past `preparing` the run was waiting on a prompt that never left.
        if (run.status === "preparing") return false;
        await this.failRun(run, "reviewer 的首条指令因服务重启未送达。请重新发起 review。");
        return true;
      case "task_prompt":
        // Repeat-loop steps never get here: reconcileOpenSteps hands them to
        // the repeat-loop runner, which owns that run kind's recovery.
        return false;
    }
  }

  private trackParticipants(run: WorkflowRun): void {
    if (run.kind === "repeat") {
      // A gate's session id is only reserved — nothing exists under it yet.
      if (run.status !== "waiting_resume") this.participants.set(run.source_session_id, { runId: run.id, role: "task" });
      return;
    }
    this.participants.set(run.source_session_id, { runId: run.id, role: "source" });
    if (run.reviewer_session_id) {
      this.participants.set(run.reviewer_session_id, { runId: run.id, role: "reviewer" });
    }
  }

  private untrackRun(run: WorkflowRun): void {
    for (const [sid, p] of this.participants) {
      if (p.runId === run.id) this.participants.delete(sid);
    }
    this.clearPendingActivation(run.id);
  }

  private clearPendingActivation(runId: string): void {
    this.pendingActivations.delete(runId);
    const timer = this.prepareTimers.get(runId);
    if (timer) {
      clearTimeout(timer);
      this.prepareTimers.delete(runId);
    }
  }

  /**
   * Backstop for a run stuck in `preparing` (see PREPARE_TIMEOUT_MS). A timed
   * out preparation becomes a normal failed run — visible in the UI and as a
   * workflow_failed milestone — instead of a placeholder that spins forever.
   * `unref` so an armed timer never holds the process open.
   */
  private armPrepareTimeout(runId: string, delayMs: number): void {
    const existing = this.prepareTimers.get(runId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.prepareTimers.delete(runId);
      void (async () => {
        const run = await this.storage.workflowRuns.getById(runId);
        if (run?.status === "preparing") {
          await this.failRun(run, "review 准备超时：intent brief 的生成方没有回来激活 reviewer。可结束后重新发起。");
        }
        this.pendingActivations.delete(runId);
      })().catch((err) => console.error("[WorkflowEngine] prepare-timeout sweep failed:", err));
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.prepareTimers.set(runId, timer);
  }

  private releaseReservations(runId: string): void {
    for (const [sid, participant] of this.participants) {
      if (participant.runId === runId) this.participants.delete(sid);
    }
  }

  /**
   * A run that ends before its fresh reviewer was activated leaves that
   * reviewer as a pending identity nobody will ever activate. Cancel it to a
   * tombstone (lifecycle §11.1) so the row can never surface or be replayed
   * into a session. An already-active reviewer (reuse, or activation won the
   * race) reports `not_pending` and is deliberately left untouched — the user
   * may still want to read it.
   */
  private async expirePendingReviewer(run: WorkflowRun, reason: "cancelled" | "owner_failed"): Promise<void> {
    if (!run.reviewer_session_id) return;
    try {
      await this.agentOps.cancelReviewer({ sessionId: run.reviewer_session_id, reason });
    } catch (err) {
      console.warn(`[WorkflowEngine] failed to cancel pending reviewer ${run.reviewer_session_id} for run ${run.id}:`, err);
    }
  }

  /**
   * The single place a run becomes `failed`. Goes through a guarded transition
   * out of the run's CURRENT status rather than an unconditional status write,
   * so the failure milestone can only be created by the caller that actually
   * performed the transition — a run that concurrently completed or was
   * cancelled fails the CAS and writes nothing.
   *
   * The milestone targets the participant the user should inspect: the reviewer
   * when one exists, otherwise the source session (a run can fail before its
   * reviewer is ever created).
   */
  // ---------- review loop (Phase 2 cut 1) ----------

  /**
   * The gate run for the next round, if this finished round continues a loop:
   * a loop run whose verdict was not `ship`, and whose source has not been
   * taken by a review the user started in the meantime. The source was
   * released when the feedback was sent, and this claim is asynchronous — a
   * newer review wins and the old loop simply stops. This in-memory check
   * mirrors the start entry's synchronous reservation; the insert itself is
   * guarded again inside the transaction against the persisted active runs.
   */
  private nextRoundGate(run: WorkflowRun, sourceTurnEndIndex: number) {
    if (!run.loop_id || run.verdict === "ship") return undefined;
    if (parseReviewParams(run).stopAfterCurrent) return undefined;
    const holder = this.participants.get(run.source_session_id);
    if (holder && holder.runId !== run.id) return undefined;
    return {
      id: randomUUID(),
      project_id: run.project_id,
      branch: run.branch,
      source_session_id: run.source_session_id,
      source_turn_end_index: sourceTurnEndIndex,
      review_focus: run.review_focus,
      // Captured when the re-review is actually confirmed — the workspace may
      // keep changing while the gate waits.
      review_target: null,
      loop_id: run.loop_id,
      round: run.round + 1,
      max_rounds: run.max_rounds,
      loop_manual: run.loop_manual,
    };
  }

  /**
   * `announceNextRoundGate`, unless the user ended the loop after the claim
   * read the run but before its transaction committed: the gate made it in
   * anyway, so it is cancelled here rather than announced.
   */
  private async settleNextRoundGate(runId: string, nextRunId: string | undefined, auto: boolean): Promise<void> {
    if (!nextRunId) return;
    const run = await this.storage.workflowRuns.getById(runId);
    if (run && parseReviewParams(run).stopAfterCurrent) {
      const gate = await this.storage.workflowRuns.getById(nextRunId);
      if (gate && !TERMINAL_STATUSES.has(gate.status)) await this.cancelRun(gate.id, "Loop ended by the user.");
      return;
    }
    await this.announceNextRoundGate(nextRunId, auto);
  }

  /** The newest round of `run`'s loop (`run` itself when no later round exists). */
  private async latestLoopRun(run: WorkflowRun): Promise<WorkflowRun> {
    let latest = run;
    for (let round = run.round + 1; run.loop_id; round++) {
      const next = await this.storage.workflowRuns.getLoopRound(run.loop_id, round);
      if (!next) break;
      latest = next;
    }
    return latest;
  }

  /**
   * End a review loop while its source is still applying a round's feedback:
   * the fix runs to completion (stopping it is the user's call, in that
   * session), and no next round opens after it. The run already completed
   * when the feedback was delivered, so the decision lives in its params.
   */
  private async stopLoopAfterFix(run: WorkflowRun): Promise<WorkflowRun> {
    let current = run;
    // CAS on params; a lost race (another End) just re-reads and finds the flag set.
    for (let attempt = 0; attempt < 3 && !parseReviewParams(current).stopAfterCurrent; attempt++) {
      const params = JSON.stringify({ ...parseReviewParams(current), stopAfterCurrent: true } satisfies ReviewRunParams);
      await this.storage.workflowRuns.transition(current.id, "completed", "completed", { params }, current.params);
      current = (await this.storage.workflowRuns.getById(current.id)) ?? current;
    }
    // The fix may have finished a moment ago and opened the next round already.
    const gate = run.loop_id ? await this.storage.workflowRuns.getActiveInLoop(run.loop_id) : undefined;
    if (gate && gate.id !== run.id) await this.cancelRun(gate.id, "Loop ended by the user.");
    this.emitRunUpdated(current);
    return current;
  }

  /**
   * `session:taskCompleted` fires for completed turns only. A source whose
   * feedback turn was stopped or failed would otherwise keep its feedback
   * step `dispatched` until the next restart — the loop silently stalled and
   * Main Chat showing "addressing feedback" forever. Same decision as restart
   * reconciliation: abandon the step; no next round opens.
   */
  private async onSourceIdle(sessionId: string, recheck = true): Promise<void> {
    const open = (await this.storage.workflowRunSteps.getOpenBySession(sessionId)).filter((st) => st.kind === "feedback");
    for (const step of open) {
      const index = await this.effectiveEntryIndex(step);
      if (index === null) continue; // dispatch still in flight
      const entries = await this.agentOps.getRawMessages(sessionId);
      let turnEnd: Extract<AgentMessage, { type: "turn_end" }> | undefined;
      for (let i = index + 1; i < entries.length; i++) {
        const e = entries[i];
        if (e?.type === "turn_end") { turnEnd = e; break; }
      }
      if (!turnEnd) {
        if (recheck) setTimeout(() => void this.onSourceIdle(sessionId, false).catch(() => undefined), SOURCE_IDLE_RECHECK_MS).unref();
        continue;
      }
      const outcome = turnEnd.outcome ?? "completed";
      if (outcome === "completed" || outcome === "completed_with_pending_tasks") continue; // taskCompleted claims it
      if (!(await this.storage.workflowRunSteps.abandon(step.id, `turn ended: ${outcome}`))) continue;
      const run = await this.storage.workflowRuns.getById(step.run_id);
      if (run) this.emitRunUpdated(run);
    }
  }

  /**
   * The insert is conditional (see claimStepAndTransition); read it back to know.
   * With `auto`, the next round starts by itself (see `autoRereview`).
   */
  private async announceNextRoundGate(nextRunId: string | undefined, auto = false): Promise<void> {
    if (!nextRunId) return;
    const gate = await this.storage.workflowRuns.getById(nextRunId);
    if (!gate) return;
    this.trackParticipants(gate);
    this.emitRunUpdated(gate);
    if (auto) await this.autoRereview(gate.id);
  }

  // ---------- unattended review loops ----------
  //
  // Inside the round cap a loop runs by itself while the reviewer says a clear
  // `needs-changes`: its feedback goes to the source as-is, and the source's
  // fix is re-reviewed. The cap is the hand-over point — the LAST round's
  // feedback waits for the user, and so does every round past it. Anything
  // else stops at the gate it reached, which is exactly the manual path:
  // another verdict, a drift note, a claim found by restart reconciliation, a
  // failed attempt, or the user stepping in (`loop_manual`).

  /**
   * Whether a round's feedback goes out without the user. `live` = claimed
   * from a completion event, not by restart reconciliation.
   */
  private shouldAutoRelay(run: WorkflowRun, verdict: WorkflowVerdict | null, driftNote: string | null, live: boolean): boolean {
    return live && run.loop_id !== null && !run.loop_manual && verdict === "needs-changes" && driftNote === null
      && run.max_rounds !== null && run.round < run.max_rounds;
  }

  /**
   * Park an automatic hop until `sessionId` goes idle. False when it already
   * is — the status event may have gone out before the entry was written — and
   * the caller should retry now.
   */
  private async waitForIdle(sessionId: string, runId: string, action: "relay" | "rereview"): Promise<boolean> {
    this.autoWaiting.set(sessionId, { runId, action });
    const session = await this.storage.agentSessions.getById(sessionId);
    if (session?.status === "running") return true;
    if (this.autoWaiting.get(sessionId)?.runId !== runId) return true; // taken by the status event
    this.autoWaiting.delete(sessionId);
    return false;
  }

  private async isStillAutomatic(runId: string): Promise<boolean> {
    return !(await this.storage.workflowRuns.getById(runId))?.loop_manual;
  }

  /** `approveFeedback` with nobody to report to: a failure stays at the gate, and rings. */
  private async autoRelay(runId: string, retried = false): Promise<void> {
    const run = await this.storage.workflowRuns.getById(runId);
    if (run?.status !== "waiting_feedback") return;
    if (!run.loop_manual) {
      try {
        await this.approveFeedback(runId, undefined, { auto: true });
        return;
      } catch (err) {
        const back = await this.storage.workflowRuns.getById(runId);
        if (back?.status !== "waiting_feedback") return;
        if (!retried && err instanceof WorkflowError && err.code === "session-busy") {
          if (await this.waitForIdle(back.source_session_id, runId, "relay")) return;
          return this.autoRelay(runId, true);
        }
        if (!back.error && !back.loop_manual) {
          const reason = err instanceof Error ? err.message : String(err);
          const noted = await this.storage.workflowRuns.update(runId, { error: `自动转发未能发出：${reason}` });
          if (noted) this.emitRunUpdated(noted);
        }
      }
    }
    await this.notifyFeedbackGate(run);
  }

  /**
   * The review_ready milestone an automatic relay skipped, for a gate that
   * ends up waiting for the user after all. Same deterministic id as the one
   * the claim would have written, so it rings at most once.
   */
  private async notifyFeedbackGate(run: WorkflowRun): Promise<void> {
    const step = (await this.storage.workflowRunSteps.listByRun(run.id))
      .filter((st) => st.role === "reviewer" && st.status === "claimed" && st.turn_end_index !== null)
      .at(-1);
    if (!step) return;
    const { inserted } = await this.storage.notificationOutbox.insert(
      this.reviewReadyOutbox(run, step.session_id, step.turn_end_index!),
    );
    if (inserted) this.onMilestoneCreated?.();
  }

  /**
   * `approveRereview` with nobody to report to. Only a clear `needs-changes`
   * within the cap qualifies — the caller checks the verdict; failures land on
   * the gate and ring.
   */
  private async autoRereview(gateId: string, retried = false): Promise<void> {
    const gate = await this.storage.workflowRuns.getById(gateId);
    if (gate?.status !== "waiting_rereview" || gate.loop_manual) return;
    if (gate.max_rounds === null || gate.round > gate.max_rounds) return;
    try {
      await this.approveRereview(gateId, { auto: true });
    } catch (err) {
      const back = await this.storage.workflowRuns.getById(gateId);
      if (back?.status !== "waiting_rereview") return;
      if (!retried && err instanceof WorkflowError && err.code === "source-running") {
        if (await this.waitForIdle(back.source_session_id, gateId, "rereview")) return;
        return this.autoRereview(gateId, true);
      }
      if (back.loop_manual) return; // the user stepped in meanwhile: they are here
      // A rollback inside approveRereview already said why; otherwise say it here.
      if (!back.error) {
        const reason = err instanceof Error ? err.message : String(err);
        const noted = await this.storage.workflowRuns.update(gateId, { error: `自动复审未能发起：${reason}` });
        if (noted) this.emitRunUpdated(noted);
      }
      const { inserted } = await this.storage.notificationOutbox.insert({
        id: workflowFailedId(gateId, "auto-rereview"),
        kind: "workflow_failed",
        project_id: back.project_id,
        branch: back.branch,
        session_id: back.source_session_id,
        workflow_run_id: back.id,
        created_at: Date.now(),
      });
      if (inserted) this.onMilestoneCreated?.();
    }
  }

  /** The reviewer the loop continues with: the previous round's. */
  private async loopReviewerSessionId(gate: WorkflowRun): Promise<string | null> {
    if (!gate.loop_id) return null;
    const previous = await this.storage.workflowRuns.getLoopRound(gate.loop_id, gate.round - 1);
    return previous?.reviewer_session_id ?? null;
  }

  /**
   * Gate action `rereview`: confirm the next round. From here on the round is
   * an ordinary re-review on the reuse path.
   *
   * Unlike the one-shot start, a prompt that provably did not leave does NOT
   * fail the run — one concurrent chat with the reviewer must not end the
   * loop. The run returns to the gate with the reviewer unbound, and the same
   * gate can be retried. An unknown outcome stays in `waiting_reviewer` under
   * the usual step reconciliation.
   */
  async approveRereview(runId: string, opts: { extend?: boolean; auto?: boolean } = {}): Promise<WorkflowRun> {
    const gate = await this.storage.workflowRuns.getById(runId);
    if (!gate || gate.status !== "waiting_rereview") {
      throw new WorkflowError("bad-state", "run 不在等待复审确认的状态");
    }
    const overCap = gate.max_rounds !== null && gate.round > gate.max_rounds;
    if (overCap && !opts.extend) {
      throw new WorkflowError("bad-state", `已达轮次上限（${gate.max_rounds} 轮），需要确认追加一轮`);
    }
    const project = await this.storage.projects.getById(gate.project_id);
    if (!project?.path) throw new WorkflowError("reviewer-unavailable", "项目在本机没有可用路径");
    const reviewerSessionId = await this.loopReviewerSessionId(gate);
    if (!reviewerSessionId) throw new WorkflowError("reviewer-unavailable", "找不到上一轮的 reviewer session");

    // Check-and-reserve, synchronously — the same rule as the start entry: no
    // await between reading the participants table and writing it, so a
    // competing start cannot slip a reservation in between and have it
    // overwritten here. An entry for THIS gate means another `rereview` of it
    // is already in flight (the gate row binds no reviewer, so nothing else
    // puts one there): refuse rather than share — and never release — a
    // reservation this call does not own.
    const held = this.participants.get(reviewerSessionId);
    if (held) {
      throw held.runId === gate.id
        ? new WorkflowError("bad-state", "这一轮复审正在发起中")
        : new WorkflowError("session-busy", "上一轮的 reviewer 正在另一个 review 里");
    }
    this.participants.set(reviewerSessionId, { runId: gate.id, role: "reviewer" });
    // From here on the reservation is ours until the CAS below hands it to the
    // run; every exit before that must give it back.
    const releaseReservation = () => {
      const current = this.participants.get(reviewerSessionId);
      if (current?.runId === gate.id && current.role === "reviewer") this.participants.delete(reviewerSessionId);
    };

    let reviewerSession: AgentSession;
    let entries: AgentMessage[];
    let turnEndIndex: number;
    let target: ReviewTarget;
    try {
      const activeElsewhere = await this.storage.workflowRuns.getActiveBySession(reviewerSessionId);
      if (activeElsewhere && activeElsewhere.id !== gate.id) {
        throw new WorkflowError("session-busy", "上一轮的 reviewer 正在另一个 review 里");
      }
      const reviewerNow = await this.storage.agentSessions.getById(reviewerSessionId);
      if (reviewerNow?.status === "running") {
        throw new WorkflowError("session-busy", "reviewer 正在回复中，请等待其完成后再发起复审");
      }
      reviewerSession = await this.assertReviewerReusable(reviewerSessionId, gate.project_id, gate.branch);

      const sourceSession = await this.storage.agentSessions.getById(gate.source_session_id);
      if (sourceSession?.status === "running") {
        throw new WorkflowError("source-running", "source session 正在运行，请等待当前 turn 完成后再发起复审");
      }
      // Review what the user sees NOW: they may have kept working with the
      // source while the gate waited.
      entries = await this.agentOps.getRawMessages(gate.source_session_id);
      turnEndIndex = extractLatestTurnEndIndex(entries) ?? gate.source_turn_end_index;
      const sourceProjection = await this.storage.agentSessions.getActivityById(gate.source_session_id, "workflow-reviewer");
      const worktreePath = sourceProjection?.worktreePath ?? resolveWorktreePath(project.path, gate.branch);
      target = captureReviewTarget(worktreePath);

      const claimed = await this.storage.workflowRuns.transition(gate.id, "waiting_rereview", "waiting_reviewer", {
        reviewer_session_id: reviewerSessionId, error: null,
      });
      if (!claimed) throw new WorkflowError("bad-state", "run 状态已变化（可能已被处理）");
    } catch (err) {
      releaseReservation();
      throw err;
    }
    await this.storage.workflowRuns.update(gate.id, {
      source_turn_end_index: turnEndIndex,
      review_target: JSON.stringify(target),
      ...(overCap ? { max_rounds: gate.round } : {}),
    });
    const run = (await this.storage.workflowRuns.getById(gate.id))!;

    const outcome = await this.dispatchRereview({
      run, reviewerSession, project: { id: project.id, path: project.path }, entries, turnEndIndex, target,
      stillAutomatic: opts.auto ? () => this.isStillAutomatic(gate.id) : undefined,
    });
    if (outcome.kind === "mode-switch-failed" || outcome.kind === "no_side_effect") {
      const busy = outcome.kind === "no_side_effect" && outcome.busy;
      const handedOver = outcome.kind === "no_side_effect" && outcome.reason === HANDED_OVER;
      const reason = handedOver
        ? "你已介入这个循环，复审改为由你确认。"
        : outcome.kind === "mode-switch-failed"
        ? "无法将 reviewer 恢复为只读 plan 模式，复审未发出。可重试，或结束循环。"
        : busy
          ? "reviewer 正在回复中，复审未发出。请等待其完成后重试。"
          : "复审任务未送达 reviewer（其 session 可能未运行）。可重试，或结束循环。";
      const back = await this.storage.workflowRuns.transition(gate.id, "waiting_reviewer", "waiting_rereview", {
        reviewer_session_id: null, error: reason,
      });
      if (back) releaseReservation();
      const rolled = await this.storage.workflowRuns.getById(gate.id);
      if (rolled) this.emitRunUpdated(rolled);
      throw new WorkflowError(busy ? "session-busy" : outcome.kind === "mode-switch-failed" ? "reviewer-unavailable" : "send-failed", reason);
    }
    const started = outcome.kind === "unknown"
      ? await this.storage.workflowRuns.update(gate.id, { error: REREVIEW_DELIVERY_UNKNOWN }) ?? run
      : run;
    this.emitRunUpdated(started);
    return started;
  }

  /**
   * Gate action `accept`: take the reviewer's result as final and finish the
   * run WITHOUT sending anything to the source. The natural exit on a `ship`
   * verdict (the panel makes it the primary action there), but allowed on any
   * verdict — it is the user's call. A loop ends here: no feedback step, so no
   * next-round gate.
   */
  async acceptResult(runId: string): Promise<WorkflowRun> {
    const accepted = await this.storage.workflowRuns.transition(runId, "waiting_feedback", "completed", { error: null });
    if (!accepted) throw new WorkflowError("bad-state", "run 不在等待反馈确认的状态");
    const done = (await this.storage.workflowRuns.getById(runId))!;
    this.untrackRun(done);
    this.emitRunUpdated(done);
    return done;
  }

  // ---------- re-review (reuse path), shared by the start entry and the loop gate ----------

  /**
   * The checks that make an existing session usable as this workspace's
   * reviewer right now. Throws `reviewer-unavailable`; returns the row.
   */
  private async assertReviewerReusable(reviewerSessionId: string, projectId: string, branch: string | null): Promise<AgentSession> {
    const reviewerSession = await this.storage.agentSessions.getById(reviewerSessionId);
    if (!reviewerSession) {
      throw new WorkflowError("reviewer-unavailable", "上次 reviewer session 已不存在");
    }
    const reviewerProjection = await this.storage.agentSessions.getActivityById(reviewerSessionId, "workflow-reviewer");
    if (!reviewerProjection || reviewerProjection.projectId !== projectId) {
      throw new WorkflowError("reviewer-unavailable", "reviewer session 不属于当前项目");
    }
    if (reviewerProjection.branch !== branch) {
      throw new WorkflowError("reviewer-unavailable", "reviewer session 不属于当前 branch");
    }
    if (reviewerProjection.binding === "checkout"
      && (reviewerProjection.checkoutDeletedAt !== null || reviewerProjection.checkoutStatus !== "ready")) {
      throw new WorkflowError("reviewer-unavailable", "reviewer session 的 workspace checkout 不可用");
    }
    if (!REVIEWER_AGENT_TYPES.has(reviewerSession.agent_type as AgentType)) {
      throw new WorkflowError("reviewer-unavailable", "reviewer agent 类型不可用");
    }
    if (reviewerSession.status !== "stopped") {
      throw new WorkflowError("reviewer-unavailable", "reviewer session 正在运行或不可用");
    }
    return reviewerSession;
  }

  /**
   * Put the reviewer back in read-only plan mode if needed and dispatch the
   * re-review prompt. Reports what happened and decides nothing: the one-shot
   * start fails its run on a prompt that did not leave, the loop gate returns
   * to the gate.
   */
  private async dispatchRereview(opts: {
    run: WorkflowRun;
    reviewerSession: AgentSession;
    project: { id: string; path: string };
    entries: AgentMessage[];
    turnEndIndex: number;
    target: ReviewTarget;
    stillAutomatic?: () => Promise<boolean>;
  }): Promise<DispatchOutcome | { kind: "mode-switch-failed" }> {
    if (opts.reviewerSession.permission_mode !== "plan") {
      let switched = false;
      try {
        switched = await this.agentOps.switchMode(opts.reviewerSession.id, opts.project.path, "plan");
      } catch { /* reported as a stable outcome below */ }
      if (!switched) return { kind: "mode-switch-failed" };
    }
    const prompt = buildRereviewerPrompt({
      taskContext: extractTaskContextBefore(opts.entries, opts.turnEndIndex),
      // Scoped to the fix turn: an older turn's summary would describe the
      // pre-review state and mislead the acceptance pass.
      authorSelfReport: extractAuthorSelfReport(opts.entries, opts.turnEndIndex, { withinTurn: true }),
      reviewFocus: opts.run.review_focus,
      target: opts.target,
    });
    return this.dispatchStep({
      run: opts.run, kind: "rereview_prompt", role: "reviewer", sessionId: opts.reviewerSession.id,
      payload: prompt, projectPath: opts.project.path, turn: REVIEWER_TURN,
      stillAutomatic: opts.stillAutomatic,
    });
  }

  // ---------- dispatch identity (Phase 2 prerequisite design §2) ----------

  /**
   * The user-entry index a step's dispatch was written at. The send path's
   * evidence hook stores it strictly before stdin, so `null` means stdin was
   * never written. A fresh reviewer's first instruction goes through the
   * lifecycle service, which records the same evidence on the session row; the
   * engine copies it over after activation returns, and this read covers the
   * gap (a completion or a crash can land first).
   */
  private async effectiveEntryIndex(step: WorkflowRunStep): Promise<number | null> {
    if (step.user_entry_index !== null) return step.user_entry_index;
    if (step.kind !== "reviewer_prompt") return null;
    const row = await this.storage.agentSessions.getLifecycleById(step.session_id);
    return row?.activation_user_entry_index ?? null;
  }

  /**
   * A retry must be the SAME instruction. If this run already has an open
   * step of this kind (its outcome is unknown, or it is still in flight) and
   * the payload differs, refuse: re-using the key with new content is a ledger
   * conflict, and silently sending the old content would ignore the edit.
   * Call BEFORE any run CAS so a refusal leaves the run untouched.
   */
  private async assertRetryIsSameInstruction(runId: string, kind: WorkflowRunStepKind, payload: string): Promise<void> {
    const open = (await this.storage.workflowRunSteps.listByRun(runId))
      .find((st) => st.kind === kind && st.status === "dispatched");
    if (open && open.payload_hash !== instructionContentHash(payload)) {
      throw new WorkflowError("bad-state", "上一次投递结果未知：请先按原文重试，或结束本次 review 后重新发起。");
    }
  }

  /**
   * One keyed dispatch to an ALREADY-ACTIVE session (everything except a
   * fresh reviewer's activation). Only idle sessions are dispatched to, and
   * the idle check shares the per-session mutex with the user's `/message`
   * route: a dispatch that lands mid-turn would be queued or injected by the
   * CLI and could no longer be told apart from the turn it rode in on. An idle
   * dispatch always opens its own turn, which is what lets attribution be the
   * single rule "the turn's opening entry is the step's entry".
   */
  private async dispatchStep(opts: {
    run: WorkflowRun;
    kind: Exclude<WorkflowRunStepKind, "reviewer_prompt">;
    role: WorkflowRunStep["role"];
    sessionId: string;
    payload: string;
    projectPath: string | undefined;
    turn: typeof REVIEWER_TURN | typeof FEEDBACK_TURN | typeof AUTO_FEEDBACK_TURN;
    /**
     * Automatic hops only: re-checked under the target's session lock, which
     * the `/message` route also holds while it hands a loop over — so a user
     * message to the target and this send cannot interleave.
     */
    stillAutomatic?: () => Promise<boolean>;
  }): Promise<DispatchOutcome> {
    const steps = this.storage.workflowRunSteps;
    const stepId = randomUUID();
    const { step, reused } = await steps.open({
      id: stepId, run_id: opts.run.id, role: opts.role, kind: opts.kind, session_id: opts.sessionId,
      idempotency_key: `run:${opts.run.id}:step:${stepId}`,
      payload_hash: instructionContentHash(opts.payload),
    });

    return serializeSessionMutation(opts.sessionId, async (): Promise<DispatchOutcome> => {
      // Lenient on a missing row, like the pre-checks: only a positively
      // running session blocks.
      const target = await this.storage.agentSessions.getById(opts.sessionId);
      if (target?.status === "running") {
        // A brand-new step never left; a reused one may be the very turn that
        // is running — leave it for its completion to claim.
        if (!reused) await steps.abandon(step.id, "target session busy");
        return { kind: "no_side_effect", busy: true, reason: "target session is mid-turn" };
      }
      if (opts.stillAutomatic && !(await opts.stillAutomatic())) {
        if (!reused) await steps.abandon(step.id, "handed over to the user");
        return { kind: "no_side_effect", busy: false, reason: HANDED_OVER };
      }

      let runtimeAccepted = false;
      try {
        const result = await deliverInstruction({
          storage: this.storage, sessionId: opts.sessionId,
          idempotencyKey: step.idempotency_key, rawContent: opts.payload,
          deliver: async () => {
            runtimeAccepted = await this.agentOps.sendUserMessage(
              opts.sessionId, opts.payload, opts.projectPath, undefined,
              {
                ...opts.turn,
                onUserEntryPersisted: async (entryIndex) => {
                  // Last gate before stdin: if the step was abandoned while
                  // we were sending (cancel, user takeover), abort the send.
                  if (!(await steps.setUserEntryIndex(step.id, entryIndex))) throw new DispatchSupersededError();
                },
              },
            );
            return runtimeAccepted;
          },
        });
        switch (result) {
          case "delivered":
          case "replayed":
            await steps.setError(step.id, null);
            return { kind: "accepted", step };
          case "unconfirmed":
          case "ownership_lost_after_send":
            // The runtime took it; only the ledger's `sent` mark is missing.
            console.warn(`[WorkflowEngine] step ${step.id}: delivered but ledger result was ${result}`);
            return { kind: "accepted", step };
          case "not_running":
          case "conflict":
          case "ownership_lost_before_send":
            await steps.abandon(step.id, `not delivered: ${result}`);
            return { kind: "no_side_effect", busy: false, reason: result };
          case "busy":
            // Another live claim on this key (a previous process's lease has
            // not expired): someone may be sending it right now.
            await steps.setError(step.id, DELIVERY_UNKNOWN_PREFIX);
            return { kind: "unknown", step, reason: result };
        }
      } catch (err) {
        if (runtimeAccepted) {
          // Thrown after the send returned (ledger bookkeeping): it was delivered.
          console.warn(`[WorkflowEngine] step ${step.id}: delivered, then ledger threw:`, err);
          return { kind: "accepted", step };
        }
        // Every throw on the send path happens before stdin (checkout
        // resolution, spawn, strict entry persist, the evidence hook).
        await steps.abandon(step.id, `not delivered: ${err instanceof Error ? err.message : String(err)}`);
        return { kind: "no_side_effect", busy: false, reason: "send threw before stdin" };
      }
    });
  }

  private async failRun(run: WorkflowRun, error: string): Promise<void> {
    // A run that already resolved is not failing now. Without this guard the
    // CAS below would trivially succeed (from === the terminal status it is
    // already in) and turn a completed or user-cancelled run into a spurious
    // "Workflow needs attention" notification — same guard cancelRun applies.
    if (TERMINAL_STATUSES.has(run.status)) return;
    const from = run.status;
    const ok = await this.storage.workflowRuns.transitionWithOutbox(
      run.id, from, "failed", { error },
      {
        // The state the run failed OUT OF: two distinct failures of one run are
        // distinct attention milestones, while a retried transition out of the
        // same state is not.
        id: workflowFailedId(run.id, from),
        kind: "workflow_failed",
        project_id: run.project_id,
        branch: run.branch,
        session_id: run.reviewer_session_id ?? run.source_session_id,
        workflow_run_id: run.id,
        created_at: Date.now(),
      },
    );
    if (!ok) return;
    await this.storage.workflowRunSteps.abandonOpenByRun(run.id, "run failed");
    const failed = await this.storage.workflowRuns.getById(run.id);
    if (failed) {
      this.untrackRun(failed);
      if (from === "preparing") await this.expirePendingReviewer(failed, "owner_failed");
      // Push, don't just persist: a failed run leaves the active set, so pull
      // paths (active-run list) go blank — the reviewer window's failure view
      // and the source panel both live off this pushed terminal frame.
      this.emitRunUpdated(failed);
    }
    this.onMilestoneCreated?.();
  }

  /** Test seam for the failure path (see failRun). */
  async failRunForTest(runId: string, error: string): Promise<void> {
    const run = await this.storage.workflowRuns.getById(runId);
    if (run) await this.failRun(run, error);
  }

  /**
   * Injected by shared-services: nudges NotificationService to drain the local
   * outbox promptly. Latency only — correctness rests on the periodic/startup
   * drains, since this can't fire if the process dies right after the commit.
   */
  setMilestoneListener(listener: () => void): void {
    this.onMilestoneCreated = listener;
  }

  private onMilestoneCreated: (() => void) | null = null;

  /** Sync check used by ChatSessionManager before waking the commander model. */
  shouldSuppressAgentEvent(sessionId: string): boolean {
    // A repeat-loop iteration is the engine's own dispatch, like a reviewer:
    // fifty iterations must not wake the commander fifty times. The loop
    // reports through its milestones instead.
    const role = this.participants.get(sessionId)?.role;
    return role === "reviewer" || role === "task";
  }

  isSessionInActiveRun(sessionId: string): boolean {
    return this.participants.has(sessionId);
  }

  async getReviewerCandidate(sourceSessionId: string): Promise<ReviewerCandidate | null> {
    const previous = await this.storage.workflowRuns.getLatestCompletedBySource(sourceSessionId);
    if (!previous?.reviewer_session_id) return null;

    const unavailable = (reason: ReviewerCandidateUnavailableReason): ReviewerCandidate => ({
      available: false,
      sessionId: null,
      title: null,
      agentType: null,
      lastActiveAt: null,
      reason,
    });
    const source = await this.storage.agentSessions.getById(sourceSessionId);
    const reviewer = await this.storage.agentSessions.getById(previous.reviewer_session_id);
    if (!reviewer) return unavailable("deleted");
    const [sourceProjection, reviewerProjection] = await Promise.all([
      source ? this.storage.agentSessions.getActivityById(source.id, "workflow-reviewer") : undefined,
      this.storage.agentSessions.getActivityById(reviewer.id, "workflow-reviewer"),
    ]);
    if (!sourceProjection || !reviewerProjection) return unavailable("unavailable");
    if (sourceProjection.projectId !== reviewerProjection.projectId
      || reviewerProjection.projectId !== previous.project_id) {
      return unavailable("project-mismatch");
    }
    if (reviewerProjection.branch !== sourceProjection.branch
      || reviewerProjection.branch !== previous.branch) {
      return unavailable("branch-mismatch");
    }
    if ((reviewerProjection.binding === "checkout"
      && (reviewerProjection.checkoutDeletedAt !== null || reviewerProjection.checkoutStatus !== "ready"))) {
      return unavailable("unavailable");
    }
    if (!REVIEWER_AGENT_TYPES.has(reviewer.agent_type as AgentType)) {
      return unavailable("unsupported-agent");
    }
    if (reviewer.status === "running") return unavailable("running");
    if (reviewer.status !== "stopped") return unavailable("unavailable");
    if (this.participants.has(reviewer.id) || await this.storage.workflowRuns.getActiveBySession(reviewer.id)) {
      return unavailable("busy");
    }
    return {
      available: true,
      sessionId: reviewer.id,
      title: reviewer.title ?? null,
      agentType: reviewer.agent_type as AgentType,
      lastActiveAt: reviewerProjection.lastActiveAt,
      reason: null,
    };
  }

  /**
   * Single-shot start, preserved for old callers and durable-intent replays:
   * prepare + activate back to back. The reuse-reviewer path delivers its
   * prompt inside prepare (no preparing state — nothing distills for a
   * re-review); a fresh reviewer comes back `preparing` and is activated
   * inline, which also completes a replayed run that a previous caller
   * prepared but never activated.
   */
  async startAdhocReview(opts: AdhocReviewOptions): Promise<WorkflowRun> {
    const run = await this.prepareAdhocReview(opts);
    if (opts.reviewerSessionId || run.status !== "preparing") return run;
    return this.activateAdhocReview(run.id, { intentBrief: opts.intentBrief, blind: opts.blind });
  }

  /**
   * Phase 1 of the two-phase adhoc review: validate, reserve participants,
   * create the run row and (for a fresh review) a PENDING reviewer identity —
   * no process, absent from every sidebar/alive projection (design §10.4) —
   * WITHOUT sending the reviewer prompt. Fast
   * (no model calls), so the route can respond immediately and let the
   * intent-brief distillation happen after the user has moved on. The run
   * stays `preparing` until activateAdhocReview delivers the first message,
   * bounded by PREPARE_TIMEOUT_MS.
   */
  async prepareAdhocReview(opts: AdhocReviewOptions): Promise<WorkflowRun> {
    if (opts.reviewerSessionId === opts.sourceSessionId) {
      throw new WorkflowError("reviewer-unavailable", "reviewer session 不能与 source session 相同");
    }
    if (opts.reviewerSessionId && opts.newReviewerSessionId) {
      throw new WorkflowError("reviewer-unavailable", "不能同时复用和新建 reviewer session");
    }
    if (opts.blind && opts.reviewerSessionId) {
      throw new WorkflowError("reviewer-unavailable", "blind review 不能复用已有 reviewer session");
    }
    const runId = opts.runId ?? randomUUID();
    const existingRun = opts.runId
      ? await this.storage.workflowRuns.getById(runId)
      : undefined;
    if (existingRun) {
      const sameRequest = existingRun.project_id === opts.project.id
        && existingRun.branch === opts.branch
        && existingRun.source_session_id === opts.sourceSessionId
        && existingRun.review_focus === (opts.reviewFocus ?? null)
        && existingRun.review_span === (opts.reviewSpan ?? "this_turn");
      if (!sameRequest) {
        throw new WorkflowError("reviewer-unavailable", "workflow run identity is already in use");
      }
      if (existingRun.reviewer_session_id) {
        if (opts.newReviewerSessionId
          && existingRun.reviewer_session_id !== opts.newReviewerSessionId) {
          throw new WorkflowError("reviewer-unavailable", "reviewer session identity is already in use");
        }
        // A `preparing` result flows back to startAdhocReview, whose inline
        // activation completes a run that an earlier caller prepared but
        // never activated (hub died mid-distill, replay arrives here).
        return existingRun;
      }
      if (existingRun.status !== "waiting_reviewer" && existingRun.status !== "preparing") {
        throw new WorkflowError("bad-state", "workflow run 已终止，不能作为未知创建结果重放");
      }
    }
    const participantIds = [opts.sourceSessionId, opts.reviewerSessionId, opts.newReviewerSessionId]
      .filter((id): id is string => Boolean(id));
    for (const sessionId of participantIds) {
      const participant = this.participants.get(sessionId);
      if (participant && participant.runId !== runId) {
        throw new WorkflowError("session-busy", "该 session 已在一个进行中的 review 里");
      }
    }
    // This check-and-reserve block is deliberately synchronous. JavaScript
    // cannot interleave a competing start until the first await below, by
    // which point every known participant is already claimed by this run id.
    this.participants.set(opts.sourceSessionId, { runId, role: "source" });
    if (opts.reviewerSessionId) {
      this.participants.set(opts.reviewerSessionId, { runId, role: "reviewer" });
    }
    if (opts.newReviewerSessionId) {
      this.participants.set(opts.newReviewerSessionId, { runId, role: "reviewer" });
    }

    try {
      for (const sessionId of participantIds) {
        const active = await this.storage.workflowRuns.getActiveBySession(sessionId);
        if (active && active.id !== runId) {
          throw new WorkflowError("session-busy", "该 session 已在一个进行中的 review 里");
        }
      }

      const sourceSession = await this.storage.agentSessions.getById(opts.sourceSessionId);
      const sourceProjection = sourceSession
        ? await this.storage.agentSessions.getActivityById(opts.sourceSessionId, "workflow-reviewer")
        : undefined;
      if (!sourceSession || !sourceProjection
        || sourceProjection.projectId !== opts.project.id
        || sourceProjection.branch !== opts.branch) {
        throw new WorkflowError("reviewer-unavailable", "source session 不属于当前 workspace");
      }
      if (sourceProjection.binding === "checkout"
        && (sourceProjection.checkoutDeletedAt !== null || sourceProjection.checkoutStatus !== "ready")) {
        throw new WorkflowError("reviewer-unavailable", "source session 的 workspace checkout 不可用");
      }
      if (sourceSession?.status === "running") {
        throw new WorkflowError("source-running", "source session 正在运行，请等待当前 turn 完成后再发起 review");
      }

      const entries = await this.agentOps.getRawMessages(opts.sourceSessionId);
      const turnEndIndex = opts.sourceTurnEndIndex ?? extractLatestTurnEndIndex(entries);
      if (turnEndIndex === null) {
        throw new WorkflowError("no-completed-turn", "source session 还没有已完成的 turn 可供 review");
      }

      const worktreePath = sourceProjection.worktreePath
        ?? resolveWorktreePath(opts.project.path, opts.branch);
      const target = captureReviewTarget(worktreePath);

      const reviewerSession = opts.reviewerSessionId
        ? await this.assertReviewerReusable(opts.reviewerSessionId, opts.project.id, opts.branch)
        : null;

      if (existingRun && existingRun.source_turn_end_index !== turnEndIndex) {
        throw new WorkflowError("reviewer-unavailable", "workflow run cutoff does not match the replay request");
      }
      const run = existingRun ?? await this.storage.workflowRuns.create({
          id: runId,
          project_id: opts.project.id,
          branch: opts.branch,
          source_session_id: opts.sourceSessionId,
          source_turn_end_index: turnEndIndex,
          review_focus: opts.reviewFocus ?? null,
          review_target: JSON.stringify(target),
          reviewer_session_id: opts.reviewerSessionId ?? null,
          review_span: opts.reviewSpan ?? "this_turn",
          // Reuse skips the preparing state entirely: its prompt is delivered
          // below, before this method returns.
          status: opts.reviewerSessionId ? "waiting_reviewer" : "preparing",
          ...(opts.loop ? { loop_id: runId, round: 1, max_rounds: opts.loop.maxRounds } : {}),
        });
      this.trackParticipants(run);

      // Legacy durable replay: a run created by a pre-two-phase caller was
      // born `waiting_reviewer` and died before binding its reviewer. Move it
      // into `preparing` so activation owns delivering the prompt — otherwise
      // the inline activation in startAdhocReview would see a non-preparing
      // run and skip the send, leaving a bound reviewer that never hears
      // anything.
      if (existingRun && !existingRun.reviewer_session_id && !opts.reviewerSessionId
          && run.status === "waiting_reviewer") {
        const flipped = await this.storage.workflowRuns.transition(run.id, "waiting_reviewer", "preparing");
        if (!flipped) throw new WorkflowError("bad-state", "run 在重放期间已被取消或失败");
        run.status = "preparing";
      }

      if (opts.reviewerSessionId && reviewerSession) {
        // A one-shot start has nothing to go back to: a re-review that could
        // not be sent fails the run. (The loop gate makes the other choice —
        // see approveRereview.)
        const outcome = await this.dispatchRereview({
          run, reviewerSession, project: opts.project, entries, turnEndIndex, target,
        });
        if (outcome.kind === "mode-switch-failed") {
          await this.failRun(run, "无法将 reviewer 恢复为只读 plan 模式");
          throw new WorkflowError("reviewer-unavailable", "无法将 reviewer 恢复为只读 plan 模式");
        }
        if (outcome.kind === "no_side_effect") {
          const message = outcome.busy
            ? "上次 reviewer 正在运行，无法投递复审任务"
            : "向上次 reviewer 投递复审任务失败";
          await this.failRun(run, message);
          throw new WorkflowError(outcome.busy ? "session-busy" : "send-failed", message);
        }
        const started = outcome.kind === "unknown"
          ? await this.storage.workflowRuns.update(run.id, { error: REREVIEW_DELIVERY_UNKNOWN }) ?? run
          : run;
        this.emitRunUpdated(started);
        return started;
      }

      let scope: { changedFiles: string[]; startHead: string } | null = null;
      let endSnap: SnapshotState | null = null;
      try {
        endSnap = captureSnapshot(worktreePath);
        const startSnap = await resolveStartSnapshot(
          this.storage, opts.sourceSessionId, opts.reviewSpan ?? "this_turn", turnEndIndex,
        );
        if (endSnap && startSnap) scope = computeScope(startSnap, endSnap, worktreePath);
      } catch (err) {
        console.warn("[WorkflowEngine] scope computation failed:", (err as Error).message);
      }

      try {
        // Reviewer runs in plan (read-only) mode: it shares the worktree with
        // the implementer session it's reviewing, and an unrestricted
        // reviewer could mutate the very code it's supposed to be judging.
        // Claude uses native plan permissions; Codex maps plan to a
        // read-only sandbox. fx uses prompt-only plan instructions and
        // retains full-access: it has no enforced read-only guarantee.
        // The reviewer's own session-start snapshot describes the same
        // worktree we just snapshotted for the scope, milliseconds earlier —
        // hand it over rather than walking the worktree a second time.
        //
        // Lifecycle `prepare` (design §10.4): an identity only. Nothing
        // spawns, no resident slot is taken and the reviewer is in no sidebar
        // projection until activation delivers its prompt — a prepare that
        // times out or is cancelled leaves a tombstone, not a process. The
        // run id is the prepare key, so a durable replay gets the same row.
        const prepared = await this.agentOps.prepareReviewer({
          operationId: run.id,
          ...(opts.newReviewerSessionId ? { sessionId: opts.newReviewerSessionId } : {}),
          projectId: opts.project.id,
          branch: opts.branch,
          permissionMode: "plan",
          agentType: (opts.reviewerAgentType ?? DEFAULT_AGENT_TYPE) as AgentType,
          purpose: "workflow_review",
          owner: { kind: "workflow_run", id: run.id },
          startSnapshot: endSnap,
        });
        if (prepared.kind !== "prepared" && prepared.kind !== "replayed") {
          throw new Error(describePrepareFailure(prepared));
        }
        const reviewerId = prepared.view.sessionId;
        const taskContext = extractTaskContextBefore(entries, turnEndIndex);
        // Deterministic "Review - <source title>" (same pattern as Branch
        // sessions) — no AI generation. Set BEFORE the prompt is delivered so
        // the first-user-message AI titler can never race it; best-effort
        // because a title failure must not abort the run.
        await this.agentOps
          .setFinalSessionTitle(
            reviewerId,
            `Review - ${sourceSession?.title || (taskContext ? snippetTitle(taskContext) : null) || "Conversation"}`,
          )
          .catch((err) => console.warn(`[WorkflowEngine] failed to set reviewer title for ${reviewerId}:`, err));
        // Prompt inputs are captured NOW — at review start — and carried to
        // activation in memory (see PendingActivation for why not rebuilt
        // later, and what happens to them across a restart).
        const pendingContext: PendingActivation = {
          scope,
          taskContext,
          originalIntent: extractFirstUserMessage(entries),
          authorSelfReport: extractAuthorSelfReport(entries, turnEndIndex),
        };
        this.pendingActivations.set(run.id, pendingContext);
        const updated = await this.storage.workflowRuns.update(run.id, {
          reviewer_session_id: reviewerId,
          // Durable copy of the prompt inputs (§10.4): a restart between
          // prepare and activate rebuilds the same prompt from here.
          prepared_context: JSON.stringify(pendingContext),
          // Legacy replay backfill: a durable run interrupted before reviewer
          // binding may carry no stored target. Activation builds the prompt
          // from the stored one, so persist the target just captured (same
          // worktree, cutoff verified above to match the stored run).
          ...(run.review_target ? {} : { review_target: JSON.stringify(target) }),
        });
        this.trackParticipants(updated!);
        this.armPrepareTimeout(run.id, PREPARE_TIMEOUT_MS);
        this.emitRunUpdated(updated!);
        return updated!;
      } catch (err) {
        await this.failRun(run, `创建 reviewer 失败：${err instanceof Error ? err.message : String(err)}`);
        throw new WorkflowError("spawn-failed", "创建 reviewer session 失败");
      }
    } catch (err) {
      if (!existingRun) this.releaseReservations(runId);
      throw err;
    }
  }

  /**
   * Phase 2 of the two-phase adhoc review: build the reviewer prompt and send
   * the first message. Called after the intent brief finished distilling —
   * inline for single-shot starts, in the background (or over the tunnel, for
   * remote reviews) after the route already responded. Idempotent: replaying
   * an already-activated run returns it unchanged, which the durable-intent
   * replay path relies on.
   */
  async activateAdhocReview(
    runId: string,
    opts: { intentBrief?: string; blind?: boolean } = {},
  ): Promise<WorkflowRun> {
    // Same-process dedup is sufficient: every activation of a run lands on the
    // engine that owns it — the local engine, or this worker via its activate
    // route (the hub only retries requests that never arrived).
    const existing = this.activationFlights.get(runId);
    if (existing) return existing;
    const flight = this.runActivation(runId, opts);
    this.activationFlights.set(runId, flight);
    const clear = () => {
      if (this.activationFlights.get(runId) === flight) this.activationFlights.delete(runId);
    };
    flight.then(clear, clear);
    return flight;
  }

  private async runActivation(
    runId: string,
    opts: { intentBrief?: string; blind?: boolean },
  ): Promise<WorkflowRun> {
    const run = await this.storage.workflowRuns.getById(runId);
    if (!run) throw new WorkflowError("bad-state", "run 不存在，无法激活");
    if (run.status !== "preparing") {
      if (TERMINAL_STATUSES.has(run.status)) {
        throw new WorkflowError("bad-state", "run 已结束，无法激活");
      }
      return run;
    }
    if (!run.reviewer_session_id) {
      // A crash between run creation and reviewer creation left nothing to
      // prompt. The durable replay recreates the reviewer via
      // startAdhocReview; direct activation cannot.
      throw new WorkflowError("bad-state", "run 还没有 reviewer session，无法激活");
    }
    if (!run.review_target) {
      throw new WorkflowError("bad-state", "run 缺少 review target，无法激活");
    }
    // The send happens while the run is still `preparing` — the recoverable
    // state. Claiming waiting_reviewer BEFORE the send would open a window
    // where a crash or hung send leaves a prompt-less run that presents as
    // reviewing forever and that replayed activation skips (not `preparing`
    // anymore). Staying `preparing` keeps every recovery path live: the
    // preparation timeout (re-armed on boot) fails a run whose send died, and
    // a replay re-enters here and re-sends. The price is at-least-once
    // delivery — a crash after the send but before the CAS below re-prompts
    // the reviewer on replay — which beats a silently stuck run. Concurrent
    // duplicates are excluded by the in-flight map in activateAdhocReview; a
    // concurrent cancel by the CAS after the send. The pending inputs and the
    // timer are cleared only on a known outcome (CAS success below, or
    // failRun's untrackRun).
    const pending = this.pendingActivations.get(runId) ?? parsePreparedContext(run.prepared_context);
    let outcome: ActivationResult;
    let step: WorkflowRunStep;
    try {
      // Last-resort fallback for legacy rows prepared before the context was
      // persisted: recompute from the stored cutoff. Scope is unrecoverable
      // there and degrades to "scope unknown" rather than blocking.
      const entries = pending ? null : await this.agentOps.getRawMessages(run.source_session_id);
      const prompt = buildReviewerPrompt({
        taskContext: pending
          ? pending.taskContext
          : extractTaskContextBefore(entries!, run.source_turn_end_index),
        originalIntent: pending ? pending.originalIntent : extractFirstUserMessage(entries!),
        authorSelfReport: pending
          ? pending.authorSelfReport
          : extractAuthorSelfReport(entries!, run.source_turn_end_index),
        intentBrief: opts.intentBrief ?? null,
        blind: opts.blind,
        reviewFocus: run.review_focus,
        target: JSON.parse(run.review_target) as ReviewTarget,
        scope: pending?.scope ?? null,
      });
      // Lifecycle `activate` (§10.4): hydrate + spawn + first instruction
      // under a run-scoped key, so a replayed activation returns the same
      // outcome instead of prompting the reviewer twice.
      // The step rides the lifecycle's own activation key — no second claim
      // set next to it (lifecycle design §6.2). A replayed activation re-uses
      // the open step; the payload hash is informational here, because the
      // lifecycle service owns content-conflict detection for its key.
      step = (await this.storage.workflowRunSteps.open({
        id: randomUUID(), run_id: run.id, role: "reviewer", kind: "reviewer_prompt",
        session_id: run.reviewer_session_id,
        idempotency_key: reviewerActivationKey(run.id),
        payload_hash: instructionContentHash(prompt),
      })).step;
      outcome = await this.agentOps.activateReviewer({
        sessionId: run.reviewer_session_id,
        activationKey: reviewerActivationKey(run.id),
        instruction: prompt,
        ...REVIEWER_TURN,
      });
    } catch (err) {
      // failRun abandons the step.
      await this.failRun(run, `激活 reviewer 失败：${err instanceof Error ? err.message : String(err)}`);
      throw new WorkflowError("spawn-failed", "激活 reviewer session 失败");
    }
    // The lifecycle service recorded the entry index on the session row
    // before stdin; copy it onto the step. Until this lands — and if it never
    // does — effectiveEntryIndex reads the session row instead.
    if ((outcome.kind === "activated" || outcome.kind === "replayed" || outcome.kind === "uncertain")
        && outcome.view.userEntryIndex !== null) {
      await this.storage.workflowRunSteps.setUserEntryIndex(step.id, outcome.view.userEntryIndex);
    }
    switch (outcome.kind) {
      case "activated":
      case "replayed":
        break;
      case "in_progress":
        // Another activation of this run holds the lease (a hub retry that
        // raced this one). Its outcome will move the run; nothing to do here.
        return run;
      case "uncertain": {
        // The prompt is durable but stdin acceptance is unprovable (§5.2).
        // Never re-send: move on with an honest note so a reviewer that did
        // start can still complete the run, and the user can end it if not.
        // The step stays dispatched: if the reviewer did start, its completion
        // is still attributed (via the session row's evidence index).
        const claimed = await this.storage.workflowRuns.transition(runId, "preparing", "waiting_reviewer", {
          error: "reviewer 首次指令投递结果未知：服务在投递期间中断。若 reviewer 没有开始工作，请结束本次 review 后重新发起。",
        });
        if (!claimed) throw new WorkflowError("bad-state", "run 在准备期间已被取消或失败");
        this.clearPendingActivation(runId);
        const updated = (await this.storage.workflowRuns.getById(runId))!;
        this.emitRunUpdated(updated);
        return updated;
      }
      default: {
        const message = describeActivationFailure(outcome);
        await this.failRun(run, message);
        throw new WorkflowError("spawn-failed", message);
      }
    }
    const claimed = await this.storage.workflowRuns.transition(runId, "preparing", "waiting_reviewer");
    if (!claimed) {
      // Cancel or preparation timeout won during the send. The prompt reached
      // a run that is no longer live — harmless: handleTaskCompleted gates on
      // waiting_reviewer, so the reviewer's completion is ignored.
      throw new WorkflowError("bad-state", "run 在准备期间已被取消或失败");
    }
    this.clearPendingActivation(runId);
    const updated = (await this.storage.workflowRuns.getById(runId))!;
    this.emitRunUpdated(updated);
    return updated;
  }

  /**
   * Attribute a turn completion. One rule (design §2.5): the index of the user
   * entry that OPENED the completed turn equals the entry index recorded on a
   * `dispatched` step of this session. Nothing is inferred from "this session
   * is a reviewer and its run is waiting" — a session is re-used across rounds
   * and the user talks to it in between.
   *
   * The engine is the only claimant. Runs created before steps existed have no
   * step rows at all and keep the old whole-session rule for one release.
   */
  private async handleTaskCompleted(event: Extract<GlobalEvent, { type: "session:taskCompleted" }>): Promise<void> {
    const open = await this.storage.workflowRunSteps.getOpenBySession(event.sessionId);
    if (open.length === 0) {
      await this.handleLegacyReviewerCompletion(event);
      return;
    }

    const entries = await this.agentOps.getRawMessages(event.sessionId);
    const boundary = event.turnEndEntryIndex ?? extractLatestTurnEndIndex(entries) ?? entries.length;
    const openingIndex = findTurnOpeningUserEntryIndex(entries, boundary);
    let step: WorkflowRunStep | undefined;
    if (openingIndex !== null) {
      for (const candidate of open) {
        if ((await this.effectiveEntryIndex(candidate)) === openingIndex) { step = candidate; break; }
      }
    }
    if (!step) {
      // Better unclaimed than misattributed — but say so where the user looks.
      for (const candidate of open) {
        if (candidate.role !== "reviewer") continue;
        const waiting = await this.storage.workflowRuns.getById(candidate.run_id);
        if (waiting?.status !== "waiting_reviewer") continue;
        const noted = await this.storage.workflowRuns.update(waiting.id, {
          error: "收到 reviewer 的完成事件，但无法确认它对应本次派发。请打开其窗口查看，或结束本次 review。",
        });
        if (noted) this.emitRunUpdated(noted);
      }
      return;
    }

    await this.claimStep(step, entries, boundary);
  }

  /**
   * Attribute the turn ending at `boundary` to `step`. Shared by the live
   * completion event and restart reconciliation, so a late claim goes through
   * exactly the transaction a live one does.
   */
  private async claimStep(
    step: WorkflowRunStep, entries: AgentMessage[], boundary: number, opts: { live: boolean } = { live: true },
  ): Promise<void> {
    const output = extractLastAssistantInTurn(entries, boundary);
    if (step.kind === "task_prompt") {
      await this.repeat.onTaskTurnCompleted(step, entries, boundary, output);
      return;
    }
    if (step.kind === "feedback") {
      // The source finished the turn our feedback opened; Phase 2 hangs the
      // next hop here. Deliberately NOT a commander suppression: a source
      // completion is a user-facing event today.
      //
      // Normally the run completed when the feedback was sent, and only the
      // step records this. But a completed turn opened by our entry PROVES the
      // delivery, so a run still short of `completed` is finished here, in the
      // same transaction as the claim:
      //  - `sending_feedback`: the send landed but the completing CAS never
      //    did (crash or storage error in between). Claiming the step alone
      //    would strand the run — it can be neither approved nor cancelled.
      //  - `waiting_feedback`: the outcome was reported unknown and the run
      //    went back to the gate; leaving it there invites a second send of
      //    feedback that was already delivered and acted on.
      const run = await this.storage.workflowRuns.getById(step.run_id);
      // Review loop: this is where the next hop attaches. The gate run for the
      // next round is inserted by the SAME transaction that claims the step.
      const nextRun = run ? this.nextRoundGate(run, boundary) : undefined;
      // A claim found by restart reconciliation stays at the gate: the user
      // was not around when the source finished, and may have moved on.
      const auto = opts.live && run?.verdict === "needs-changes" && !run.loop_manual;
      const outbox = run ? this.unattendedFixOutbox(run, step, entries, boundary, auto) : undefined;
      if (run && (run.status === "sending_feedback" || run.status === "waiting_feedback")) {
        const completed = await this.storage.workflowRuns.claimStepAndTransition({
          stepId: step.id, turnEndIndex: boundary, outputSnapshot: output,
          run: { id: run.id, from: run.status, to: "completed", patch: { error: null } },
          nextRun, outbox,
        });
        if (completed) {
          const done = await this.storage.workflowRuns.getById(run.id);
          if (done) { this.untrackRun(done); this.emitRunUpdated(done); }
          if (outbox) this.onMilestoneCreated?.();
          await this.settleNextRoundGate(run.id, nextRun?.id, auto);
          return;
        }
        // Lost the run CAS — approveFeedback's own transition just completed
        // it. The whole transaction rolled back, so claim the step on its own.
      }
      const claimed = await this.storage.workflowRuns.claimStepAndTransition({
        stepId: step.id, turnEndIndex: boundary, outputSnapshot: output, nextRun, outbox,
      });
      if (claimed) {
        if (outbox) this.onMilestoneCreated?.();
        // The run itself did not change, but its "addressing feedback" card
        // ends here — tell the panels instead of leaving it to their poll.
        const settled = await this.storage.workflowRuns.getById(step.run_id);
        if (settled) this.emitRunUpdated(settled);
        await this.settleNextRoundGate(step.run_id, nextRun?.id, auto);
      }
      return;
    }

    const run = await this.storage.workflowRuns.getById(step.run_id);
    if (!run || run.status !== "waiting_reviewer") return;
    const feedback = output ?? "(reviewer 没有输出可用的反馈文本)";
    const driftNote = await this.computeDriftNote(run);
    const verdict = parseVerdict(output);
    // An unattended hop rings nothing; if it stops at this gate after all,
    // autoRelay writes the same milestone then.
    const relay = this.shouldAutoRelay(run, verdict, driftNote, opts.live);

    // Step claim, run transition and the attention milestone are one
    // transaction: a claimed step whose run never advanced would be lost for
    // good, since restart only reconciles `dispatched` steps. One transition
    // ⇒ one review_ready, guaranteed by the CASes plus the deterministic id.
    const ok = await this.storage.workflowRuns.claimStepAndTransition({
      stepId: step.id, turnEndIndex: boundary, outputSnapshot: feedback,
      run: {
        id: run.id, from: "waiting_reviewer", to: "waiting_feedback",
        // `error: null` also clears a "delivery outcome unknown" note: the
        // completion just answered it.
        // Parsed by exact match; null = unrecognised = the human decides.
        patch: { feedback_snapshot: feedback, error: driftNote, verdict },
        outbox: relay ? undefined : this.reviewReadyOutbox(run, step.session_id, boundary),
      },
    });
    if (!ok) return;
    if (!relay) this.onMilestoneCreated?.();
    const updated = await this.storage.workflowRuns.getById(run.id);
    if (updated) this.emitRunUpdated(updated);
    if (relay) await this.autoRelay(run.id);
  }

  /**
   * The result milestone an automatically relayed fix skipped (its turn was
   * `failures-only`), for when its loop does not go on to re-review by itself:
   * the user stepped in mid-fix, a newer review holds the source, or restart
   * reconciliation found it. Rides the claim's transaction — conditional on
   * the next gate's insert when `auto` — so neither a lost race nor a crash
   * after the claim can drop it. Same deterministic id as the generic one.
   */
  private unattendedFixOutbox(
    run: WorkflowRun, step: WorkflowRunStep, entries: AgentMessage[], boundary: number, auto: boolean,
  ) {
    const openingIndex = findTurnOpeningUserEntryIndex(entries, boundary);
    const opener = openingIndex === null ? undefined : entries[openingIndex];
    if (opener?.type !== "user" || opener.notificationDisposition !== "failures-only") return undefined;
    return {
      event: {
        id: sessionResultReadyId(step.session_id, boundary),
        kind: "session_result_ready" as const,
        project_id: run.project_id,
        branch: run.branch,
        session_id: step.session_id,
        workflow_run_id: null,
        created_at: Date.now(),
      },
      unlessNextRunInserted: auto,
    };
  }

  private async computeDriftNote(run: WorkflowRun): Promise<string | null> {
    try {
      const target = run.review_target ? (JSON.parse(run.review_target) as ReviewTarget) : null;
      const project = await this.storage.projects.getById(run.project_id);
      const sourceProjection = await this.storage.agentSessions.getActivityById(run.source_session_id, "workflow-reviewer");
      const worktreePath = sourceProjection?.worktreePath
        ?? (project ? resolveWorktreePath(project.path ?? "", run.branch) : null);
      if (target && worktreePath && hasDrifted(worktreePath, target)) {
        return "注意：workspace 在 review 期间发生了变化，部分反馈可能针对的不是被审工作。";
      }
    } catch { /* drift check is best-effort */ }
    return null;
  }

  private reviewReadyOutbox(run: WorkflowRun, reviewerSessionId: string, boundary: number) {
    return {
      id: reviewReadyId(run.id, boundary),
      kind: "review_ready" as const,
      project_id: run.project_id,
      branch: run.branch,
      // Target the reviewer: that's where the feedback and the
      // approve/discard controls are.
      session_id: reviewerSessionId,
      workflow_run_id: run.id,
      created_at: Date.now(),
    };
  }

  /**
   * Pre-step runs only (created before `workflow_run_steps` existed): the old
   * whole-session rule. A run that HAS step rows never comes through here — a
   * completion it cannot attribute is not accepted. Remove after one release.
   */
  private async handleLegacyReviewerCompletion(event: Extract<GlobalEvent, { type: "session:taskCompleted" }>): Promise<void> {
    const p = this.participants.get(event.sessionId);
    if (!p || p.role !== "reviewer") return;
    const run = await this.storage.workflowRuns.getById(p.runId);
    if (!run || run.status !== "waiting_reviewer") return;
    if (await this.storage.workflowRunSteps.hasAny(run.id)) return;

    const entries = await this.agentOps.getRawMessages(event.sessionId);
    const boundary = event.turnEndEntryIndex ?? extractLatestTurnEndIndex(entries) ?? entries.length;
    const feedback = extractLastAssistantInTurn(entries, boundary) ?? "(reviewer 没有输出可用的反馈文本)";
    const driftNote = await this.computeDriftNote(run);

    // The attention milestone rides the state transition, NOT this event: the
    // reviewer's raw completion is not itself "review feedback is ready", and
    // deriving the notification from the event would ding even when the CAS
    // loses (run already advanced or cancelled).
    const ok = await this.storage.workflowRuns.transitionWithOutbox(
      run.id, "waiting_reviewer", "waiting_feedback",
      {
        feedback_snapshot: feedback,
        ...(driftNote ? { error: driftNote } : {}),
      },
      this.reviewReadyOutbox(run, event.sessionId, boundary),
    );
    if (!ok) return;
    this.onMilestoneCreated?.();
    const updated = await this.storage.workflowRuns.getById(run.id);
    if (updated) this.emitRunUpdated(updated);
  }

  async approveFeedback(runId: string, editedPayload?: string, opts: { auto?: boolean } = {}): Promise<WorkflowRun> {
    const run = await this.storage.workflowRuns.getById(runId);
    if (!run || run.status !== "waiting_feedback") {
      throw new WorkflowError("bad-state", "run 不在等待反馈确认的状态");
    }
    const feedback = editedPayload ?? run.feedback_snapshot ?? "";
    const payload = buildFeedbackMessage(feedback);
    // Before the CAS, so a refusal leaves the run (and its snapshot) untouched.
    await this.assertRetryIsSameInstruction(runId, "feedback", payload);
    // Dispatch only to an idle source: feedback that lands mid-turn is steered
    // into (or queued behind) a turn that is not about it. Fast-fail here; the
    // authoritative re-check happens under the session mutex in dispatchStep.
    const sourceSession = await this.storage.agentSessions.getById(run.source_session_id);
    if (sourceSession?.status === "running") {
      throw new WorkflowError("session-busy", "source session 正在运行，请等待其完成后再发送反馈");
    }
    const claimed = await this.storage.workflowRuns.transition(runId, "waiting_feedback", "sending_feedback", {
      ...(editedPayload !== undefined ? { feedback_snapshot: editedPayload } : {}),
      error: null, // clear stale warnings (error column is nullable)
    });
    if (!claimed) throw new WorkflowError("bad-state", "run 状态已变化（可能已被处理）");

    const project = await this.storage.projects.getById(run.project_id);
    const outcome = await this.dispatchStep({
      run, kind: "feedback", role: "source", sessionId: run.source_session_id,
      payload, projectPath: project?.path ?? undefined, turn: opts.auto ? AUTO_FEEDBACK_TURN : FEEDBACK_TURN,
      stillAutomatic: opts.auto ? () => this.isStillAutomatic(runId) : undefined,
    });

    if (outcome.kind !== "accepted") {
      // `completed` must rest on a confirmed send, so an unknown outcome also
      // returns to the gate — but keeps its step, so "approve" again re-uses
      // the same key (replay if it did land) instead of sending a second copy.
      const error = outcome.kind === "unknown"
        ? `${DELIVERY_UNKNOWN_PREFIX}：反馈可能已送达 source session。请检查其窗口；再次确认会按原文重试（已送达则不会重复发送）。`
        : outcome.reason === HANDED_OVER
          ? null
          : outcome.busy
          ? "source session 正在运行，请等待其完成后再发送反馈。"
          : "发送失败：目标 session 可能未运行。请在其窗口中唤醒后重试，或结束本次 review。";
      await this.storage.workflowRuns.transition(runId, "sending_feedback", "waiting_feedback", { error });
      const rolled = await this.storage.workflowRuns.getById(runId);
      if (rolled) this.emitRunUpdated(rolled);
      if (outcome.kind === "no_side_effect" && outcome.busy) {
        throw new WorkflowError("session-busy", "source session 正在运行，请等待其完成后再发送反馈");
      }
      throw new WorkflowError("send-failed", outcome.kind === "unknown" ? "反馈投递结果未知" : "发送反馈失败");
    }
    const completedOk = await this.storage.workflowRuns.transition(runId, "sending_feedback", "completed");
    if (!completedOk) {
      // Defensive only: with cancelRun's CAS, nothing else should be able to
      // touch a run while it's in sending_feedback, so this should never fire.
      console.warn(
        `[WorkflowEngine] run ${runId}: expected transition sending_feedback → completed did not apply (status changed unexpectedly)`,
      );
    }
    const done = (await this.storage.workflowRuns.getById(runId))!;
    this.untrackRun(done);
    this.emitRunUpdated(done);
    return done;
  }

  /**
   * Discussion → verdict: CAS the run back onto the reviewer track and inject
   * the final-verdict prompt. From waiting_reviewer the existing
   * handleTaskCompleted path reopens the gate with the new turn's output.
   * Send failure rolls the claim back so the finalize button stays actionable —
   * mirror of approveFeedback's no-auto-retry contract.
   */
  async requestFinalVerdict(runId: string): Promise<WorkflowRun> {
    const run = await this.storage.workflowRuns.getById(runId);
    if (!run || !run.reviewer_session_id || run.status !== "discussing") {
      throw new WorkflowError("bad-state", "run 不在讨论状态");
    }
    // Closes the realistic race: finalize clicked while the reviewer still has
    // an in-flight discussion turn. Without this, the CAS below would open the
    // gate immediately, and that stale turn's session:taskCompleted would
    // satisfy handleTaskCompleted's waiting_reviewer check with old content —
    // the real verdict turn's completion would then no-op silently against an
    // already-advanced run. Lenient on a missing row (e.g. the adhoc-start
    // mock path in tests never inserts one): only a positively "running"
    // session blocks. The residual micro-window — a completion event already
    // in flight the instant this check runs — is accepted; it self-heals via
    // re-discussing + re-finalizing.
    const reviewerSession = await this.storage.agentSessions.getById(run.reviewer_session_id);
    if (reviewerSession && reviewerSession.status === "running") {
      throw new WorkflowError("session-busy", "reviewer 正在回复中，请等待其完成后再生成终稿");
    }
    const claimed = await this.storage.workflowRuns.transition(runId, "discussing", "waiting_reviewer", { error: null });
    if (!claimed) throw new WorkflowError("bad-state", "run 状态已变化（可能已被处理）");

    const project = await this.storage.projects.getById(run.project_id);
    const outcome = await this.dispatchStep({
      run, kind: "final_verdict", role: "reviewer", sessionId: run.reviewer_session_id,
      payload: FINAL_VERDICT_PROMPT, projectPath: project?.path ?? undefined, turn: REVIEWER_TURN,
    });
    if (outcome.kind === "unknown") {
      // Do NOT roll back: if the prompt did land, the verdict turn's completion
      // must still find the run waiting for it. No dedicated retry entry —
      // this needs a still-live claim from a crashed process; the way out is
      // to message the reviewer (→ discussing, open step abandoned) and
      // finalize again with a fresh step.
      const noted = await this.storage.workflowRuns.update(runId, {
        error: `${DELIVERY_UNKNOWN_PREFIX}：终稿请求可能已送达 reviewer。若其完成，结果会自动归属；否则可在 reviewer 窗口继续对话后重新生成终稿，或结束本次 review。`,
      });
      if (noted) this.emitRunUpdated(noted);
      throw new WorkflowError("send-failed", "终稿请求投递结果未知");
    }
    if (outcome.kind === "no_side_effect") {
      const rolledBack = await this.storage.workflowRuns.transition(runId, "waiting_reviewer", "discussing", {
        error: outcome.busy
          ? "reviewer 正在回复中，请等待其完成后再生成终稿。"
          : "发送失败：reviewer session 可能未运行。请在其窗口中唤醒后重试，或结束本次 review。",
      });
      if (!rolledBack) {
        console.warn(
          `requestFinalVerdict: rollback CAS lost for run ${runId} — run moved concurrently (e.g. cancelled) while the send was in flight; rollback skipped`,
        );
      }
      const rolled = await this.storage.workflowRuns.getById(runId);
      if (rolled) this.emitRunUpdated(rolled);
      if (outcome.busy) throw new WorkflowError("session-busy", "reviewer 正在回复中，请等待其完成后再生成终稿");
      throw new WorkflowError("send-failed", "向 reviewer 发送终稿请求失败");
    }
    const updated = (await this.storage.workflowRuns.getById(runId))!;
    this.emitRunUpdated(updated);
    return updated;
  }

  async cancelRun(runId: string, reason?: string): Promise<WorkflowRun | undefined> {
    const run = await this.storage.workflowRuns.getById(runId);
    if (!run) return undefined;
    // A loop is addressed as a whole: the id in hand may be an iteration that
    // was settled a moment ago, while its successor is the one to stop.
    if (run.kind === "repeat") return this.repeat.cancel(run, reason);
    if (run.status === "completed" && run.loop_id) {
      // Ending a loop whose source is still applying this round's feedback.
      // Checked BEFORE looking for later rounds: the fix's claim settles the
      // step and inserts the next gate in one transaction, so a claimed step
      // guarantees the lookup below sees that gate; and a fix that ends right
      // after this read is caught by stopLoopAfterFix / settleNextRoundGate.
      const fixing = (await this.storage.workflowRunSteps.listByRun(run.id))
        .some((st) => st.kind === "feedback" && st.status === "dispatched");
      if (fixing) return this.stopLoopAfterFix(run);
      // A loop is addressed as a whole, like a repeat loop: a card that is a
      // round or more behind (its fix ended, later rounds ran on) ends the
      // newest round — live, or itself applying its feedback.
      const latest = await this.latestLoopRun(run);
      if (latest.id !== run.id) {
        await this.cancelRun(latest.id, reason ?? "Loop ended by the user.");
        return (await this.storage.workflowRuns.getById(run.id)) ?? run;
      }
    }
    if (TERMINAL_STATUSES.has(run.status)) return run;

    // CAS instead of an unconditional status write: `sending_feedback` is the
    // narrow window where approveFeedback is mid-`await` on
    // agentOps.sendUserMessage. A concurrent cancel must not stomp that —
    // only the three states below are safe for cancel to interrupt.
    const patch = reason ? { error: reason } : undefined;
    const cancelled =
      (await this.storage.workflowRuns.transition(runId, "preparing", "cancelled", patch)) ||
      (await this.storage.workflowRuns.transition(runId, "waiting_reviewer", "cancelled", patch)) ||
      (await this.storage.workflowRuns.transition(runId, "waiting_feedback", "cancelled", patch)) ||
      (await this.storage.workflowRuns.transition(runId, "discussing", "cancelled", patch)) ||
      // Declining the next round: the loop ends here.
      (await this.storage.workflowRuns.transition(runId, "waiting_rereview", "cancelled", patch));

    if (!cancelled) {
      const current = await this.storage.workflowRuns.getById(runId);
      if (current?.status === "sending_feedback") {
        throw new WorkflowError("bad-state", "反馈正在发送，无法取消");
      }
      // Status moved to a terminal state between the read above and the CAS
      // attempts (e.g. it just completed/failed) — nothing to cancel.
      return current;
    }

    await this.storage.workflowRunSteps.abandonOpenByRun(runId, "run cancelled");
    const updated = await this.storage.workflowRuns.getById(runId);
    if (updated) {
      this.untrackRun(updated);
      if (run.status === "preparing") await this.expirePendingReviewer(updated, "cancelled");
      this.emitRunUpdated(updated);
    }
    return updated;
  }

  /**
   * Handle a user message sent directly to a review participant.
   *
   * Reviewer 分流:向 reviewer 发消息会开启一轮讨论,把 run 移入
   * `discussing`(gate 收起),等待显式的 requestFinalVerdict 重新出稿。
   * 向 source session 发消息不改变 review run:review 针对启动时捕获的
   * 快照继续独立运行,只有显式取消操作才会结束它。
   *
   * Never-throws contract: this is called inline from the agent-session
   * `/message` route BEFORE the user's message is delivered
   * (agentOps.sendUserMessage). A throw here would abort delivery of that
   * message, so this method must never throw. Storage errors from the reviewer
   * transition are caught and swallowed so they cannot block message delivery.
   */
  async handleExternalUserMessage(sessionId: string): Promise<void> {
    const p = this.participants.get(sessionId);
    await this.handOverLoop(sessionId, p);
    if (!p) return;
    if (p.role === "reviewer") {
      // 讨论不是接管:用户给 reviewer 发消息 → run 进入 discussing,gate 收起,
      // 等待显式的 requestFinalVerdict 重新出稿。两个 from 状态各试一次(同
      // cancelRun 的写法);都失败说明 run 处于 sending_feedback 或已终态——
      // 静默不动。清掉 error:上一轮的 drift/发送警告对讨论态是陈旧信息,
      // 下一轮终稿会重新计算。整段包 try/catch:never-throws 契约覆盖 storage
      // 异常本身,不止 CAS 落败——异常冒出会阻断 /message 路由的消息投递。
      try {
        const fromGate = await this.storage.workflowRuns.transition(p.runId, "waiting_feedback", "discussing", { error: null });
        if (!fromGate && await this.storage.workflowRuns.transition(p.runId, "waiting_reviewer", "discussing", { error: null })) {
          // The user cut into a review that was still being produced. Whatever
          // that turn ends up saying is part of the discussion now, not a
          // verdict: its step must never be claimed, and a later finalize must
          // open a fresh step (a re-used key would replay instead of sending).
          await this.storage.workflowRunSteps.abandonOpenByRun(p.runId, "user started a discussion", "reviewer");
        }
        // Broadcast regardless of whether the CAS moved anything. The run is
        // already `discussing` on every message after the first one, and
        // gating the frame on the transition left that case with no frame at
        // all — a client that missed the one frame we did send had nothing to
        // recover from. Re-broadcasting the current row is idempotent on both
        // consumers (the panel just refreshes; useReviewerRun re-sets the same
        // value), so unconditional delivery costs nothing and closes the hole.
        const updated = await this.storage.workflowRuns.getById(p.runId);
        if (updated) this.emitRunUpdated(updated);
      } catch (err) {
        console.error(
          `[WorkflowEngine] handleExternalUserMessage: failed moving run ${p.runId} to discussing; swallowed to honor never-throws contract`,
          err,
        );
      }
      return;
    }
    // Source and reviewer are independent after the review snapshot is
    // captured. Continuing the source conversation must not implicitly cancel
    // the review or discard a verdict that is already in flight.
  }

  /**
   * Stepping into a review loop — to either side — hands the rest of it to the
   * user: every later gate waits for them. Besides the run holding the
   * session, that covers a source busy with feedback already sent: its round
   * has completed and holds nothing, but its open feedback step still names
   * the loop, and the next gate copies the flag from it. The reviewer is held
   * by nothing between rounds either: its last loop run finds the loop, and
   * both that run (the next gate copies from it) and the loop's active run, if
   * a gate already exists, are marked. Never throws (see
   * handleExternalUserMessage).
   */
  private async handOverLoop(sessionId: string, p: Participant | undefined): Promise<void> {
    try {
      const runIds = new Set<string>(p ? [p.runId] : []);
      for (const step of await this.storage.workflowRunSteps.getOpenBySession(sessionId)) {
        if (step.kind === "feedback") runIds.add(step.run_id);
      }
      const reviewed = await this.storage.workflowRuns.getLatestLoopRunByReviewer(sessionId);
      if (reviewed?.loop_id) {
        runIds.add(reviewed.id);
        const active = await this.storage.workflowRuns.getActiveInLoop(reviewed.loop_id);
        if (active) runIds.add(active.id);
      }
      for (const runId of runIds) {
        const run = await this.storage.workflowRuns.getById(runId);
        if (run?.kind !== "review" || !run.loop_id || run.loop_manual) continue;
        const updated = await this.storage.workflowRuns.update(run.id, { loop_manual: 1 });
        // The reviewer branch of the caller broadcasts its run itself.
        if (updated && !(p?.role === "reviewer" && p.runId === run.id)) this.emitRunUpdated(updated);
      }
    } catch (err) {
      console.error(`[WorkflowEngine] handleExternalUserMessage: failed handing loop over for ${sessionId}; swallowed`, err);
    }
  }

  private emitRunUpdated(run: WorkflowRun): void {
    this.eventBus?.emit({ type: "workflow:run-updated", projectId: run.project_id, branch: run.branch, run });
    // Mirror the update onto the participant sessions' WS streams: the only
    // worker→front push channel is the per-session stream, so a front server
    // subscribed to either participant sees run transitions live without a
    // dedicated cross-machine event channel. Duplicate delivery (both streams
    // subscribed) is harmless — the front-side panel refresh is idempotent.
    const streams = new Set<string | null>([run.source_session_id, run.reviewer_session_id]);
    // Repeat loop: also the loop's first session — the one stream a hub has
    // held since the loop started, since later sessions are created here.
    if (run.kind === "repeat") streams.add(parseRepeatParams(run)?.anchorSessionId ?? null);
    for (const sid of streams) {
      if (sid) this.agentOps.broadcastRawToSession?.(sid, { workflowRunUpdated: run });
    }
  }
}
