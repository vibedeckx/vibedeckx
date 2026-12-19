"use client";

import { useState, useEffect, useMemo, useRef, useCallback, forwardRef, useImperativeHandle, createContext, useContext, type ClipboardEvent, type RefObject } from "react";
import { useAgentSession } from "@/hooks/use-agent-session";
import { useSurfaceCommanderSession } from "@/hooks/use-surface-commander-session";
import {
  createAgentWorkspaceIdentity,
  sameAgentWorkspace,
  type AgentMessage,
  type ContentPart,
  type UploadedPaste,
  type AgentSession,
  type EnsuredAgentSession,
  type PreparedConversation,
  type AgentWorkspaceIdentity,
} from "@/hooks/use-agent-session";
import { AgentMessageItem } from "./agent-message";
import { Conversation, ConversationContent, ConversationScrollButton } from "@/components/ai-elements/conversation";
import {
  ConversationRevealController,
  RevealContext,
  RevealEntryScope,
  RevealFallbackPanel,
  type ActiveReveal,
} from "./conversation-reveal";
import { useRevealRequest } from "@/lib/session-reveal";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  PromptInput,
  PromptInputTextarea,
  PromptInputSubmit,
  PromptInputAttachments,
  PromptInputAttachment,
  PromptInputActionMenu,
  PromptInputActionMenuTrigger,
  PromptInputActionMenuContent,
  PromptInputActionAddAttachments,
  PromptInputActionMenuItem,
  PromptInputHeader,
  usePromptInputAttachments,
} from "@/components/ai-elements/prompt-input";
import type { AttachmentItem, PromptInputMessage } from "@/components/ai-elements/prompt-input";
import { Loader } from "@/components/ai-elements/loader";
import { fetchActiveWorkflowRuns } from "@/lib/workflow-runs-fetch";
import { Bot, Square, AlertCircle, Wifi, WifiOff, SquarePen, Languages, X, Loader2, ChevronDown, CalendarClock, ListPlus, Check } from "lucide-react";
import { appendScheduleIntent } from "@/lib/schedule-intent";
import { appendTaskIntent } from "@/lib/task-intent";
import { appendSelectedTasks, type SelectedTask } from "@/lib/selected-tasks";
import { appendProjectReferences, type ReferencedProject } from "@/lib/project-references";
import { ReferenceProjectMenuItem, ReferencedProjectChips } from "./reference-project-menu";
import { ExecutionModeToggle, type ExecutionModeTarget } from "@/components/ui/execution-mode-toggle";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from "@/components/ui/dropdown-menu";
import { TurnEndDivider } from "./turn-end-divider";
import { extractTurnAnswer } from "./turn-answer";
import { SendBackQuoteChips } from "./send-back-quote-chips";
import { prependSendBackQuotes, sendBackQuoteKey, unwrapQuoteIntoInput } from "@/lib/send-back-quote";
import { BackgroundTasksBar } from "./background-tasks-bar";
import { ModelPicker } from "./model-picker";
import { RemoteAccessMenuItem, RemoteAccessChips } from "./remote-access-menu";
import { SelectTaskMenuItem, SelectedTaskChips } from "./select-task-menu";
import { Hint } from "@/components/ui/hint";
import { useSessionRemoteGrants } from "@/hooks/use-session-remote-grants";
import { useAppConfig } from "@/hooks/use-app-config";
import { cn } from "@/lib/utils";
import { DEFAULT_AGENT_TYPE, getAgentMetadata } from "@/lib/agent-metadata";
import { PermissionModeToggle, type ModeInteraction } from "@/components/ui/permission-mode-toggle";
import { ReservedWidthLabel } from "@/components/ui/reserved-width-label";
import { AgentTypeIcon } from "./agent-type-icon";
import { useInputHistory } from "@/hooks/use-input-history";
import { useReviewerRun } from "@/hooks/use-reviewer-run";
import { useWorkspaceDraft } from "@/hooks/use-workspace-draft";
import { useSendBackQuotes } from "@/hooks/use-send-back-quotes";
import { remoteConnectionIcon } from "@/hooks/use-project-remotes";
import { useProjectRemotesContext } from "@/hooks/project-remotes-context";
import { useAgentTabFocus } from "@/hooks/agent-tab-focus-context";
import { useConversationSettings } from "@/hooks/use-conversation-settings";
import {
  agentDefaultsScope,
  noteAgentManuallyUsed,
  refreshAgentDefaults,
  resolveDefaultAgentType,
  settleDefaultAgentType,
  useAgentDefaults,
} from "@/hooks/use-agent-defaults";
import type { Project, AgentType, AgentProviderInfo, WorkflowRun, Task, ProjectReference } from "@/lib/api";
import { getAgentProviders, translateText, branchAgentSession, api } from "@/lib/api";
import { useMachineModels } from "@/hooks/use-machine-models";
import { toast } from "sonner";
import { UserInputMarkers } from "./user-input-markers";
import { EarlierTurnsPill } from "./earlier-turns-pill";
import { useMarkerKeyboardNav } from "@/hooks/use-marker-keyboard-nav";
import { SessionHistoryDropdown } from "./session-history-dropdown";
import { ConversationAnchorHold } from "./conversation-anchor-hold";
import { QuotePopover, appendQuote } from "./quote-popover";
import { ReviewDialog } from "./review-dialog";
import { ReviewFailedPlaceholder, ReviewPreparingPlaceholder } from "./review-placeholders";
import type { PreparingReviewEntry } from "@/hooks/preparing-reviews";
import { MAX_ATTACHMENT_BYTES, formatMegabytes } from "@/lib/attachment-limits";
import { useAttachmentUploads, type AttachmentUploads } from "@/hooks/use-attachment-uploads";
import { ttsPlayer } from "@/lib/tts/tts-player";
import { handleSpeakShortcut } from "@/lib/tts/speak-shortcut";

/**
 * Renders the attachment strip and, from inside `PromptInput` (the only place
 * the attachment list is observable), starts each file's read/upload the
 * moment it is picked — so pressing send rarely waits on anything.
 */
interface AttachmentListApi {
  detach: () => AttachmentItem[];
  restore: (items: AttachmentItem[]) => void;
}

function AttachmentHeader({ uploads, workspaceKey, apiRef }: {
  uploads: AttachmentUploads;
  workspaceKey: string;
  apiRef: RefObject<AttachmentListApi | null>;
}) {
  const attachments = usePromptInputAttachments();
  const files = attachments.files;
  const { track } = uploads;
  const { clear, detach, restore } = attachments;

  // The submit handler lives outside `PromptInput`, where the attachment list
  // is not reachable; hand it the two operations it needs.
  useEffect(() => {
    apiRef.current = { detach, restore };
    return () => { apiRef.current = null; };
  }, [apiRef, detach, restore]);

  // An uploaded attachment is a path on the machine that ran the workspace it
  // was picked in; carrying it to another workspace would hand the agent a
  // path it cannot read. Drop them on a switch, the same way the composer
  // drops its pastes and draft.
  const workspaceRef = useRef(workspaceKey);
  useEffect(() => {
    if (workspaceRef.current === workspaceKey) return;
    workspaceRef.current = workspaceKey;
    clear();
  }, [workspaceKey, clear]);

  useEffect(() => {
    track(files);
  }, [files, track]);
  if (files.length === 0) return null;
  return (
    // pt-3/pb-0 + p-0: the block-end addon variant pads its bottom and the
    // attachments div pads all sides — stacked with the textarea's pt-3 they
    // left ~31px under the thumbnails; separation now comes from the textarea
    // padding alone.
    // pl-12/pr-2 overrides the variant's px-3 so the chips line up with the
    // first character of the textarea (menu button 36px + textarea px-3),
    // matching the Translate badge row.
    <PromptInputHeader className="pt-3 pb-0 pl-12 pr-2">
      <PromptInputAttachments className="p-0">
        {(attachment) => (
          <PromptInputAttachment
            data={attachment}
            status={uploads.statusOf(attachment.id)}
            onRetry={() => uploads.retry(attachment)}
          />
        )}
      </PromptInputAttachments>
    </PromptInputHeader>
  );
}

interface AgentConversationContextValue {
  sendMessage: (content: string | ContentPart[], sessionId?: string) => Promise<unknown>;
  messages: AgentMessage[];
  acceptPlan: (planContent: string) => Promise<void>;
  permissionMode: "plan" | "edit";
  agentType: AgentType;
  providers?: AgentProviderInfo[];
  sessionId: string | null;
  /**
   * The session's authoritative bindings, for tool cards that create server
   * state from a conversation (schedule proposals). Deliberately sourced here
   * rather than from tool arguments — a model-supplied project/branch/target
   * could be stale or invented.
   */
  projectId: string | null;
  branch: string | null;
  /** Execution target: a remote_server_id. */
  target: string;
  /** Human-readable name of that target, for display only. */
  targetLabel: string;
  /** Navigate to the Schedules view (a specific schedule, or the list). */
  openSchedule?: (scheduleId: string | null) => void;
  /** Show a task created from a propose_task card. */
  openTask?: (task: Task) => void;
}

const AgentConversationContext = createContext<AgentConversationContextValue | null>(null);

export function useAgentConversation() {
  const ctx = useContext(AgentConversationContext);
  if (!ctx) throw new Error("useAgentConversation must be used within AgentConversationContext");
  return ctx;
}

/** For renderers that also appear outside a conversation (markdown links): null there. */
export function useOptionalAgentConversation() {
  return useContext(AgentConversationContext);
}

interface AgentConversationProps {
  projectId: string | null;
  branch: string | null;
  sessionId?: string | null;
  /**
   * True while a cross-project session jump is still resolving (branch nulled,
   * target session not yet selected). Suspends session auto-load so the window
   * shows a loading state instead of flashing the default branch's session.
   */
  navPending?: boolean;
  setSessionUrlParam?: (id: string | null) => void;
  project?: Project | null;
  onAgentModeChange?: (mode: string) => void;
  onTaskCompleted?: () => void;
  onSessionStarted?: (session: AgentSession) => void;
  /**
   * The session this window is actually DISPLAYING, whenever it changes.
   *
   * Distinct from `sessionId`, which is only the explicit `?session=` selection:
   * with no URL param this component still resolves and renders the branch's
   * most recent session. Consumers that need "what the user is looking at"
   * (notification auto-read) must use this, not the URL.
   */
  onActiveSessionChange?: (sessionId: string | null) => void;
  /**
   * When the session stream delivered the finished state now on screen, or
   * null while none is (running, a warm-cache preview, a failed revalidation, a
   * transcript frozen by a dropped connection). Lets notification auto-read
   * tell "was shown this result" from "looked at a page that predates it".
   */
  onActiveSessionResultAtChange?: (at: number | null) => void;
  /**
   * The newest `turn_end` timestamp in that finished state (server clock), or
   * null alongside a null result time. A turn's own milestone carries the same
   * value as its `created_at`, so auto-read can compare the two without
   * trusting the browser clock.
   */
  onActiveSessionTurnEndAtChange?: (at: number | null) => void;
  onSessionTitleUpdated?: (sessionId: string, title: string) => void;
  /** Called only when the user explicitly selects a Session History row. */
  onSessionSelected?: (sessionId: string) => void;
  onStatusChange?: () => void;
  onNewConversation?: () => void;
  /** Open the Schedules view — a specific schedule, or the list when null. */
  onOpenSchedule?: (scheduleId: string | null) => void;
  onOpenTask?: (task: Task) => void;
  /**
   * The project's preparing reviews (hooks/preparing-reviews.ts). Drives the
   * banner shown on the SOURCE conversation while its review is still
   * distilling — the only feedback the person who clicked Start gets until
   * the reviewer exists.
   */
  preparingReviews?: PreparingReviewEntry[];
  /** A review was started from this conversation: the created run, plus the source title for the placeholder row. */
  onReviewStarted?: (run: WorkflowRun, sourceTitle: string | null) => void;
  /** Open the stand-in view for a preparing review (same as clicking its sidebar row). */
  onViewPreparingReview?: (runId: string) => void;
  taskSessionRequest?: TaskSessionRequest | null;
  onTaskSessionRequestHandled?: () => void;
}

/**
 * Start a new conversation in `branch` with `tasks` picked in the composer
 * (the Tasks page's "Start session"). Applied once this window shows that
 * workspace; a new object is a new request.
 */
export interface TaskSessionRequest {
  projectId: string;
  branch: string | null;
  tasks: (Task & SelectedTask)[];
  nonce: number;
}

export interface AgentConversationHandle {
  submitMessage: (content: string) => Promise<void>;
  startNewConversation: () => Promise<void>;
}

// TODO(paste): expose as configurable setting
// Stable empties, so an untouched selection doesn't re-render its consumers.
const EMPTY_REFERENCED_PROJECTS: ReferencedProject[] = [];
const EMPTY_IDS: string[] = [];
const PASTE_TO_FILE_THRESHOLD = 2000;
// Match any size label inside the parens (e.g. "1.2KB", "42KB", "900B") so the
// regex stays in sync with formatPasteSize without coupling the two.
const PASTE_TOKEN_RE = /\[📎 paste #(\d+) \([^)]+\)\]/g;

interface PasteEntry {
  id: number;
  content: string;
  size: number; // bytes, UTF-8
}

function isStartupDiagnostic(message: AgentMessage): boolean {
  return message.type === "system" || message.type === "error";
}

function formatPasteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  const kb = bytes / 1024;
  if (kb < 10) return `${kb.toFixed(1)}KB`;
  return `${Math.round(kb)}KB`;
}

/**
 * A prepared identity plus everything it was frozen under, so a later send can
 * tell whether it is still the right one to activate.
 */
interface PreparedEntry {
  prepared: PreparedConversation;
  projectId: string | null;
  branch: string | null;
  agentType: AgentType;
  permissionMode: "plan" | "edit";
  model: string | null;
  createdAt: number;
}

/** Server TTL for an `interactive_upload` preparation is 15 min; stop short. */
const PREPARED_MAX_AGE_MS = 10 * 60_000;

function pasteTokenFor(id: number, bytes: number): string {
  return `[📎 paste #${id} (${formatPasteSize(bytes)})]`;
}

export const AgentConversation = forwardRef<AgentConversationHandle, AgentConversationProps>(
  function AgentConversation({ projectId, branch, sessionId, navPending, setSessionUrlParam, project, onAgentModeChange, onTaskCompleted, onSessionStarted, onSessionTitleUpdated, onSessionSelected, onStatusChange, onNewConversation, onActiveSessionChange, onActiveSessionResultAtChange, onActiveSessionTurnEndAtChange, onOpenSchedule, onOpenTask, preparingReviews, onReviewStarted, onViewPreparingReview, taskSessionRequest, onTaskSessionRequestHandled }, ref) {
  const [input, setInput] = useWorkspaceDraft(projectId, branch);
  const [pastes, setPastes] = useState<PasteEntry[]>([]);
  // Quoted branch answers, persisted with the draft per workspace and shown
  // only in the session they were quoted into (branch and source share one
  // workspace, so they share this slot).
  const sendBackQuoteStore = useSendBackQuotes(projectId, branch);
  const { quotes: sendBackQuotes, update: updateSendBackQuotes } = sendBackQuoteStore;
  const [nextPasteId, setNextPasteId] = useState(1);
  const [draftMode, setDraftMode] = useState<"plan" | "edit">("edit");
  const [translateEnabled, setTranslateEnabled] = useState(false);
  const [isTranslating, setIsTranslating] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const activeSubmissionRef = useRef<symbol | null>(null);
  const [agentType, setAgentType] = useState<AgentType>(DEFAULT_AGENT_TYPE);
  // Settings → Agents → "New sessions start with". Until it loads (or if the
  // load fails) an empty conversation shows Claude Code, never the agent of
  // the session on screen before it; the first send settles the real default.
  const { settings: agentDefaults, pending: agentDefaultsPending } = useAgentDefaults();
  const defaultAgentType = resolveDefaultAgentType(agentDefaults);
  // Set once the user picks an agent by hand for the conversation they are
  // about to start, so a late-arriving default never overrides that pick.
  const [agentPickedByHand, setAgentPickedByHand] = useState(false);
  const [providers, setProviders] = useState<AgentProviderInfo[]>([]);
  // Pre-session model choice. Mirrors how agentType is pre-selected before a
  // session exists (see the agent dropdown's `if (!session)` branch). Reset to
  // null on New Conversation so a choice never leaks into the next session —
  // the last pick is deliberately not remembered.
  const [pendingModel, setPendingModel] = useState<string | null>(null);
  const [titleRefreshKey, setTitleRefreshKey] = useState(0);
  // Tracks the session whose AI title is currently being generated. When set,
  // the SessionHistoryDropdown renders a "Generating title…" loader instead of
  // the snippet title that the remote backend wrote synchronously. Cleared as
  // soon as the AI result arrives over the WebSocket (`onTitleUpdated`).
  const [pendingTitleSessionId, setPendingTitleSessionId] = useState<string | null>(null);
  // The AI-generated title arrives over WS, but the dropdown's session list
  // refresh is async — for ~100–300ms after WS arrival the cached row still
  // holds the snippet, causing a brief snippet flash before the AI title
  // shows. Using the WS-delivered title as an optimistic override bridges
  // that gap. Cleared once refresh syncs (or on session switch / timeout).
  const [aiTitleOverride, setAiTitleOverride] = useState<{ sessionId: string; title: string } | null>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const onMarkerKeyDown = useMarkerKeyboardNav(messagesRef);
  const textareaWrapperRef = useRef<HTMLDivElement>(null);
  const inputHistory = useInputHistory(setInput, projectId, branch);
  const { remotes } = useProjectRemotesContext();

  // One toggle entry per machine the project is linked to (primary first).
  const agentTargets: ExecutionModeTarget[] = remotes.map((r) => ({
    id: r.remote_server_id,
    label: r.server_name,
    icon: remoteConnectionIcon(r),
  }));

  // Where this window's sessions run: the same value that keys useAgentSession
  // below, so it describes the displayed session rather than some other mode.
  const sessionTarget = project?.agent_mode ?? "";
  const sessionTargetLabel = agentTargets.find((t) => t.id === sessionTarget)?.label ?? sessionTarget;
  const displayedWorkspaceRef = useRef<AgentWorkspaceIdentity | null>(null);
  displayedWorkspaceRef.current = createAgentWorkspaceIdentity(
    projectId,
    branch,
    sessionTarget,
    sessionId,
  );
  const isOriginDisplayed = useCallback((origin: AgentWorkspaceIdentity): boolean => {
    const current = displayedWorkspaceRef.current;
    return current !== null && sameAgentWorkspace(origin, current);
  }, []);
  const isOriginDraftDisplayed = useCallback((origin: AgentWorkspaceIdentity): boolean => {
    const current = displayedWorkspaceRef.current;
    return current !== null
      && origin.projectId === current.projectId
      && origin.branch === current.branch;
  }, []);

  const {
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
    messageEntryIndices: loadedMessageEntryIndices,
    hasEarlierHistory,
    isLoadingEarlier,
    loadEarlierHistory,
    revealEntry,
    sendMessage,
    sendEnsuredMessage,
    discardEnsuredSessionIfEmpty,
    startConversation,
    prepareConversation,
    activateConversation,
    cancelPreparedConversation,
    uploadPaste,
    uploadAttachment,
    stopSession,
    switchAgentType,
    setModel,
    startNewConversation,
    ensureSession,
    pendingPermissionMode,
    switchMode,
    acceptPlan,
    residentLimitPrompt,
  } = useAgentSession(projectId, branch, project?.agent_mode, agentType, {
    sessionId,
    suspended: navPending,
    onTaskCompleted,
    onSessionStarted,
    onTitleUpdated: (title: string, titleSessionId: string | null) => {
      const sid = titleSessionId ?? session?.id;
      if (sid && title) {
        setAiTitleOverride({ sessionId: sid, title });
        onSessionTitleUpdated?.(sid, title);
      }
      setTitleRefreshKey((k) => k + 1);
      setPendingTitleSessionId(null);
    },
  });

  // The Schedule and Task chips apply to the next message of the conversation
  // they were picked in, so they are held against that conversation — the one
  // on screen, which without a URL session is the branch's latest — and its
  // execution target: switching away, New Conversation, or the send itself
  // leaves them behind instead of carrying them into another one. At most one
  // is armed: each asks the agent for a different kind of proposal.
  const intentKey = `${projectId}::${branch}::${sessionTarget}::${session?.id ?? ""}`;
  const [armedIntent, setArmedIntent] = useState<{ key: string; kind: "schedule" | "task" } | null>(null);
  const activeIntent = armedIntent?.key === intentKey ? armedIntent.kind : null;
  const scheduleArmed = activeIntent === "schedule";
  const taskArmed = activeIntent === "task";
  const toggleIntent = (kind: "schedule" | "task") =>
    setArmedIntent(activeIntent === kind ? null : { key: intentKey, kind });

  // Select task: the tasks the next message points at. Held against the same
  // conversation as the chips above and one-shot like them, but independent of
  // them — "record a follow-up under this task" uses both.
  const [taskSelection, setTaskSelection] = useState<{ key: string; tasks: (Task & SelectedTask)[] } | null>(null);
  const selectedTasks = taskSelection?.key === intentKey ? taskSelection.tasks : [];
  const toggleSelectedTask = (task: Task & SelectedTask, select: boolean) => {
    const rest = selectedTasks.filter((t) => t.id !== task.id);
    setTaskSelection({ key: intentKey, tasks: select ? [...rest, task] : rest });
  };

  // Reference project: other projects the next message refers to. Held and
  // cleared like the task selection.
  const [projectSelection, setProjectSelection] = useState<{ key: string; projects: ReferencedProject[] } | null>(null);
  const referencedProjects = projectSelection?.key === intentKey ? projectSelection.projects : EMPTY_REFERENCED_PROJECTS;

  // Older test doubles/plugins may not expose window metadata yet.
  const messageEntryIndices = loadedMessageEntryIndices ?? messages.map((_, index) => index);

  // Content-search "open at this message": the controller runs the sequence,
  // the context tells the target's cards to show the hit.
  const revealRequest = useRevealRequest();
  const [activeReveal, setActiveReveal] = useState<ActiveReveal | null>(null);
  const noRevealEntry = useCallback(async () => "missing" as const, []);

  // Surface a commander-spawned session into this open window (auto-swap).
  useSurfaceCommanderSession(
    projectId,
    branch,
    session?.id ?? null,
    (id) => {
      // A workflow reviewer also fires session:status "running" on this
      // workspace (when its first turn starts), but it must NOT hijack the
      // open window — the user stays on the source session and opens the
      // reviewer from its sidebar entry. Its run is registered in the active
      // list at creation, well before any turn starts, so this lookup wins
      // the race against the status event; on a fetch error surface anyway
      // (old behavior beats a silently dropped commander session).
      if (!projectId) return;
      void fetchActiveWorkflowRuns(projectId, branch)
        .then((runs) => {
          if (!runs.some((r) => r.reviewer_session_id === id)) setSessionUrlParam?.(id);
        })
        .catch(() => setSessionUrlParam?.(id));
    },
  );

  // Report what this window is actually showing. `session` is the RESOLVED
  // session — which is non-null for a branch's auto-restored conversation even
  // when no `?session=` was ever set — so consumers get real visibility rather
  // than "did the URL name a session".
  const activeSessionId = session?.id ?? null;
  useEffect(() => {
    onActiveSessionChange?.(activeSessionId);
  }, [activeSessionId, onActiveSessionChange]);
  const activeSessionResultAt =
    streamFinished?.sessionId === activeSessionId && status !== "running"
      ? streamFinished.at
      : null;
  useEffect(() => {
    onActiveSessionResultAtChange?.(activeSessionResultAt);
  }, [activeSessionResultAt, onActiveSessionResultAtChange]);
  const activeSessionTurnEndAt =
    activeSessionResultAt !== null ? streamFinished?.turnEndAt ?? null : null;
  useEffect(() => {
    onActiveSessionTurnEndAtChange?.(activeSessionTurnEndAt);
  }, [activeSessionTurnEndAt, onActiveSessionTurnEndAtChange]);

  // Cross-remote grants for this conversation. Hidden entirely when the server
  // cannot mint a gateway token, so the menu never offers a control that
  // nothing downstream would honour.
  const { config: appConfig } = useAppConfig();
  const remoteGrantsEnabled = appConfig?.crossRemoteSessionGrants === true;
  const remoteGrants = useSessionRemoteGrants(
    activeSessionId,
    `${projectId ?? ""}::${branch ?? ""}`,
    remoteGrantsEnabled,
  );
  // A remote project's sessions run ON that machine, and a session can never
  // be granted its own machine.
  const sourceRemoteId = project?.agent_mode || undefined;
  const toggleReferencedProject = (ref: ProjectReference | ReferencedProject, select: boolean) => {
    const rest = referencedProjects.filter((p) => p.id !== ref.id);
    setProjectSelection({ key: intentKey, projects: select ? [...rest, ref] : rest });
    // A project that lives only on another machine is readable through
    // cross-remote access alone, so picking it grants that machine — as its
    // own chip, which the user can remove. Removing the project leaves the
    // grant: it may predate the pick, and the agent may still be reading.
    if (select && "access" in ref && ref.access === "needs_grant") {
      remoteGrants.toggle(
        { id: ref.machine_id, name: ref.machine, access: ref.machine_access, online: ref.machine_online },
        true,
      );
    }
  };

  // On unmount (tab/workspace switch) nothing is on screen any more. Reported
  // through a ref so this fires ONLY on unmount, not on every id change.
  const onActiveSessionChangeRef = useRef(onActiveSessionChange);
  onActiveSessionChangeRef.current = onActiveSessionChange;
  useEffect(() => () => onActiveSessionChangeRef.current?.(null), []);

  // The target machine's own catalog (fx: its provider login's models), shown
  // once it arrives; the static suggestions stand in until then.
  // widthCandidates stays on the static lists so the chip does not resize.
  // Keyed by machine + agent type, not by session: an existing session lists
  // on the machine it runs on (where a pick is sent), a new conversation on
  // the project's target, and both share the same list when that is one machine.
  const {
    models: machineModels,
    refreshing: machineModelsRefreshing,
    revalidate: revalidateMachineModels,
    refresh: refreshMachineModels,
  } = useMachineModels({
    sessionId: session?.id ?? null,
    projectId,
    agentTarget: project?.agent_mode,
    knownRemoteIds: remotes.map((r) => r.remote_server_id),
    agentType,
  });

  // Fetch supported agent providers on mount; installation is checked at spawn.
  useEffect(() => {
    getAgentProviders().then(setProviders).catch(() => {});
  }, []);

  // Draft choices belong to the placeholder. Existing sessions show their
  // latest selection, falling back to the last confirmed mode on failure.
  const permissionMode = session
    ? pendingPermissionMode ?? session.permissionMode ?? "edit"
    : draftMode;
  useEffect(() => {
    setDraftMode("edit");
  }, [session?.id, projectId, branch, sessionTarget]);

  // Sync local agentType from session (e.g. after workspace switch restores cached session)
  useEffect(() => {
    if (session?.agentType) {
      setAgentType(session.agentType);
    }
  }, [session?.agentType]);

  // A hand pick belongs to the one conversation it was made for.
  useEffect(() => {
    setAgentPickedByHand(false);
  }, [session?.id, projectId, branch]);

  // Without a session (New Conversation / empty workspace), start from the
  // user's default instead of whatever session was on screen last — this
  // component never remounts, so without it a reviewer's agent would leak in.
  // Waits for the load to settle so the agent never changes under a load
  // that is still resolving the workspace's latest session. A pending model
  // pick counts as a hand pick: the model belongs to the agent it was made for.
  const sessionSettled = !session && isInitialized && !isLoading && !navPending;
  // An empty conversation whose agent is still the user's default may not be
  // sent until that default has settled (first load, or the revalidation New
  // Conversation starts). A hand pick does not wait. Typing stays possible.
  const awaitingDefaultAgent = !session && !agentPickedByHand && pendingModel === null && agentDefaultsPending;
  useEffect(() => {
    if (!sessionSettled || agentPickedByHand || pendingModel !== null) return;
    setAgentType(defaultAgentType);
  }, [sessionSettled, defaultAgentType, agentPickedByHand, pendingModel]);

  // Reset per-workspace draft state when the workspace changes.
  //
  // AgentConversation renders without a `key` (app/page.tsx), so it does NOT
  // remount on a project/branch switch — anything scoped to one workspace has
  // to be cleared here by hand. pendingModel is such state: picking "opus" in
  // workspace A without sending, then switching to B and sending, would
  // otherwise spawn B's session on A's model.
  useEffect(() => {
    activeSubmissionRef.current = null;
    void dropPrepared();
    setPastes([]);
    setNextPasteId(1);
    setPendingModel(null);
    setIsTranslating(false);
    setIsSubmitting(false);
  }, [projectId, branch]);

  // Arm the "title pending" state the moment the user's first message becomes
  // visible in the active session. The AI title generator runs on the local
  // backend and broadcasts `titleUpdated` 1–2s later; until then we show a
  // loader instead of the snippet/timestamp the dropdown would otherwise pull
  // from listBranchSessions.
  const prevMessagesCountRef = useRef<{ sessionId: string | null; count: number }>({
    sessionId: null,
    count: 0,
  });
  useEffect(() => {
    const sid = session?.id ?? null;
    const prev = prevMessagesCountRef.current;
    if (sid && prev.sessionId === sid && prev.count === 0 && messages.length > 0) {
      setPendingTitleSessionId(sid);
    }
    prevMessagesCountRef.current = { sessionId: sid, count: messages.length };
  }, [session?.id, messages.length]);

  // Read-aloud belongs to the session on screen: leaving it (switch or
  // unmount) stops its playback, but not another conversation's.
  useEffect(() => {
    const sid = session?.id ?? null;
    return () => ttsPlayer.stopOwnersWithPrefix(`${sid ?? "none"}:`);
  }, [session?.id]);

  // Drop the loader when switching away from a session whose AI title hasn't
  // resolved yet — the WS for that session is gone, so we'd never get the
  // titleUpdated event on this client. The session list refresh on switch
  // already shows whatever title the backend persisted.
  useEffect(() => {
    if (pendingTitleSessionId && session?.id !== pendingTitleSessionId) {
      setPendingTitleSessionId(null);
    }
  }, [session?.id, pendingTitleSessionId]);

  // Clear the title override on session switch — the override only matters
  // for the session that just received it, and the new session's list
  // refresh will populate its own (already-final) title.
  useEffect(() => {
    if (aiTitleOverride && session?.id !== aiTitleOverride.sessionId) {
      setAiTitleOverride(null);
    }
  }, [session?.id, aiTitleOverride]);

  // Safety net: drop the override after a short window. By then the session
  // list refresh has long completed; keeping it longer would mask manual
  // renames performed right after AI generation.
  useEffect(() => {
    if (!aiTitleOverride) return;
    const captured = aiTitleOverride;
    const timer = setTimeout(() => {
      setAiTitleOverride((prev) => (prev === captured ? null : prev));
    }, 5000);
    return () => clearTimeout(timer);
  }, [aiTitleOverride]);

  // Safety net for pendingTitleSessionId: cleared by `onTitleUpdated` in the
  // happy path, but if /message ever fails (or the agent crashes before the
  // title generator runs) we'd otherwise leave the trigger as a skeleton
  // forever. 30s is well past the typical 1–2s generation latency.
  useEffect(() => {
    if (!pendingTitleSessionId) return;
    const captured = pendingTitleSessionId;
    const timer = setTimeout(() => {
      setPendingTitleSessionId((prev) => (prev === captured ? null : prev));
    }, 30000);
    return () => clearTimeout(timer);
  }, [pendingTitleSessionId]);

  // "Connecting..." vs "Disconnected": isConnected starts false during the
  // initial WS handshake (after ensureSession/startSession sets the session
  // synchronously but before ws.onopen fires). Without this gate the status
  // badge briefly flashes "Disconnected" on every fresh connect — most
  // visibly when sending the first message after New Conversation.
  const [hasConnectedOnce, setHasConnectedOnce] = useState(false);
  useEffect(() => {
    setHasConnectedOnce(false);
  }, [session?.id]);
  useEffect(() => {
    if (isConnected) setHasConnectedOnce(true);
  }, [isConnected]);

  const handlePermissionModeChange = (newMode: "plan" | "edit", interaction: ModeInteraction) => {
    if (session) void switchMode(newMode, interaction);
    else setDraftMode(newMode);
  };

  // Model change on a session that already exists. The chip renders
  // `session.model`, so nothing moves until the server has stored the new
  // name — an optimistic swap here would show a model the next turn wouldn't
  // actually run on if the write were refused.
  const handleSessionModelChange = async (model: string | null) => {
    const errMsg = await setModel(model);
    if (errMsg) {
      toast.error("Failed to change model", { description: errMsg });
    }
  };

  const handleAcceptPlan = async (planContent: string) => {
    await acceptPlan(planContent);
    onStatusChange?.();  // Agent will now implement the plan → signal "working"
  };

  const [isBranching, setIsBranching] = useState(false);
  const handleBranch = async (branchAgentType?: AgentType, upToEntryIndex?: number) => {
    if (!session || isBranching) return;
    setIsBranching(true);
    try {
      const result = await branchAgentSession(session.id, branchAgentType, upToEntryIndex);
      // Refresh the session dropdown so the "Branch - ..." entry shows up,
      // then switch this window to the new session.
      setTitleRefreshKey((k) => k + 1);
      setSessionUrlParam?.(result.session.id);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Failed to branch conversation";
      toast.error("Branch failed", { description: msg });
    } finally {
      setIsBranching(false);
    }
  };
  const currentAgentName =
    getAgentMetadata(agentType, providers).displayName;
  const alternateBranchProviders = providers.filter((p) => p.type !== agentType);

  // ---- Send-back: quote a turn's answer into the session this one was branched from ----
  const sendBackTargetId = session?.branchedFromSessionId ?? null;
  // Dividers at or below the branch point are copied history — sending them
  // back would echo content the parent already has. Only turns this branch
  // produced (entryIndex beyond the branch point) get the button. Missing
  // index (defensive; writes always pair it with the pointer) hides none.
  const sendBackBranchPoint = session?.branchedFromEntryIndex ?? -1;
  const displayedSendBackQuotes = useMemo(
    () => (session ? sendBackQuotes.filter((q) => q.targetSessionId === session.id) : []),
    [session, sendBackQuotes],
  );
  const updateSendBackQuote = useCallback((key: string, text: string) => {
    updateSendBackQuotes((prev) => prev.map((q) => (q.key === key ? { ...q, text } : q)));
  }, [updateSendBackQuotes]);
  const removeSendBackQuote = useCallback((key: string) => {
    updateSendBackQuotes((prev) => prev.filter((q) => q.key !== key));
  }, [updateSendBackQuotes]);

  // The click does not send: it puts the answer into the source session's
  // composer as an editable quote chip and goes there, so the user can trim
  // it and say what the source agent should look at. Re-quoting a turn whose
  // chip is still pending just goes back to it.
  const handleSendBack = useCallback((entryIndex: number, dividerIndex: number) => {
    if (!sendBackTargetId || !session) return;
    const answer = extractTurnAnswer(messages, dividerIndex);
    if (answer === null) {
      toast.error("This turn has no text answer to send back");
      return;
    }
    const key = sendBackQuoteKey(session.id, entryIndex);
    const createdAt = Date.now();
    updateSendBackQuotes((prev) => prev.some((q) => q.key === key) ? prev : [
      ...prev,
      { key, targetSessionId: sendBackTargetId, agentName: currentAgentName, original: answer, text: answer, createdAt },
    ]);
    setSessionUrlParam?.(sendBackTargetId);
    // Land with the caret in the comment box, under the chip.
    requestAnimationFrame(() => {
      textareaWrapperRef.current?.querySelector("textarea")?.focus();
    });
  }, [sendBackTargetId, session, messages, currentAgentName, setSessionUrlParam, updateSendBackQuotes]);

  // Last persisted turn_end — rendered with "normal" emphasis as the
  // discoverable tail affordance; earlier stop points render "subtle".
  const lastTurnEndIndex = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.type === "turn_end") return i;
    }
    return -1;
  }, [messages]);

  // A trailing turn_end marks "no turn in flight". Drives the resize animation
  // choice and the anchor hold: streaming into a stable view keeps the smooth
  // follow; all other pinned-state growth snaps (see ConversationAnchorHold).
  const turnInFlight =
    status === "running" && messages.length > 0 && messages[messages.length - 1].type !== "turn_end";

  // 本 session 是否为某活跃 review run 的 reviewer(讨论态才显示终稿按钮)。
  // frame-wins:WS 帧驱动为主,REST 只在种子期间没有任何帧到达时落地——见
  // useReviewerRun 里的详细说明。远程会话两侧 id 均已按 remote- 前缀映射,
  // 直接比对。streamEpoch 让每次 socket 连上都重新对账一次,补掉断线期间
  // 丢掉的帧(该帧不入 store、重连不回放)。
  // 传整个 session:hook 只认 projectId/branch 与当前工作区一致的 session,
  // 挡掉切换那一帧里用旧 session 读新工作区的脏请求。
  const reviewerRun = useReviewerRun(projectId, branch, session, workflowRunUpdate, streamEpoch);
  // Terminal fate of a preparing reviewer, for the placeholder view below:
  // useReviewerRun deliberately nulls out on any terminal status (the run
  // leaves the active set), so a preparation failure would leave a blank
  // window with no explanation. The failed run's workflowRunUpdated frame is
  // pushed onto this very session's stream — hold on to it while the
  // conversation still contains only startup diagnostics. Live-only by
  // design: after a reload the failure is carried by the workflow_failed bell
  // notification instead.
  const failedReviewerRun =
    workflowRunUpdate
      && session
      && workflowRunUpdate.reviewer_session_id === session.id
      && workflowRunUpdate.status === "failed"
      ? workflowRunUpdate
      : null;
  // Codex can emit startup diagnostics (notably config warnings and terminal
  // MCP startup failures) before the workflow prompt is delivered. They are
  // real messages worth showing, but they do not mean the review has started.
  // Any other message does: in particular, this prevents the preparing or
  // failed placeholder from hiding a user's manual input and the reply to it.
  const startupDiagnostics = messages.flatMap((message, index) =>
    isStartupDiagnostic(message) ? [{ message, index }] : [],
  );
  const onlyStartupDiagnostics = messages.every(isStartupDiagnostic);
  const showPreparingReview = Boolean(
    session && reviewerRun?.status === "preparing" && onlyStartupDiagnostics,
  );
  const showFailedReview = Boolean(
    session && failedReviewerRun && onlyStartupDiagnostics,
  );
  const showEmptyPlaceholder =
    !showPreparingReview && !showFailedReview && !session && messages.length === 0;
  // The scroller shows a centred placeholder instead of a transcript.
  const errorFloats = showEmptyPlaceholder || showPreparingReview || showFailedReview;
  // Source side of a review still preparing (banner above the messages).
  const sourcePreparingReview = session
    ? preparingReviews?.find(
      (entry) => entry.sourceSessionId === session.id && entry.run.status === "preparing",
    )
    : undefined;
  // The AI-generated title if it landed while this window was open; the
  // session object carries no title, so otherwise the caller falls back to
  // the sidebar row's title for the placeholder's "Review - …" label.
  const displayedSessionTitle =
    aiTitleOverride && session && aiTitleOverride.sessionId === session.id
      ? aiTitleOverride.title
      : null;
  // These entries are deliberately restricted to system/error: neither
  // renderer consumes AgentConversationContext, so they are safe in the
  // placeholder branches outside the provider used by the full conversation.
  const startupDiagnosticsView = startupDiagnostics.length > 0 ? (
    <div className="mt-6 space-y-1 text-left">
      {startupDiagnostics.map(({ message, index }) => (
        <div
          key={messageEntryIndices[index] ?? index}
          data-message-idx={index}
          className="scroll-mt-2"
        >
          <AgentMessageItem
            message={message}
            messageIndex={index}
            entryIndex={messageEntryIndices[index] ?? index}
            streaming={false}
          />
        </div>
      ))}
    </div>
  ) : null;
  const [isFinalizing, setIsFinalizing] = useState(false);

  const handleFinalize = useCallback(async () => {
    if (!reviewerRun) return;
    setIsFinalizing(true);
    try {
      // reviewerRun now comes from useReviewerRun (frame-driven); the gate
      // response itself is a discardable side-effect trigger — the backend
      // always emits a workflowRunUpdated frame right after this transition
      // (workflow-engine.ts requestFinalVerdict → emitRunUpdated), so the
      // hook picks up the new status from that frame.
      await api.workflowRunGate(reviewerRun.id, "finalize");
    } catch (e) {
      // 失败(如 reviewer 正在回复中)保持 discussing,按钮可重试;错误通过 toast 展示。
      toast.error(e instanceof Error ? e.message : "生成终稿失败");
    } finally {
      setIsFinalizing(false);
    }
  }, [reviewerRun]);

  // preventScroll because this panel has a history of scroll-jump regressions;
  // the composer sits outside the transcript's scroll container, so focusing it
  // should never move the transcript.
  const focusComposer = useCallback(() => {
    textareaWrapperRef.current?.querySelector("textarea")?.focus({ preventScroll: true });
  }, []);

  // Land the cursor in the composer whenever the Agent tab comes on screen, so
  // ⌃⇧A lets you type immediately — the same deal the Terminal tab gives its
  // shell. Fires on an explicit switch to the tab (activateAgentTabNonce or
  // first paint with Agent as the persisted tab) and on every explicit request
  // for it (shortcut, tab click) — the latter via requestNonce, because those
  // can happen while the tab is already open and `active` alone wouldn't
  // change. Session changes while already on the tab deliberately don't
  // refocus, since those also happen during sidebar/cross-project jumps where
  // grabbing focus would feel like a steal.
  const { active: agentTabActive, requestNonce: agentTabFocusNonce } = useAgentTabFocus();
  useEffect(() => {
    if (!agentTabActive) return;
    focusComposer();
  }, [agentTabActive, agentTabFocusNonce, focusComposer]);

  // ⌃⇧S / Ctrl+Alt+S reads aloud the lowest agent reply on screen (see
  // handleSpeakShortcut). Agent-tab-scoped like the review shortcut: the panel
  // stays mounted behind the other tabs.
  useEffect(() => {
    if (!agentTabActive) return;
    const handleKeyDown = (event: KeyboardEvent) => handleSpeakShortcut(event, messagesRef.current);
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [agentTabActive]);

  const handleQuote = useCallback((text: string) => {
    setInput(appendQuote(input, text));
    requestAnimationFrame(() => {
      const ta = textareaWrapperRef.current?.querySelector("textarea");
      if (!ta) return;
      ta.focus();
      const len = ta.value.length;
      try {
        ta.setSelectionRange(len, len);
      } catch {
        // ignore — textarea may have been unmounted
      }
    });
  }, [setInput, input]);

  // Shared by the header button and the global ⌘⇧O shortcut (page.tsx).
  // Multiple sessions can run concurrently per workspace, so opening a
  // new conversation no longer stops the current one — `startNewConversation`
  // just detaches this view and shows an empty placeholder. The running
  // session keeps going in the background (reachable via session history).
  const handleNewConversation = useCallback(async () => {
    // Mirrors the button's disabled state — the keyboard path has no
    // disabled attribute to stop it.
    if (isLoading || !session) return;
    await startNewConversation();
    setPendingModel(null);
    // Pick up a default changed in another tab or on another machine.
    void refreshAgentDefaults();
    onNewConversation?.();
    // Drop ?session=<id> from the URL — the new conversation has no
    // sessionId yet (one is created on first user message). Without
    // this, refreshing the page would reload the prior session.
    setSessionUrlParam?.(null);
    // Land the cursor in the input so typing can start immediately —
    // covers both the header button and the ⌘⇧O shortcut. The textarea
    // stays mounted through the reset, so a plain focus is enough.
    focusComposer();
  }, [isLoading, session, startNewConversation, onNewConversation, setSessionUrlParam, focusComposer]);

  // Tasks page "Start session": wait for the target workspace to be on screen
  // and settled, detach from whatever session it shows (page.tsx pre-marks it
  // a placeholder, so usually there is none), then pick the tasks into the
  // composer of the empty conversation. Picked under the post-reset key, so
  // the chip belongs to the new conversation, not the one left behind.
  const appliedTaskSessionNonceRef = useRef<number | null>(null);
  useEffect(() => {
    if (!taskSessionRequest || navPending) return;
    if (appliedTaskSessionNonceRef.current === taskSessionRequest.nonce) return;
    if (taskSessionRequest.projectId !== projectId || taskSessionRequest.branch !== branch) return;
    if (isLoading || !isInitialized) return;
    if (session) {
      void handleNewConversation();
      return;
    }
    // A fresh start: an empty conversation already on screen keeps its key, so
    // a Schedule / Task chip armed there earlier must be dropped by hand.
    appliedTaskSessionNonceRef.current = taskSessionRequest.nonce;
    setArmedIntent(null);
    setTaskSelection({ key: intentKey, tasks: taskSessionRequest.tasks });
    onTaskSessionRequestHandled?.();
    focusComposer();
  }, [taskSessionRequest, navPending, projectId, branch, isLoading, isInitialized, session, intentKey, handleNewConversation, onTaskSessionRequestHandled, focusComposer]);

  useImperativeHandle(ref, () => ({
    startNewConversation: handleNewConversation,
    submitMessage: async (content: string) => {
      onStatusChange?.();  // Optimistic "working" overlay — overrides any prior
      // "idle" overlay set by New Conversation so the dot turns blue immediately.
      if (!session) {
        // No persisted session yet (placeholder): one `start` under a stable
        // key creates, spawns and delivers; the session exists only once it
        // has the message (prepared-session lifecycle, §10.1).
        const scope = agentDefaultsScope();
        const startAgentType = await settleStartAgentType();
        const started = await startConversation(
          content, permissionMode, pendingModel, remoteGrants.selectedIds, remoteGrants.adoptInto, startAgentType,
        );
        // Arm the title-pending loader the moment the session is real so the
        // dropdown goes straight from "New Session" to the skeleton.
        if (started) noteAgentManuallyUsed(started.session.agentType ?? startAgentType, scope);
        if (started && isOriginDisplayed(started.origin)) {
          setPendingTitleSessionId(started.session.id);
        }
      } else {
        await sendMessage(content, undefined, remoteGrants.selectedIds);
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- settleStartAgentType reads the state listed here
  }), [handleNewConversation, session, startConversation, sendMessage, permissionMode, pendingModel, onStatusChange, isOriginDisplayed, remoteGrants, agentType, agentPickedByHand]);

  const handlePasteText = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>, text: string) => {
      if (text.length <= PASTE_TO_FILE_THRESHOLD) return;

      event.preventDefault();

      const textarea = event.currentTarget;
      const start = textarea.selectionStart ?? input.length;
      const end = textarea.selectionEnd ?? input.length;
      const size = new TextEncoder().encode(text).length;

      const id = nextPasteId;
      const token = pasteTokenFor(id, size);
      const newValue = input.slice(0, start) + token + input.slice(end);

      setInput(newValue);
      setPastes((prev) => [...prev, { id, content: text, size }]);
      setNextPasteId(id + 1);

      // Restore caret after the inserted token.
      const caret = start + token.length;
      requestAnimationFrame(() => {
        try {
          textarea.setSelectionRange(caret, caret);
        } catch {
          // ignore — textarea may have been unmounted
        }
      });
    },
    [input, nextPasteId, setInput]
  );

  async function materializePastes(
    rawText: string,
    pastes: PasteEntry[],
    upload: (content: string, sessionId?: string) => Promise<UploadedPaste>,
    sessionId?: string
  ): Promise<string> {
    const presentIds = new Set<number>();
    for (const match of rawText.matchAll(PASTE_TOKEN_RE)) {
      presentIds.add(Number(match[1]));
    }
    const surviving = pastes.filter((p) => presentIds.has(p.id));
    if (surviving.length === 0) return rawText;

    let result = rawText;
    for (const paste of surviving) {
      const uploaded = await upload(paste.content, sessionId);
      const token = pasteTokenFor(paste.id, paste.size);
      const marker = `<vpaste path="${uploaded.path}" size="${uploaded.size}" />`;
      // Replace every occurrence of this token (should be exactly one, but be safe).
      result = result.split(token).join(marker);
    }
    return result;
  }

  /**
   * A prepared-but-not-yet-activated identity, created the first time an
   * upload needs a target on a placeholder conversation. It is reused by the
   * eventual first send, and re-created if the user changes workspace, agent,
   * model or permission mode in between (all frozen at prepare time). Already
   * uploaded files stay valid across that swap: their path is on the machine,
   * not under the session.
   */
  const preparedRef = useRef<PreparedEntry | null>(null);

  /**
   * Reusable only for the workspace and settings it was prepared under, and
   * only inside the server's pending TTL — the identity is now created while
   * the user picks a file, so a long compose can outlive it. Well under the
   * 15 min the server gives an `interactive_upload` preparation, since the
   * send still has to make its round trip.
   */
  const preparedIsCurrent = (entry: PreparedEntry | null, startAgentType: AgentType = agentType): boolean =>
    !!entry
      && entry.projectId === projectId
      && entry.branch === branch
      && entry.agentType === startAgentType
      && entry.permissionMode === permissionMode
      && entry.model === pendingModel
      && Date.now() - entry.createdAt < PREPARED_MAX_AGE_MS;

  const createPrepared = async (): Promise<PreparedEntry> => {
    const prepared = await prepareConversation(permissionMode, pendingModel, remoteGrants.selectedIds);
    // `prepareConversation` has already surfaced its own toast.
    if (!prepared) throw new Error("Failed to prepare session");
    return {
      prepared, projectId, branch: branch ?? null, agentType,
      permissionMode, model: pendingModel, createdAt: Date.now(),
    };
  };

  /**
   * The agent a first send starts: the user's hand pick (an agent or a model
   * chosen for it) as shown, otherwise their default — waited for if it is
   * still loading, so a send right after page load cannot start the wrong one.
   */
  const settleStartAgentType = async (): Promise<AgentType> => {
    if (agentPickedByHand || pendingModel !== null) return agentType;
    // Only the return value: by the time it settles the user may be on
    // another conversation, whose display the default-sync effect owns.
    return settleDefaultAgentType();
  };

  /** Tombstone the identity in the pick-time slot, if any. */
  const dropPrepared = async () => {
    const current = preparedRef.current;
    if (!current) return;
    preparedRef.current = null;
    await cancelPreparedConversation(current.prepared);
  };

  const getUploadTarget = useCallback(async (): Promise<string | undefined> => {
    if (session) return session.id;
    if (preparedIsCurrent(preparedRef.current)) return preparedRef.current!.prepared.sessionId;
    await dropPrepared();
    preparedRef.current = await createPrepared();
    return preparedRef.current.prepared.sessionId;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the two helpers read refs and current props
  }, [session, projectId, branch, agentType, permissionMode, pendingModel, prepareConversation, cancelPreparedConversation]);

  const uploads = useAttachmentUploads({ upload: uploadAttachment, getUploadTarget });
  const attachmentListRef = useRef<AttachmentListApi | null>(null);

  // Pick-time refusal (size cap mirrors the server's): the file never enters
  // the attachment list, so it is never read into memory as a data URL.
  const handleAttachmentError = useCallback((err: { code: string; message: string; files?: File[] }) => {
    if (err.code === "max_file_size") {
      const names = err.files?.map((f) => f.name).join(", ");
      toast.error(`Files must be ${formatMegabytes(MAX_ATTACHMENT_BYTES)} or smaller`, {
        description: names ? `Not attached: ${names}` : err.message,
      });
      return;
    }
    toast.error("Could not attach files", { description: err.message });
  }, []);

  const handleSubmit = async (message: PromptInputMessage) => {
    const submissionOrigin = displayedWorkspaceRef.current;
    if (!submissionOrigin) return;
    const rawText = message.text;
    const hasFiles = message.files.length > 0;
    const hasPastes = pastes.length > 0;
    const trimmedRaw = rawText.trim();
    // With the Schedule or Task chip on an existing conversation the message
    // may be empty: "schedule / record what we just did" is the whole request.
    const intent = activeIntent;
    const pickedTasks = selectedTasks;
    const pickedProjects = referencedProjects;
    const grantedAtSend = remoteGrants.selectedIds ?? [];
    const intentFromHistory = intent !== null && !!session;
    // A quoted branch answer can be sent on its own: "here's what the other
    // agent said" needs no comment.
    const quotes = displayedSendBackQuotes.filter((q) => q.text.trim());
    if (!trimmedRaw && !hasFiles && !intentFromHistory && quotes.length === 0) return;
    // Enter submits the form even while the button is disabled.
    if (awaitingDefaultAgent) return;

    const submissionToken = Symbol("agent-submission");
    activeSubmissionRef.current = submissionToken;
    setIsSubmitting(true);
    try {
    // Synchronous on purpose: the composer stays editable, so nothing may be
    // awaited between accepting the submit and clearing the draft. Sending
    // is held off instead while the default is still settling (see
    // awaitingDefaultAgent), so here it is already known.
    const scope = agentDefaultsScope();
    const startAgentType = session || agentPickedByHand || pendingModel !== null ? agentType : defaultAgentType;
    setInput("");
    if (trimmedRaw) inputHistory.push(trimmedRaw);
    if (intent) setArmedIntent(null);
    if (pickedTasks.length > 0) setTaskSelection(null);
    if (pickedProjects.length > 0) setProjectSelection(null);
    const quoteKeys = new Set(displayedSendBackQuotes.map((q) => q.key));
    const capturedQuotes = displayedSendBackQuotes;
    const quotesStorageKey = sendBackQuoteStore.storageKey;
    if (quoteKeys.size > 0) updateSendBackQuotes((prev) => prev.filter((q) => !quoteKeys.has(q.key)));
    const restoreIntent = () => {
      if (intent) setArmedIntent({ key: intentKey, kind: intent });
      if (pickedTasks.length > 0) setTaskSelection({ key: intentKey, tasks: pickedTasks });
      if (pickedProjects.length > 0) setProjectSelection({ key: intentKey, projects: pickedProjects });
      // Back into the workspace slot they came from, even if another
      // workspace is on screen now; their session binding does the rest.
      if (capturedQuotes.length > 0) {
        updateSendBackQuotes(
          (prev) => [...capturedQuotes, ...prev.filter((q) => !quoteKeys.has(q.key))],
          quotesStorageKey,
        );
      }
    };

    // Always overlay "working" — even when the session is already running, the
    // optimistic update overrides the "idle" overlay set by New Conversation
    // so the workspace dot turns blue the moment the user hits send.
    onStatusChange?.();

    /**
     * The identity this submission will activate. It is taken out of the
     * pick-time slot once the submission commits to it, so a workspace switch
     * — or another workspace's submission finishing late — can neither cancel
     * it nor be cancelled by this one.
     */
    let owned: PreparedEntry | null = null;

    // Preprocessing failed after an identity was prepared: it goes back
    // (tombstone), nothing was ever visible or spawned. An unclaimed slot is
    // only touched while this submission is still the one on screen.
    const abandonPrepared = async () => {
      if (owned) {
        const entry = owned;
        owned = null;
        await cancelPreparedConversation(entry.prepared);
        return;
      }
      if (isOriginDraftDisplayed(submissionOrigin)) await dropPrepared();
    };

    /**
     * Every preprocessing failure rejects rather than returns: `PromptInput`
     * clears its attachments only when the submit promise resolves, so
     * throwing is what keeps the files (and their finished uploads) in the
     * composer for a retry.
     */
    /**
     * Attachments are taken out of the composer as soon as their content is in
     * hand, so they disappear with the text instead of lingering until the
     * server answers. Whatever failure comes after has to put them back — and
     * must reject, or `PromptInput` would clear them again on resolve.
     */
    let detached: AttachmentItem[] = [];
    const revokeDetached = () => {
      for (const item of detached) {
        if (item.url?.startsWith("blob:")) URL.revokeObjectURL(item.url);
      }
    };
    /**
     * Give the chips back to the composer — with their finished uploads, so a
     * retry re-sends rather than re-uploads (a second upload would prepare a
     * new identity and lose the activation key this send is still holding).
     * If the workspace they belong to is no longer on screen there is nowhere
     * to put them, and their blob URLs are ours to release: they are out of
     * `PromptInput`'s list, so its unmount cleanup will never see them.
     */
    const returnDetached = () => {
      if (detached.length === 0) return;
      const ids = detached.map((item) => item.id);
      if (isOriginDraftDisplayed(submissionOrigin)) {
        attachmentListRef.current?.restore(detached);
        uploads.release(ids, false);
      } else {
        revokeDetached();
        uploads.release(ids, true);
      }
      detached = [];
    };
    /** Sent for good: nothing will ask for these bytes or URLs again. */
    const releaseDetached = () => {
      if (detached.length === 0) return;
      revokeDetached();
      uploads.release(detached.map((item) => item.id), true);
      detached = [];
    };

    const fail = async (title: string, e: unknown): Promise<never> => {
      const error = e instanceof Error ? e : new Error(title);
      await abandonPrepared();
      if (isOriginDraftDisplayed(submissionOrigin)) {
        toast.error(title, { description: error.message });
        setInput(rawText);
        restoreIntent();
      }
      returnDetached();
      throw error;
    };

    // Attachments were read, classified and uploaded when they were picked;
    // this usually only awaits work that is already done.
    let imageParts: { mediaType: string; data: string }[];
    let markers: string[];
    try {
      ({ images: imageParts, markers } = await uploads.resolve(message.files));
    } catch (e) {
      return await fail("Attachment upload failed", e);
    }
    const hasImages = imageParts.length > 0;

    // Claim the identity those uploads landed next to (they may have created
    // it just now). From here it belongs to this submission alone.
    if (!session && isOriginDraftDisplayed(submissionOrigin) && preparedIsCurrent(preparedRef.current)) {
      owned = preparedRef.current;
      preparedRef.current = null;
    }

    // Their bytes are now either inline parts or paths on the agent's machine;
    // the chips have nothing left to represent until something fails.
    if (isOriginDraftDisplayed(submissionOrigin)) {
      detached = attachmentListRef.current?.detach() ?? [];
      // Their uploads must outlive the empty attachment list, or a restore
      // would redo them.
      uploads.retain(detached.map((item) => item.id));
    }

    // A paste (or oversize text that becomes one) needs the same upload target
    // as an attachment: the session's id, or — on the placeholder, where no
    // instruction exists yet — an invisible prepared identity that the send
    // then `activate`s. Plain text needs none and goes through one `start`.
    const ensureTarget = async (): Promise<string | undefined> => {
      if (session) return session.id;
      if (!owned) {
        // An unclaimed identity in the pick-time slot is not merely unusable,
        // it is in the way: its pending submission is still on record, and
        // `prepareConversation` resumes a prepare-step submission under the
        // settings it was started with. Tombstoning it first (which clears
        // that record) is what makes the new identity really carry the
        // permission mode and model the composer shows now.
        if (isOriginDraftDisplayed(submissionOrigin)) await dropPrepared();
        owned = await createPrepared();
      }
      return owned.prepared.sessionId;
    };

    // Upload pastes (if any) and replace tokens with <vpaste/> markers.
    let processedText = trimmedRaw;
    if (hasPastes) {
      try {
        processedText = (await materializePastes(rawText, pastes, uploadPaste, await ensureTarget())).trim();
      } catch (e) {
        return await fail("Paste upload failed", e);
      }
    }

    // If the resulting message text is still over the threshold (typed long
    // content, accumulated small pastes, etc.), wrap the whole thing into a
    // single paste file so the conversation/UI doesn't carry the bulk inline.
    if (processedText.length > PASTE_TO_FILE_THRESHOLD) {
      try {
        const uploaded = await uploadPaste(processedText, await ensureTarget());
        processedText = `<vpaste path="${uploaded.path}" size="${uploaded.size}" />`;
      } catch (e) {
        return await fail("Paste upload failed", e);
      }
    }

    // Append the attachment markers after the paste handling, so the markers
    // themselves never get wrapped into a paste file.
    if (markers.length > 0) {
      processedText = [processedText, ...markers].filter(Boolean).join("\n");
    }

    // Clear pastes state now that they've been materialized into the outgoing message.
    const capturedPastes = pastes;
    const capturedNextPasteId = nextPasteId;
    if (isOriginDraftDisplayed(submissionOrigin)) {
      setPastes([]);
      setNextPasteId(1);
    }

    // Build content: plain string when no images, ContentPart[] when images are attached
    let content: string | ContentPart[];
    if (!hasImages) {
      content = processedText;
    } else {
      const parts: ContentPart[] = [];
      if (processedText) {
        parts.push({ type: "text", text: processedText });
      }
      for (const image of imageParts) {
        parts.push({ type: "image", mediaType: image.mediaType, data: image.data });
      }
      content = parts;
    }

    if (translateEnabled) {
      const textToTranslate = typeof content === "string"
        ? content
        : content.filter(p => p.type === "text").map(p => (p as { type: "text"; text: string }).text).join("\n");

      if (textToTranslate.trim()) {
        if (activeSubmissionRef.current === submissionToken
          && isOriginDraftDisplayed(submissionOrigin)) {
          setIsTranslating(true);
        }
        // A returned error and a thrown one fail the same way, and the
        // failure is raised outside the try so `fail`'s own rejection is not
        // caught here and reported twice.
        let translated: string | null = null;
        try {
          const result = await translateText(textToTranslate);
          if (!result.error) translated = result.translatedText;
        } catch {
          translated = null;
        } finally {
          if (activeSubmissionRef.current === submissionToken) setIsTranslating(false);
        }
        if (translated === null) {
          if (isOriginDraftDisplayed(submissionOrigin)) {
            setPastes(capturedPastes);
            setNextPasteId(capturedNextPasteId);
          }
          return await fail("Translation failed", new Error("Disable translation to send the original text."));
        }
        content = typeof content === "string"
          ? translated
          : content.map(p => (p.type === "text" ? { ...p, text: translated } : p));
      }
    }

    // After translation: the quoted opinion goes over as written.
    content = prependSendBackQuotes(content, quotes);
    // After translation: the block is written for the agent, not the user.
    if (intent === "schedule") content = appendScheduleIntent(content);
    if (intent === "task") content = appendTaskIntent(content);
    content = appendSelectedTasks(content, pickedTasks);
    content = appendProjectReferences(content, pickedProjects, grantedAtSend);

    if (!session) {
      // An identity prepared for an upload is activated with the instruction;
      // one left over from settings the user has since changed is dropped so
      // the session starts with what the composer currently shows.
      // Settings the user changed after the identity was prepared (or a
      // preparation that has since aged out) make it unusable: drop it and
      // start fresh — the instruction already carries the uploaded paths.
      // Whichever identity is around — this submission's or one still sitting
      // in the pick-time slot — an unusable one is tombstoned rather than
      // left to the TTL. The instruction already carries the uploaded paths,
      // so a fresh `start` loses nothing.
      if (!preparedIsCurrent(owned ?? preparedRef.current, startAgentType)) await abandonPrepared();
      const prepared = owned?.prepared ?? null;
      owned = null;
      const draftGrantIds = remoteGrants.selectedIds;
      // First send: the session becomes real (cached, connected, selected)
      // only when the server has accepted the instruction.
      // The chips move to the new conversation inside the hook, before it
      // renders the new id; after this await would be frames too late.
      const started = prepared
        ? await activateConversation(prepared, content, draftGrantIds, remoteGrants.adoptInto)
        : await startConversation(content, permissionMode, pendingModel, draftGrantIds, remoteGrants.adoptInto, startAgentType);
      if (started) {
        releaseDetached();
        // Only this hand-started path records "last used"; system-started
        // sessions (reviewers, loops, Main Chat spawns) never come through here.
        noteAgentManuallyUsed(started.session.agentType ?? startAgentType, scope);
        console.log(`[AgentConversation] handleSubmit: started session ${started.session.id}`);
        // Arm the title-pending loader now that the session exists so the
        // dropdown trigger goes straight from "New Session" to skeleton.
        // Cleared by `onTitleUpdated` (or the 30s safety net).
        if (isOriginDisplayed(submissionOrigin)) setPendingTitleSessionId(started.session.id);
      } else {
        // The submission stays pending under its key; sending again retries
        // the same operation instead of creating a second session. Rejecting
        // keeps the attachments (already uploaded) in the composer.
        if (isOriginDraftDisplayed(submissionOrigin)) {
          setInput(rawText);
          restoreIntent();
          setPastes(capturedPastes);
          setNextPasteId(capturedNextPasteId);
        }
        returnDetached();
        // Reject so PromptInput does not clear the restored attachments.
        if (hasFiles) throw new Error("Failed to start session");
      }
    } else {
      console.log(`[AgentConversation] handleSubmit: existing session ${session.id}, status=${status}`);
      let delivered: boolean | void;
      try {
        // The chips ride with the message: what the composer shows is what
        // this turn runs under.
        delivered = await sendMessage(content, undefined, remoteGrants.selectedIds);
      } catch (e) {
        return await fail("Failed to send message", e);
      }
      if (delivered === false) {
        // The hook already reported the failure (banner + toast); only the
        // draft has to come back so a retry doesn't need history recall.
        if (isOriginDraftDisplayed(submissionOrigin)) {
          setInput(rawText);
          restoreIntent();
          setPastes(capturedPastes);
          setNextPasteId(capturedNextPasteId);
        }
        returnDetached();
        // Reject so PromptInput does not clear the restored attachments.
        if (hasFiles) throw new Error("Failed to send message");
        return;
      }
      releaseDetached();
    }
    } finally {
      if (activeSubmissionRef.current === submissionToken) {
        activeSubmissionRef.current = null;
        setIsTranslating(false);
        setIsSubmitting(false);
      }
    }
  };

  const { settings: convSettings } = useConversationSettings();

  // No project selected
  if (!projectId) {
    return (
      <div className="h-full flex items-center justify-center text-muted-foreground">
        <div className="text-center">
          <div className="mx-auto w-10 h-10 rounded-xl bg-muted flex items-center justify-center mb-3">
            <Bot className="h-5 w-5 text-muted-foreground/50" />
          </div>
          <p className="text-sm">Select a project to start coding</p>
        </div>
      </div>
    );
  }

  return (
    <div
      className="h-full flex flex-col min-h-0"
      style={{ "--conv-font-size": `${convSettings.agentFontSize}px` } as React.CSSProperties}
    >
      {/* Header */}
      <div className="flex-shrink-0 flex items-center justify-between px-4 h-10 border-b border-border/60 bg-muted/20">
        <div className="flex items-center gap-2">
          {providers.length > 1 && status === "running" && messages.length > 0 ? (
            // Locked mid-turn: same treatment as the ModelPicker chip beside it
            // — a <span> under a Hint, not a disabled <button>, because disabled
            // controls swallow the hover that would show the explanation. Muted
            // text with the chip at full strength (not a faded opacity-50
            // button) so the two locked chips read as the same grey.
            <Hint label={`${currentAgentName} — fixed while the agent is running, changeable once the turn ends`}>
              <span
                data-agent-chip="locked"
                className="inline-flex items-center gap-1 rounded-md border bg-muted/50 px-2 py-0.5 text-xs font-medium text-muted-foreground cursor-default"
              >
                <AgentTypeIcon type={agentType} />
                <ReservedWidthLabel candidates={providers.map((p) => p.displayName)}>
                  {currentAgentName}
                </ReservedWidthLabel>
                <ChevronDown className="h-3 w-3" />
              </span>
            </Hint>
          ) : providers.length > 1 ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  disabled={isLoading}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md border bg-muted/50 px-2 py-0.5 text-xs font-medium transition-colors hover:bg-muted",
                    isLoading && "text-muted-foreground cursor-default hover:bg-muted/50"
                  )}
                >
                  {/* The icon anchors the left edge and the reserved label slot
                      pins the chevron, so switching between a long name
                      ("Claude Code") and a short one ("Codex") no longer shifts
                      this chip or everything after it in the header row. */}
                  <AgentTypeIcon type={agentType} />
                  <ReservedWidthLabel candidates={providers.map((p) => p.displayName)}>
                    {currentAgentName}
                  </ReservedWidthLabel>
                  <ChevronDown className="h-3 w-3 text-muted-foreground" />
                </button>
              </DropdownMenuTrigger>
              {/* Anchored to the trigger's own width so the menu reads as the chip
                  expanding, not as a separate panel. min-w, not w: the items are
                  ~12px narrower than the trigger (no chevron, hidden radio dot),
                  so this lands on exactly the trigger width today while still
                  letting a future wider item grow instead of truncating. It also
                  overrides shadcn's default 8rem floor, which today is wider than
                  the chip. */}
              <DropdownMenuContent
                align="start"
                className="min-w-[var(--radix-dropdown-menu-trigger-width)]"
              >
                <DropdownMenuRadioGroup
                  value={agentType}
                  onValueChange={async (v) => {
                    const newType = v as AgentType;
                    if (!session) {
                      // No session yet — just pick the agent for the upcoming one.
                      // A model name belongs to one agent ("opus" means nothing
                      // to Codex), so a pending pick from the previous agent has
                      // to go with it, or the first message would spawn a
                      // session that fails every turn with a locked chip.
                      // Mirrors the backend's switchAgentType / branch-override
                      // clears.
                      if (newType !== agentType) setPendingModel(null);
                      setAgentPickedByHand(true);
                      setAgentType(newType);
                      return;
                    }
                    // Re-picking the session's own agent is not a switch, and
                    // must not record a system-started session's agent (a
                    // reviewer's) as the user's last used one.
                    if (newType === (session.agentType ?? agentType)) return;
                    // Non-destructive switch: history is preserved; the next
                    // message wakes the session under the new agent with full
                    // context replay. The server rejects with 409 mid-run.
                    const scope = agentDefaultsScope();
                    const errMsg = await switchAgentType(newType);
                    if (errMsg) {
                      toast.error("Failed to switch agent", { description: errMsg });
                    } else {
                      setAgentType(newType);
                      noteAgentManuallyUsed(newType, scope);
                    }
                  }}
                >
                  {providers.map((p) => (
                    <DropdownMenuRadioItem
                      key={p.type}
                      value={p.type}
                      className="text-xs pl-2 [&>span:first-child]:hidden data-[state=checked]:bg-accent data-[state=checked]:text-accent-foreground"
                    >
                      {/* Same accent as the collapsed chip — the colour is only a
                          useful cue if it is visible where the choice is made,
                          not just after the menu closes. */}
                      <AgentTypeIcon type={p.type} />
                      <span>{p.displayName}</span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <>
              <AgentTypeIcon type={agentType} className="h-4 w-4" />
              <span className="text-sm font-medium">{currentAgentName}</span>
            </>
          )}
          <ModelPicker
            models={machineModels ?? providers.find((p) => p.type === agentType)?.models ?? []}
            widthCandidates={providers.flatMap((p) => p.models ?? [])}
            value={session ? (session.model ?? null) : pendingModel}
            // Before a session exists the pick is held locally and spent on
            // creation; afterwards the session owns the model and the server
            // applies the change to its next process (a branch has none yet —
            // that is the case this exists for).
            onChange={session ? handleSessionModelChange : setPendingModel}
            // Same rule as the agent dropdown above, which is the other
            // respawn-shaped change in this row: only a turn in flight on a
            // session that already has history is too late to change.
            locked={session != null && status === "running" && messages.length > 0}
            onOpen={revalidateMachineModels}
            onRefresh={refreshMachineModels}
            refreshing={machineModelsRefreshing}
          />
          <PermissionModeToggle
            mode={permissionMode}
            onModeChange={handlePermissionModeChange}
          />
          {agentTargets.length >= 1 && onAgentModeChange && (
            <ExecutionModeToggle
              targets={agentTargets}
              activeTarget={sessionTarget}
              onTargetChange={onAgentModeChange}
            />
          )}
          {session && (() => {
            // For remote sessions, combine frontend WS status with remote WS status
            const isRemote = session.id.startsWith("remote-");
            let statusColor = "text-muted-foreground";
            let statusIcon = <WifiOff className="h-3 w-3" />;
            let statusText = "Disconnected";

            if (isCachePreview) {
              // A warm transcript is already visible while its sealed head is
              // revalidated. Keep this transient state in the header instead
              // of appending a loader to the conversation itself.
              statusColor = "text-muted-foreground";
              statusIcon = <Loader2 className="h-3 w-3 animate-spin" />;
              statusText = "Checking for newer output...";
            } else if (!isConnected) {
              // Distinguish initial handshake from a lost connection: until the
              // WS has opened at least once for this session, treat it as
              // "Connecting..." instead of "Disconnected" so we don't flash a
              // red status during the ~10–100ms WS open delay after every
              // session creation/switch.
              if (!hasConnectedOnce) {
                statusColor = "text-amber-500";
                statusIcon = <Wifi className="h-3 w-3 animate-pulse" />;
                statusText = "Connecting...";
              }
            } else if (!isRemote || remoteStatus === "connected" || remoteStatus === null) {
              // Local session connected, or remote session fully connected
              statusColor = "text-green-500";
              statusIcon = <Wifi className="h-3 w-3" />;
              statusText = "Connected";
            } else if (remoteStatus === "reconnecting") {
              // Remote link is reconnecting
              statusColor = "text-amber-500";
              statusIcon = <Wifi className="h-3 w-3 animate-pulse" />;
              statusText = "Reconnecting...";
            } else if (remoteStatus === "disconnected") {
              // Remote link gave up
              statusColor = "text-red-500";
              statusIcon = <WifiOff className="h-3 w-3" />;
              statusText = "Remote disconnected";
            }

            return (
              // Icon-only to leave header room for the model chip. statusText
              // moves to the tooltip rather than being dropped: Connecting and
              // Reconnecting share an icon, as do the two disconnected states,
              // so the text is the only thing that tells them apart.
              <Hint label={statusText}>
                <span className={`flex items-center ${statusColor}`} role="img" aria-label={statusText}>
                  {statusIcon}
                </span>
              </Hint>
            );
          })()}
        </div>
        <div className="flex items-center gap-1">
          {projectId && (
            <ReviewDialog
              projectId={projectId}
              branch={branch}
              sessionId={session?.id ?? null}
              currentAgentType={agentType}
              providers={providers}
              // The keyboard binding follows the button: live only while this
              // panel is the tab on screen, not while it sits mounted behind
              // Diff/Terminal/Files.
              shortcutEnabled={agentTabActive}
              onStarted={(run) => onReviewStarted?.(run, displayedSessionTitle)}
              onStartedFocus={focusComposer}
            />
          )}
          {projectId && (
            <SessionHistoryDropdown
              projectId={projectId}
              branch={branch}
              currentSessionId={session?.id ?? null}
              refreshKey={titleRefreshKey}
              pendingTitleSessionId={pendingTitleSessionId}
              aiTitleOverride={aiTitleOverride}
              onSwitch={(id) => {
                onSessionSelected?.(id);
                setSessionUrlParam?.(id);
              }}
              onDelete={(id, remaining) => {
                if (id === session?.id) {
                  // Current was deleted — redirect to most-recent remaining, or clear URL
                  const next = remaining[0];  // remaining is already sorted updated_at DESC
                  setSessionUrlParam?.(next ? next.id : null);
                }
              }}
            />
          )}
          <Hint label="New Conversation (⌘⇧O / Ctrl+Shift+O)">
            {/* span wrapper: the button is disabled with no session, and a
                disabled button gets no hover events for the tooltip */}
            <span className="inline-flex">
              <Button
                variant="ghost"
                size="icon"
                onClick={handleNewConversation}
                disabled={isLoading || !session}
                className="h-7 w-7"
                aria-label="New Conversation"
              >
                <SquarePen className="h-3.5 w-3.5" />
              </Button>
            </span>
          </Hint>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => stopSession()}
            disabled={status !== "running"}
            className="h-7 text-xs"
          >
            <Square className="h-3 w-3 mr-1" />
            Stop
          </Button>
        </div>
      </div>

      {sourcePreparingReview && (
        // The review this conversation just started is still distilling its
        // brief; its reviewer exists nowhere else yet. Without this line the
        // person who clicked Start sees nothing for tens of seconds.
        <div
          className="flex items-center gap-2 px-4 py-1.5 border-b bg-muted/40 text-xs text-muted-foreground shrink-0"
          data-testid="source-preparing-review"
        >
          <Loader2 className="h-3 w-3 animate-spin shrink-0" />
          <span className="flex-1 truncate">
            Preparing review — summarizing this conversation and starting the reviewer
          </span>
          {onViewPreparingReview && (
            <button
              type="button"
              className="shrink-0 font-medium text-foreground/80 hover:text-foreground underline-offset-2 hover:underline"
              onClick={() => onViewPreparingReview(sourcePreparingReview.runId)}
            >
              View
            </button>
          )}
        </div>
      )}

      {/* Messages area */}
      <div className="flex-1 min-h-0 relative">
        {/* Smooth resize-follow is only wanted while a turn is streaming into
            a stable view. All other pinned-state growth is a load artifact and
            is corrected pre-paint by ConversationAnchorHold; this prop switch
            is the fallback layer for anything the hold's observer misses (the
            library reads the resize option per event). */}
        <Conversation
          className="h-full"
          initial="instant"
          resize={turnInFlight ? "smooth" : "instant"}
        >
          {/* will-change-transform: without it Chrome may not give this scroller
              its own composited layer and instead repaints the entire
              conversation on every scrolled frame (measured 15fps → 60fps on a
              slow-raster machine). Trade-off: a stacking context + a persistent
              layer for the scroll contents. */}
          {/* Capped at the Project page's 1200px column and centred, so a wide
              panel (Main Chat collapsed) doesn't stretch lines edge to edge. */}
          <ConversationContent
            className={cn(
              "gap-1 p-4 mx-auto w-full max-w-[1200px]",
              // Empty placeholder: let the content fill the scroller so the
              // placeholder can sit at the panel's optical centre.
              showEmptyPlaceholder && "min-h-full",
            )}
            scrollClassName="edge-scrollbar will-change-transform"
          >
            {showPreparingReview ? (
              // This session is the placeholder reviewer of a run still
              // distilling its intent brief (two-phase review start). The
              // review prompt lands here as a normal message once activation
              // delivers it; startup diagnostics remain visible underneath.
              <ReviewPreparingPlaceholder>{startupDiagnosticsView}</ReviewPreparingPlaceholder>
            ) : showFailedReview ? (
              <ReviewFailedPlaceholder error={failedReviewerRun?.error}>
                {startupDiagnosticsView}
              </ReviewFailedPlaceholder>
            ) : showEmptyPlaceholder ? (
              // Golden-section placement: the free space above and below splits
              // 0.382 : 0.618 (flex-grown ::before/::after), so the block sits
              // at the panel's optical centre at any height.
              <div className="flex flex-1 flex-col items-center text-center before:grow-[382] before:content-[''] after:grow-[618] after:content-['']">
                {isLoading || (projectId && !isInitialized) ? (
                  <>
                    {/* Same 48px tile as the idle state below, so the text
                        doesn't jump when connecting finishes. */}
                    <div className="mx-auto w-12 h-12 rounded-xl bg-primary/10 flex items-center justify-center mb-4">
                      <Loader size={24} className="text-primary/60" />
                    </div>
                    <h3 className="text-sm font-semibold mb-1 text-foreground">Connecting to agent...</h3>
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      Setting up the session for this worktree
                    </p>
                  </>
                ) : (
                  <>
                    <div className="mx-auto w-12 h-12 rounded-xl bg-primary/10 flex items-center justify-center mb-4">
                      <Bot className="h-6 w-6 text-primary/60" />
                    </div>
                    <h3 className="text-sm font-semibold mb-1 text-foreground">Start a conversation</h3>
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      Ask the agent to help you with coding tasks in this worktree
                    </p>
                  </>
                )}
              </div>
            ) : (
              <RevealContext.Provider value={activeReveal}>
              <AgentConversationContext.Provider value={{ sendMessage, messages, providers, acceptPlan: handleAcceptPlan, permissionMode: session?.permissionMode ?? permissionMode, agentType: session?.agentType ?? agentType, sessionId: session?.id ?? null, projectId, branch, target: sessionTarget, targetLabel: sessionTargetLabel, openSchedule: onOpenSchedule, openTask: onOpenTask }}>
                <div
                  className="space-y-1 outline-none"
                  ref={messagesRef}
                  tabIndex={-1}
                  onKeyDown={onMarkerKeyDown}
                >
                  {session?.lifecycleState === "activation_uncertain" && (
                    // Crash-recovered uncertain first send (design §5.2): the
                    // adopt-time toast only covers the immediate response, so
                    // reopening the session must re-surface the warning — and
                    // it must persist, not auto-dismiss.
                    <div className="flex items-start gap-2 p-3 mb-2 rounded-lg border border-amber-500/40 bg-amber-500/10 text-sm text-amber-700 dark:text-amber-400">
                      <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
                      <span>
                        First message delivery could not be confirmed for this session.
                        Check whether the agent actually responded before resending — a resend may duplicate the task.
                      </span>
                    </div>
                  )}
                  {hasEarlierHistory && (
                    <div className="flex justify-center pb-3" data-load-earlier-turns>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={isLoadingEarlier}
                        onClick={() => void loadEarlierHistory()}
                      >
                        {isLoadingEarlier ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ChevronDown className="h-3.5 w-3.5 rotate-180" />}
                        Load earlier turns
                      </Button>
                    </div>
                  )}
                  {messages.map((msg, index) =>
                    msg?.type === "turn_end" ? (
                      <TurnEndDivider
                        key={messageEntryIndices[index] ?? index}
                        durationMs={msg.durationMs}
                        outcome={msg.outcome}
                        emphasis={index === lastTurnEndIndex ? "normal" : "subtle"}
                        agentType={agentType}
                        currentAgentName={currentAgentName}
                        alternateProviders={alternateBranchProviders}
                        onBranch={(t) => handleBranch(t, messageEntryIndices[index] ?? index)}
                        disabled={isBranching}
                        showFinalize={index === lastTurnEndIndex && reviewerRun?.status === "discussing"}
                        finalizeBusy={isFinalizing}
                        onFinalize={handleFinalize}
                        sendBack={sendBackTargetId && (messageEntryIndices[index] ?? index) > sendBackBranchPoint ? {
                          available: session?.branchedFromAvailable !== false,
                          quoted: session ? sendBackQuotes.some((q) =>
                            q.key === sendBackQuoteKey(session.id, messageEntryIndices[index] ?? index)) : false,
                          onSend: () => handleSendBack(messageEntryIndices[index] ?? index, index),
                        } : undefined}
                      />
                    ) : (
                      <div
                        key={messageEntryIndices[index] ?? index}
                        data-message-idx={index}
                        data-entry-index={messageEntryIndices[index] ?? index}
                        {...(msg.type === "user" ? { "data-user-msg-idx": index } : {})}
                        className="scroll-mt-2"
                      >
                        <RevealEntryScope entryIndex={messageEntryIndices[index] ?? index}>
                          {activeReveal?.fallback && activeReveal.entryIndex === (messageEntryIndices[index] ?? index) && (
                            <RevealFallbackPanel message={msg} query={activeReveal.query} />
                          )}
                          <AgentMessageItem
                            message={msg}
                            messageIndex={index}
                            entryIndex={messageEntryIndices[index] ?? index}
                            streaming={
                              msg.type === "assistant" && turnInFlight && index === messages.length - 1
                            }
                          />
                        </RevealEntryScope>
                      </div>
                    )
                  )}
                  {isLoading && !isCachePreview && (
                    <div className="flex items-center gap-2 py-4 text-muted-foreground">
                      <Loader className="h-4 w-4" />
                      <span className="text-sm">Connecting to agent...</span>
                    </div>
                  )}
                </div>
              </AgentConversationContext.Provider>
              </RevealContext.Provider>
            )}
          </ConversationContent>
          <ConversationScrollButton />
          <ConversationRevealController
            request={revealRequest}
            requestedSessionId={sessionId ?? null}
            loadedSessionId={session?.id ?? null}
            ready={isInitialized && !isLoading && !isCachePreview}
            entryIndices={messageEntryIndices}
            revealEntry={revealEntry ?? noRevealEntry}
            contentRef={messagesRef}
            onActiveChange={setActiveReveal}
          />
          <ConversationAnchorHold
            messageCount={messages.length}
            turnInFlight={turnInFlight}
            sessionId={session?.id ?? null}
            firstEntryKey={messages.length > 0 ? (messageEntryIndices[0] ?? 0) : null}
          />
        </Conversation>
        <UserInputMarkers messages={messages} contentRef={messagesRef} />
        <EarlierTurnsPill
          contentRef={messagesRef}
          messageCount={messages.length}
          hasEarlierHistory={hasEarlierHistory}
          isLoading={isLoadingEarlier}
          onLoad={() => void loadEarlierHistory()}
        />
        <QuotePopover containerRef={messagesRef} onQuote={handleQuote} />
      </div>

      {/* Input area */}
      {/* Horizontal box mirrors the message list so the composer and the
          background-task bar line up with the turn-end dividers: the scroller
          carries an inline `scrollbar-gutter: stable both-edges` (set by
          use-stick-to-bottom, not overridable from a class), reserving the
          edge scrollbar's width (--edge-scrollbar-size: 14px, 0 with macOS
          overlay bars) on each side, then the same 1200px-capped, p-4
          content box. */}
      <div className="flex-shrink-0 py-3 px-[var(--edge-scrollbar-size)]">
      <div className="mx-auto w-full max-w-[1200px] px-4">
        {/* Above the composer, not on the turn_end divider: when a parked
            completion holds the turn open there IS no divider, which is
            exactly the case this needs to explain. */}
        <BackgroundTasksBar
          sessionId={activeSessionId}
          tasks={backgroundTasks.tasks}
          turnParked={backgroundTasks.turnParked}
          parkDeadlineAt={backgroundTasks.parkDeadlineAt}
          canStopTasks={backgroundTasks.canStopTasks}
          agentWorking={status === "running"}
        />
        {/* Next to the composer, not in the scroller: on an empty session
            the scroller's centred "Start a conversation" placeholder would
            leave it floating mid-panel, far from the send that caused it. */}
        {/* Over a centred placeholder the bar floats instead of taking
            height, so the placeholder doesn't shift up when it appears. With
            a transcript it stays in flow and never covers the last message. */}
        {error && (
          <div className={cn(errorFloats && "relative h-0")}>
            <div
              className={cn(
                "flex items-center gap-2 p-3 mb-2 bg-red-500/10 rounded-lg text-red-500 text-sm",
                errorFloats && "absolute inset-x-0 bottom-0 z-10",
              )}
            >
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span className="min-w-0 break-words">{error}</span>
            </div>
          </div>
        )}
        <PromptInput
          onSubmit={handleSubmit}
          maxFileSize={MAX_ATTACHMENT_BYTES}
          onError={handleAttachmentError}
          // The bytes were already read when each file was picked; re-reading
          // them here would put the post-send wait back.
          skipAttachmentConversion
          className="w-full"
        >
          {/* Attachment thumbnails/chips — only rendered when files are attached */}
          <AttachmentHeader uploads={uploads} workspaceKey={`${projectId}::${branch}`} apiRef={attachmentListRef} />
          <div className="relative flex w-full flex-col">
            {/* One shared chip row; collapses when no chip renders. */}
            <div className="flex flex-wrap items-center gap-1.5 pl-12 pr-2 pt-1.5 pb-0.5 empty:hidden">
              <SendBackQuoteChips
                quotes={displayedSendBackQuotes}
                onChange={updateSendBackQuote}
                onRemove={removeSendBackQuote}
                onUnwrap={(key) => {
                  const quote = displayedSendBackQuotes.find((q) => q.key === key);
                  if (!quote) return;
                  setInput(unwrapQuoteIntoInput(input, quote));
                  removeSendBackQuote(key);
                }}
              />
              {remoteGrantsEnabled && (
                <RemoteAccessChips
                  granted={remoteGrants.granted}
                  onRevoke={(server) => remoteGrants.toggle(server, false)}
                />
              )}
              <SelectedTaskChips tasks={selectedTasks} onRemove={(task) => toggleSelectedTask(task, false)} />
              <ReferencedProjectChips projects={referencedProjects} onRemove={(p) => toggleReferencedProject(p, false)} />
            </div>
            {/* Translate badge row — only when enabled */}
            {translateEnabled && (
              <div className="flex items-center pl-12 pr-2 pt-1.5 pb-0.5">
                <button
                  type="button"
                  onClick={() => setTranslateEnabled(false)}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-blue-500/10 text-blue-600 dark:text-blue-400 px-2.5 py-0.5 text-xs font-medium hover:bg-blue-500/20 transition-colors"
                >
                  {isTranslating ? <Loader2 className="size-3 animate-spin" /> : <Languages className="size-3" />}
                  Translate
                  <X className="size-3" />
                </button>
              </div>
            )}
            {/* Schedule / Task badge row — only while armed; one-shot, cleared on send */}
            {activeIntent && (
              <div className="flex items-center pl-12 pr-2 pt-1.5 pb-0.5">
                <button
                  type="button"
                  onClick={() => setArmedIntent(null)}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-blue-500/10 text-blue-600 dark:text-blue-400 px-2.5 py-0.5 text-xs font-medium hover:bg-blue-500/20 transition-colors"
                >
                  {scheduleArmed ? <CalendarClock className="size-3" /> : <ListPlus className="size-3" />}
                  {scheduleArmed ? "Schedule" : "Add task"}
                  <X className="size-3" />
                </button>
              </div>
            )}
            {/* Input row: [+ button] [textarea] [submit button] */}
            <div className="flex w-full items-center">
              <PromptInputActionMenu>
                <PromptInputActionMenuTrigger className="ml-1" />

                <PromptInputActionMenuContent>
                  <PromptInputActionAddAttachments label="Add files" />
                  {remoteGrantsEnabled && (
                    <RemoteAccessMenuItem
                      granted={remoteGrants.granted}
                      onToggle={remoteGrants.toggle}
                      sourceRemoteId={sourceRemoteId}
                    />
                  )}
                  {/* Toggles: a fixed label with a check while armed; picking it again disarms. */}
                  <PromptInputActionMenuItem
                    role="menuitemcheckbox"
                    aria-checked={scheduleArmed}
                    onSelect={() => toggleIntent("schedule")}
                  >
                    <CalendarClock className="mr-2 size-4" />
                    Schedule
                    {scheduleArmed && <Check className="ml-auto size-4" />}
                  </PromptInputActionMenuItem>
                  <PromptInputActionMenuItem
                    role="menuitemcheckbox"
                    aria-checked={taskArmed}
                    onSelect={() => toggleIntent("task")}
                  >
                    <ListPlus className="mr-2 size-4" />
                    Add task
                    {taskArmed && <Check className="ml-auto size-4" />}
                  </PromptInputActionMenuItem>
                  <SelectTaskMenuItem
                    projectId={projectId}
                    selected={selectedTasks}
                    onToggle={toggleSelectedTask}
                  />
                  <ReferenceProjectMenuItem
                    projectId={projectId}
                    sessionId={session?.id ?? null}
                    selected={referencedProjects}
                    onToggle={toggleReferencedProject}
                    grantedServerIds={remoteGrants.selectedIds ?? EMPTY_IDS}
                    crossRemoteEnabled={remoteGrantsEnabled}
                  />
                  <PromptInputActionMenuItem
                    onSelect={() => {
                      setTranslateEnabled(!translateEnabled);
                    }}
                  >
                    <Languages className="mr-2 size-4" />
                    {translateEnabled ? "Disable translation" : "Translate"}
                  </PromptInputActionMenuItem>
                </PromptInputActionMenuContent>
              </PromptInputActionMenu>
              <div ref={textareaWrapperRef} className="contents">
                <PromptInputTextarea
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onPasteText={handlePasteText}
                  onKeyDown={inputHistory.handleKeyDown}
                  placeholder={
                    scheduleArmed
                      ? session
                        ? "Send to turn this session's work into a schedule. You can add requirements and when it should run"
                        : "What should run, and how often? e.g. every weekday at 9am, run the tests and report failures"
                      : taskArmed
                        ? session
                          ? "Send to record follow-up work from this session as a task. You can say what to include"
                          : "What should be recorded as a task for later?"
                      : session
                        ? "Ask the agent to help with your code..."
                        : "Type your first message to start..."
                  }
                  className="pr-12"
                  style={{ fontSize: "var(--conv-font-size, 14px)" }}
                />
              </div>
              {/* Wrapper height = one textarea line (1lh must match the
                  textarea's font classes; 1.5rem = its py-3): centered on a
                  single line, hugs the last line when multiline */}
              <div
                className="pointer-events-none absolute bottom-0 right-2 flex items-center text-base md:text-sm"
                style={{
                  fontSize: "var(--conv-font-size, 14px)",
                  height: "calc(1lh + 1.5rem)",
                }}
              >
                <PromptInputSubmit
                  className="pointer-events-auto"
                  disabled={(!input.trim() && !(activeIntent && session) && !displayedSendBackQuotes.some((q) => q.text.trim()) && !isLoading) || isTranslating || isSubmitting || uploads.pending || awaitingDefaultAgent}
                  status={isSubmitting || isTranslating || uploads.pending ? "submitted" : isLoading ? "streaming" : "ready"}
                />
              </div>
            </div>
          </div>
        </PromptInput>
      </div>
      </div>

      {/* Resident-limit eviction confirm — answers the suspended ensureSession
          in use-agent-session. Any dismissal (Cancel, Escape, overlay click)
          must resolve(false), otherwise the send stays stuck loading. */}
      <AlertDialog
        open={residentLimitPrompt !== null}
        onOpenChange={(open) => {
          if (!open) residentLimitPrompt?.resolve(false);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Agent process limit reached</AlertDialogTitle>
            <AlertDialogDescription>
              All {residentLimitPrompt?.maxResidentAgentProcesses} resident
              agent processes for this workspace branch are running. Starting a
              new conversation will stop the least recently active running
              session in this branch.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => residentLimitPrompt?.resolve(true)}>
              Stop &amp; start new
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
});
