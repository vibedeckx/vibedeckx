'use client';
import { useState, useEffect, useRef, useCallback, useMemo, useTransition, useSyncExternalStore } from 'react';
import { MAIN_CHAT_SHORTCUT_CODE, comboShortcutHint, isMacPlatform, matchComboShortcut, matchContentSearchShortcut } from '@/lib/tab-shortcuts';
import { ProjectInfoView } from '@/components/project/project-info-view';
import { ProjectChatWorkbench } from '@/components/project-chat';
import { useProjects } from '@/hooks/use-projects';
import { useProjectJump } from '@/hooks/use-project-jump';
import { useWorktrees } from '@/hooks/use-worktrees';
import {
  effectiveTarget,
  useMergeStatus,
  useMergeStatusAutoRefresh,
} from '@/hooks/use-merge-status';
import { useTasks } from '@/hooks/use-tasks';
import { useSchedules } from '@/hooks/use-schedules';
import { useProjectActivityActions } from '@/hooks/use-project-activity-actions';
import { useProjectChatContextNavigation } from '@/hooks/use-project-chat-context-navigation';
import { SchedulesView } from '@/components/schedule';
import { useBranchActivity } from '@/hooks/use-branch-activity';
import { Button } from '@/components/ui/button';
import { AlertTriangle, PanelLeftClose, PanelLeftOpen, Plus, Search } from 'lucide-react';
import { useAppConfig } from '@/hooks/use-app-config';
import { DiscordButton } from '@/components/layout/discord-button';
import { DocsButton } from '@/components/layout/docs-button';
import { CreateProjectDialog } from '@/components/project/create-project-dialog';
import { SettingsView } from '@/components/settings/settings-view';
import { RemoteServersSettings } from '@/components/settings/remote-servers-settings';
import { CreateWorktreeDialog } from '@/components/project/create-worktree-dialog';
import { WorkspaceMissingOnRemoteDialog, type WorkspaceMissingOnRemote } from '@/components/project/workspace-missing-on-remote-dialog';
import { DeleteWorktreeDialog } from '@/components/project/delete-worktree-dialog';
import { UserMenu } from '@/components/auth/user-menu';
import { Logo } from '@/components/brand/logo';
import { RightPanel, type FileOpenRequest } from '@/components/right-panel';
import { AgentConversation, AgentConversationHandle } from '@/components/agent';
import { PreparingReviewView } from '@/components/agent/preparing-review-view';
import { usePreparingReviews } from '@/hooks/use-preparing-reviews';
import { mergePreparingRows, preparingReviewTitle, resolvePreparingSwitch } from '@/hooks/preparing-reviews';
import type { AgentSession } from '@/hooks/use-agent-session';
import { ProjectRemotesProvider } from '@/hooks/project-remotes-context';
import { MainConversation, type MainConversationHandle } from '@/components/conversation';
import { ResizablePanelGroup, ResizablePanel, ResizableHandle } from '@/components/ui/resizable';
import type { ImperativePanelHandle } from 'react-resizable-panels';
import { AppSidebar, PageHeader, type ActiveView } from '@/components/layout';
import { TasksView, type TasksOpenRequest } from '@/components/task';
import { TaskDetailDialog } from '@/components/task/task-detail-dialog';
import { requestProposalCardFocus } from '@/lib/proposal-card-focus';
import { api, type Task, type Worktree, type SearchResultWorkspace, type SearchResultSession } from '@/lib/api';
import { QuickSwitcher } from '@/components/search/quick-switcher';
import { ContentSearchDialog, type ContentSearchOpenTarget } from '@/components/search/content-search-dialog';
import { clearReveal, requestReveal } from '@/lib/session-reveal';
import { touchRecentSessionOpen, touchSessionStarted, updateCachedSessionTitle } from '@/lib/quick-switcher-cache';
import { toast } from 'sonner';
import { useGlobalEvents } from '@/hooks/use-global-events';
import { useCompletionNotifications } from '@/hooks/use-completion-notifications';
import { useResidentSessions, residentSeedForStartedSession, type ResidentSidebarSession } from '@/hooks/use-resident-sessions';
import { CompletionNotificationsMenu } from '@/components/layout/completion-notifications-menu';
import { KeyboardShortcutsOverlay } from '@/components/layout/keyboard-shortcuts-overlay';
import { FocusRegionProvider } from '@/components/locate/focus-region';
import { LocateProvider } from '@/components/locate/locate-context';
import { NotificationInboxProvider } from '@/hooks/notification-inbox-context';
import { ConnectionStatusIndicator } from '@/components/layout/connection-status-indicator';
import { useUrlState } from '@/hooks/use-url-state';
import { buildUrl } from '@/lib/url-state';
import { rememberSessionUrlAlias, sessionUrlParam } from '@/lib/session-url-alias';
import { useWorkspaceSelection } from '@/hooks/use-workspace-selection';
import { saveLastLocation, settleRestoredLocation } from '@/lib/last-location';
import {
  toBranchKey,
  computeWorkspaceStatuses,
} from '@/lib/workspace-status';
import {
  addPlaceholder,
  usePlaceholderWorkspaces,
  workspaceKey,
} from '@/lib/placeholder-workspaces';
import { directSubtasks } from '@/lib/selected-tasks';
import type { TaskSessionRequest } from '@/components/agent/agent-conversation';
import {
  selectionForProjectSwitch,
  workspacePlacement,
  type PendingWorkspaceNavigation,
} from '@/lib/pending-navigation';

export type { WorkspaceStatus } from '@/lib/workspace-status';

const noopSubscribe = () => () => {};

export default function Home() {
  const { projectId: urlProject, tab: urlTab, branch: urlBranch, threadId: urlThreadId } = useUrlState();
  const { config } = useAppConfig();

  // The workspace selection (branch + optionally pinned session) and its URL
  // reading — including `?session=` aliases still resolving on the server —
  // live in useWorkspaceSelection.
  const { selection, setSelection, aliasPending: sessionAliasPending, pendingAlias: pendingSessionAlias } = useWorkspaceSelection(urlProject, urlBranch);
  const selectedBranch = selection.branch;
  const urlSessionId = selection.sessionId;
  // Workspace navigation: a branch change never carries a session pin.
  const selectWorkspace = useCallback((branch: string | null) => {
    setSelection({ branch, sessionId: null });
    setViewingPreparingRun(null);
  }, [setSelection]);
  // Pin/unpin a session within the current workspace (session picker, New
  // Conversation, commander auto-surface). The URL itself is written by the
  // URL-sync effect below.
  const setSessionUrlParam = useCallback((sessionId: string | null) => {
    setSelection((prev) => (prev.sessionId === sessionId ? prev : { ...prev, sessionId }));
  }, [setSelection]);
  const [residentSessionSeed, setResidentSessionSeed] = useState<ResidentSidebarSession | null>(null);
  // A shell asked for on a named machine (from a delete that machine refused).
  // Carried as a nonce so asking twice opens a second terminal.
  const [terminalRequest, setTerminalRequest] = useState<{ targetId: string; nonce: number } | null>(null);
  // A repo file asked for from outside the workspace view (a Task description
  // link). Carries its branch: the panel holds it until that workspace is the
  // selected one, so it never opens in the workspace being left.
  const [fileOpenRequest, setFileOpenRequest] = useState<FileOpenRequest | null>(null);
  // Workspace the create dialog opens on when it is repairing one some machine
  // never got, rather than starting a new one. The whole row is kept, not just
  // the branch: its per-machine state is what tells the dialog where to create.
  const [recreateWorkspace, setRecreateWorkspace] = useState<Worktree | undefined>(undefined);
  // Machines the management dialog opens with ticked, when the entry point
  // means specific ones ("create it on the current remote"); undefined =
  // everything that lacks the workspace.
  const [recreateSelection, setRecreateSelection] = useState<string[] | undefined>(undefined);
  // A workspace row clicked while the current remote does not have it: the
  // soft prompt's subject, or null when none is up.
  const [missingOnRemote, setMissingOnRemote] = useState<WorkspaceMissingOnRemote | null>(null);
  // The stand-in view for a review whose reviewer is still preparing, opened
  // from its sidebar row or the source conversation's banner. Identity only:
  // everything shown derives from the preparing-review store, and any other
  // navigation clears it. While set, the agent conversation is suspended and
  // hidden — the pending reviewer cannot be loaded, and a null session id
  // would load the branch's latest session instead.
  const [viewingPreparingRun, setViewingPreparingRun] = useState<{ projectId: string; runId: string } | null>(null);

  // Redirect legacy ?project= URLs to new path format
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.has('project')) {
      const url = buildUrl({ projectId: urlProject, tab: urlTab, branch: urlBranch, threadId: urlThreadId });
      window.history.replaceState(null, '', url);
    }
  }, []);

  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [createWorktreeDialogOpen, setCreateWorktreeDialogOpen] = useState(false);
  const [deleteWorktreeDialogOpen, setDeleteWorktreeDialogOpen] = useState(false);
  const [worktreeToDelete, setWorktreeToDelete] = useState<Worktree | null>(null);
  const [activeView, setActiveView] = useState<ActiveView>(urlTab);
  const [selectedProjectChatThreadId, setSelectedProjectChatThreadId] = useState<string | null>(urlThreadId);
  const [activateAgentTabNonce, setActivateAgentTabNonce] = useState(0);
  const [diffCompareNonce, setDiffCompareNonce] = useState(0);
  // True while a cross-project session jump is still resolving: the project has
  // switched but its worktrees haven't loaded, so selectedBranch is null and the
  // activateAgentTabNonce bump hasn't landed yet. RightPanel uses this to pin the
  // Agent tab across that window instead of briefly showing the new project's
  // persisted tab (e.g. Executors). Cleared the moment the pending selection is
  // consumed (see selectBranchSession and the worktrees-loaded effect).
  const [sessionNavPending, setSessionNavPending] = useState(false);
  // Branch-only sibling of sessionNavPending: suspends the agent session hook
  // across the same cross-project window but does NOT pin the Agent tab
  // (branch-only jumps keep the target workspace's persisted tab). Without it
  // a workspace jump auto-starts at (newProject, branch=null) and loads /
  // previews main's latest session before the target branch lands.
  const [branchNavPending, setBranchNavPending] = useState(false);
  const agentRef = useRef<AgentConversationHandle>(null);
  // The project id we last reset the branch for. State (not a ref) so the
  // render-time reset below is concurrent-safe.
  const [branchResetProjectId, setBranchResetProjectId] = useState<string | undefined>(undefined);
  const [branchResetRouteProject, setBranchResetRouteProject] = useState<string | null>(urlProject);
  const [startingTask, startTaskTransition] = useTransition();

  const {
    projects,
    currentProject,
    loading: projectsLoading,
    addProject,
    createProject,
    updateProject,
    deleteProject,
    selectProject,
    syncProjects,
    dismissProjectRemoved,
    routeProjectPending,
    routeProjectNotFound,
    routeProjectLoadFailed,
  } = useProjects(urlProject);
  const { beginJump, cancelPendingJump, findProject } = useProjectJump(projects, syncProjects);

  // Leave a project that is gone (deleted here, or "Project not found") for
  // another one's info page, or the empty state when none is left.
  const leaveToProject = (fallback: (typeof projects)[number] | undefined) => {
    cancelPendingJump();
    if (fallback) {
      selectProject(fallback);
    } else {
      dismissProjectRemoved();
    }
    window.history.replaceState(
      null,
      "",
      fallback ? buildUrl({ projectId: fallback.id, tab: "project-info" }) : "/",
    );
    window.dispatchEvent(new PopStateEvent("popstate"));
    setActiveView("project-info");
    setSelectedProjectChatThreadId(null);
  };

  // A cross-project jump (quick switcher, notification click) stages the
  // workspace — branch + optional session — it is navigating to here, tagged
  // with the project it belongs to. The render-phase switch below applies it
  // immediately; the worktrees-loaded effect then validates it against the new
  // project's real branch list. `undefined` = no pending navigation.
  const pendingWorkspaceRef = useRef<PendingWorkspaceNavigation | undefined>(undefined);

  // Re-point the selection the instant the project changes — DURING render,
  // not in an effect. An effect runs after this render commits and after child
  // effects fire, so children (file-ref index, rules, commands) would observe a
  // mismatched (newProject, oldBranch) pair for one render and query the new
  // project with the PREVIOUS project's branch — e.g. asking project "eve" for
  // its files on branch "dev3", which it doesn't have, yielding an empty list.
  // Skip the initial undefined→id load so a URL-restored branch survives.
  //
  // A staged jump lands its target here rather than null (see
  // selectionForProjectSwitch): the branch is known at staging time, so there
  // is no reason for every branch-scoped consumer to query main for the length
  // of the worktree fetch first. The worktrees-loaded effect below still
  // validates the target and falls back if it no longer exists.
  //
  // A project change driven by the URL itself (browser back/forward, the
  // Remote access menu's pushState) is not a switch to reset for: the
  // workspace selection was already read from that same history entry
  // (useWorkspaceSelection's popstate). useProjects passes through
  // `currentProject: null` while it restores the route's project, so wait for
  // that to settle rather than treating the null as a switch.
  const routeChangedSinceReset = urlProject !== branchResetRouteProject;
  if (!routeProjectPending && routeChangedSinceReset) setBranchResetRouteProject(urlProject);
  if (!routeProjectPending && currentProject?.id !== branchResetProjectId) {
    if (branchResetProjectId !== undefined && !routeChangedSinceReset) {
      const applied = selectionForProjectSwitch(pendingWorkspaceRef.current, currentProject?.id);
      setSelection(applied);
      // Same bump selectBranchSession makes: the panel's persisted tab for the
      // target workspace (often Executors) is read the moment the branch lands,
      // and a session jump must show Agent. Pinning via sessionNavPending no
      // longer covers this — with the branch non-null from this render on, the
      // pin's own release condition is already met.
      if (applied.sessionId) setActivateAgentTabNonce((nonce) => nonce + 1);
    }
    setBranchResetProjectId(currentProject?.id);
  }

  const { worktrees, loading: worktreesLoading, stale: worktreesStale, listWarning: worktreeListWarning, refetch: refetchWorktrees } = useWorktrees(
    currentProject?.id ?? null,
    selectedBranch,
    // Worktree lists are per-target: switching agent_mode must invalidate the
    // list (and its cache entry), or a cross-target jump gets validated
    // against the previous target's branches.
    currentProject?.agent_mode ?? null,
  );
  const {
    statuses: mergeStatuses,
    rootDirty: mergeRootDirty,
    defaultTarget: mergeDefaultTarget,
    repositoryLabel: mergeRepositoryLabel,
    repositoryServerId: mergeRepositoryServerId,
    setTarget: setMergeTarget,
    refetch: refetchMergeStatus,
  } = useMergeStatus(currentProject?.id ?? null, worktrees);
  const preparingReviews = usePreparingReviews(currentProject?.id ?? null, selectedBranch);
  const residentSessions = useResidentSessions(
    currentProject?.id ?? null,
    worktrees,
    residentSessionSeed,
    { sessionIds: preparingReviews.awaitedSessionIds, tick: preparingReviews.pollTick },
  );
  const aliveSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const rows of residentSessions.values()) for (const row of rows) ids.add(row.id);
    return ids;
  }, [residentSessions]);
  const sourceSessionTitle = useCallback((sessionId: string): string | null => {
    for (const rows of residentSessions.values()) {
      const row = rows.find((candidate) => candidate.id === sessionId);
      if (row) return row.title;
    }
    return null;
  }, [residentSessions]);
  // Sidebar rows: live sessions plus one placeholder per preparing review.
  const sidebarSessions = useMemo(
    () => mergePreparingRows(residentSessions, preparingReviews.entries, sourceSessionTitle),
    [residentSessions, preparingReviews.entries, sourceSessionTitle],
  );
  const showPreparingView = viewingPreparingRun !== null && viewingPreparingRun.projectId === currentProject?.id;
  const viewingPreparingEntry = showPreparingView
    ? preparingReviews.entries.find((entry) => entry.runId === viewingPreparingRun.runId)
    : undefined;
  const { tasks, loading: tasksLoading, createTask, updateTask, deleteTask, archive, unarchive, refetch: refetchTasks } = useTasks(currentProject?.id ?? null);

  const {
    schedules,
    loading: schedulesLoading,
    createSchedule,
    updateSchedule,
    deleteSchedule,
    runNow: runScheduleNow,
  } = useSchedules(currentProject?.id ?? null);
  const [selectedScheduleId, setSelectedScheduleId] = useState<string | null>(null);
  const [taskOpenRequest, setTaskOpenRequest] = useState<TasksOpenRequest | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [selectedScheduleRunId, setSelectedScheduleRunId] = useState<string | null>(null);
  const [scheduleCreateOpen, setScheduleCreateOpen] = useState(false);
  const [projectChatContextTask, setProjectChatContextTask] = useState<Task | null>(null);
  // Tasks page with the task's side panel open — the sidebar's task click, and
  // the detail dialogs' "Open in Tasks".
  const openTaskInTasks = useCallback((task: Task) => {
    setTaskOpenRequest({ kind: "task", taskId: task.id, status: task.status });
    setActiveView("tasks");
  }, [setActiveView]);

  const {
    activity: branchActivity,
    since: branchActivitySince,
    refetch: refetchBranchActivity,
    setOptimisticActivity,
  } = useBranchActivity(currentProject?.id ?? null);
  const mainChatRef = useRef<MainConversationHandle>(null);
  // Main Chat column collapse. The panel group's autoSaveId persists the
  // collapsed layout, and the library fires onCollapse/onExpand on mount, so
  // this state follows the restored layout rather than being stored separately.
  const mainChatPanelRef = useRef<ImperativePanelHandle>(null);
  const [mainChatCollapsed, setMainChatCollapsed] = useState(false);
  const toggleMainChat = useCallback(() => {
    const panel = mainChatPanelRef.current;
    if (!panel) return;
    if (panel.isCollapsed()) panel.expand();
    else panel.collapse();
  }, []);
  // Server snapshot (static export, no `navigator`) is false; re-read on the
  // client so hydration stays clean — same as the right panel's tooltips.
  const isMac = useSyncExternalStore(noopSubscribe, isMacPlatform, () => false);
  const mainChatToggleLabel = `${mainChatCollapsed ? 'Show' : 'Hide'} Main Chat`;

  // Placeholder set (per-workspace "user hit New Conversation, no DB session
  // yet") layered on top of the SSE-backed activity map. Without this
  // override, switching projects and back wipes the in-memory optimistic
  // "idle" — the snapshot refetch trusts the backend wholesale on a fresh
  // project, and the backend still sees the prior session as the latest
  // (completed/stopped), turning the dot green again. The placeholder set is
  // already persisted in localStorage so it survives project switches.
  const placeholderSet = usePlaceholderWorkspaces();
  const projectIdForKey = currentProject?.id ?? null;
  const agentModeForKey = currentProject?.agent_mode ?? null;
  const isPlaceholder = useCallback(
    (branch: string | null) => {
      if (!projectIdForKey) return false;
      return placeholderSet.has(workspaceKey(projectIdForKey, branch, agentModeForKey));
    },
    [placeholderSet, projectIdForKey, agentModeForKey],
  );
  // Epoch ms when the workspace was reset via New Conversation — used to order
  // the reset against a terminal `main-completed` orchestrator dot so the
  // green dot only survives a reset that predates it. See
  // `computeWorkspaceStatuses`.
  const placeholderSince = useCallback(
    (branch: string | null) => {
      if (!projectIdForKey) return undefined;
      return placeholderSet.get(workspaceKey(projectIdForKey, branch, agentModeForKey));
    },
    [placeholderSet, projectIdForKey, agentModeForKey],
  );
  const backendSince = useCallback(
    (branch: string | null) => branchActivitySince.get(toBranchKey(branch)),
    [branchActivitySince],
  );

  // Compute workspace statuses for all worktrees: SSE-backed activity, with
  // `isPlaceholder` forcing "idle" for branches in placeholder mode. The
  // existing `setOptimisticActivity` calls (send → working) still write
  // directly into the activity map for sub-50ms feedback on other transitions.
  // `timing` lets a reset that post-dates a `main-completed` keep its gray dot
  // across a project switch (the orchestrator overlay would otherwise win).
  const workspaceStatuses = useMemo(
    () =>
      computeWorkspaceStatuses(worktrees, branchActivity, isPlaceholder, {
        backendSince,
        placeholderSince,
      }),
    [worktrees, branchActivity, isPlaceholder, backendSince, placeholderSince]
  );

  // Keep sidebar merge badges live: refetch when an agent finishes a turn,
  // on window focus, when an executor for this project stops, and on a
  // visible-tab backstop poll (30s active / 60s idle).
  useMergeStatusAutoRefresh(refetchMergeStatus, workspaceStatuses, currentProject?.id ?? null);

  // Attention-milestone notification center, hydrated from the server inbox and
  // kept fresh by `notification:created` SSE. Feeds the top-right bell with a
  // read/unread list so background-project results are discoverable and one
  // click away.
  //
  // The hook takes the EXACT session on screen, not a `project:branch` key: a
  // milestone is auto-read only when the user is looking at its own session, so
  // a sibling session finishing on the same branch still raises the badge.
  //
  // Sourced from what AgentConversation actually RENDERS, not from
  // `urlSessionId`: opening a workspace without `?session=` still shows the
  // branch's auto-restored conversation, and treating that as "nothing visible"
  // would leave its own notifications stuck unread.
  //
  // Gated on the Agent tab being the one on screen: the conversation stays
  // rendered behind Executors/Diff/etc., where the user is not reading it — a
  // result that lands there must stay unread (and, on a reconnect catch-up,
  // still earn its cue).
  //
  // And gated on the conversation showing a finished state the session stream
  // delivered (`renderedResultAt`): a transcript frozen at "running", or a
  // cached one restored while offline, is not the result, so looking at it
  // must neither auto-read the milestone nor count as having seen it (the
  // reconnect catch-up would otherwise silence its cue).
  const [renderedSessionId, setRenderedSessionId] = useState<string | null>(null);
  const [renderedResultAt, setRenderedResultAt] = useState<number | null>(null);
  // The newest turn_end in that finished state, on the server clock — what a
  // turn's own milestone is compared against, so a browser clock running
  // behind the worker cannot keep the result on screen unread.
  const [renderedTurnEndAt, setRenderedTurnEndAt] = useState<number | null>(null);
  const [agentTabActive, setAgentTabActive] = useState(false);
  const notificationViewActive = activeView === 'workspace' && agentTabActive && renderedResultAt !== null;
  const activeNotificationSessionId = notificationViewActive ? renderedSessionId : null;
  const activeNotificationResultAt = notificationViewActive ? renderedResultAt : null;
  const activeNotificationTurnEndAt = notificationViewActive ? renderedTurnEndAt : null;
  const {
    notifications,
    unreadCount,
    markRead: markNotificationRead,
    markAllRead: markAllNotificationsRead,
    remove: removeNotification,
    clear: clearNotifications,
    markReviewRunRead,
  } = useCompletionNotifications(activeNotificationSessionId, activeNotificationResultAt, activeNotificationTurnEndAt);

  // Handed down by context rather than through AgentConversation ->
  // MainConversation: neither of those knows or cares about the inbox, and the
  // review panel is the only consumer.
  const notificationInbox = useMemo(
    () => ({ markReviewRunRead }),
    [markReviewRunRead],
  );

  // The project dashboard's Waiting tile. Derived from the bell's own state so
  // the two can never disagree — including the case that a server-side count
  // handles worst: reading a notification in the menu drops this immediately,
  // where the activity aggregate would not refetch at all.
  const projectWaitingCount = useMemo(
    () => notifications.filter((n) => n.project_id === currentProject?.id && n.read_at === null).length,
    [notifications, currentProject?.id],
  );

  // User just hit send → seed "working" into the activity map ahead of the
  // backend's branch:activity event (sub-50ms latency hide). The backend's
  // emit arrives shortly and is a no-op transition (same value).
  const handleStatusChange = useCallback(() => {
    setOptimisticActivity(selectedBranch, "working");
  }, [selectedBranch, setOptimisticActivity]);

  // Task panel refresh — sidebar dot is driven by useBranchActivity directly,
  // so this handler no longer has any branch-activity side effect.
  const handleTaskCompleted = useCallback(() => {
    refetchTasks();
  }, [refetchTasks]);

  // Select a specific session in the given branch. Shared by the sidebar
  // resident-session click and the completion-notification click-through.
  const selectBranchSession = useCallback((branch: string | null, sessionId: string) => {
    setSelection({ branch, sessionId });
    setViewingPreparingRun(null);
    setActivateAgentTabNonce((nonce) => nonce + 1);
    // Selection resolved — end any pending-nav Agent-tab pin (the nonce bump
    // above now owns keeping the Agent tab active).
    setSessionNavPending(false);
    // The session being opened counts as recent from this moment (VS Code
    // MRU-by-open), even if no activity ever bumps it server-side. Id-only:
    // callers holding a full search row (quick switcher) touch it themselves.
    touchRecentSessionOpen(sessionId);
  }, [setSelection]);

  // Open a repo file in the given workspace's Files tab, from outside the
  // workspace view (Task description links).
  const fileOpenNonceRef = useRef(0);
  const openFileInWorkspace = useCallback((branch: string | null, path: string, line: number | null) => {
    setActiveView('workspace');
    selectWorkspace(branch);
    setFileOpenRequest({ branch, path, line, nonce: ++fileOpenNonceRef.current });
  }, [selectWorkspace]);

  // Open the stand-in view for a preparing review. The row's id is a pending
  // reviewer that no session read can resolve yet, so it must never reach the
  // agent-session hook: the selection keeps sessionId null and the hook is
  // suspended for as long as this view is up.
  const openPreparingReview = useCallback((projectId: string, runId: string, branch: string | null) => {
    setViewingPreparingRun({ projectId, runId });
    setSelection({ branch, sessionId: null });
    setActivateAgentTabNonce((nonce) => nonce + 1);
    setSessionNavPending(false);
    setActiveView('workspace');
  }, [setSelection]);

  const handleResidentSessionSelect = useCallback((resident: ResidentSidebarSession) => {
    cancelPendingJump();
    if (resident.kind === 'preparing-review' && resident.runId) {
      openPreparingReview(resident.projectId, resident.runId, resident.branch);
      return;
    }
    selectBranchSession(resident.branch, resident.id);
    setActiveView('workspace');
  }, [cancelPendingJump, selectBranchSession, openPreparingReview]);

  const handleViewPreparingReview = useCallback((runId: string) => {
    const entry = preparingReviews.entries.find((candidate) => candidate.runId === runId);
    if (entry) openPreparingReview(entry.projectId, entry.runId, entry.branch);
  }, [preparingReviews.entries, openPreparingReview]);

  // A reviewer that /alive lists has a session of its own from now on, so its
  // placeholder is retired permanently — otherwise the grey row would return
  // the moment that process exits or the resident pool hibernates it, while
  // the run is still active.
  const markReviewersAppeared = preparingReviews.markAppeared;
  useEffect(() => {
    markReviewersAppeared(aliveSessionIds);
  }, [aliveSessionIds, markReviewersAppeared]);

  // Hand over to the real reviewer conversation once it can actually be
  // opened: the run left `preparing` AND `/alive` lists the reviewer (a
  // `waiting_reviewer` frame alone can precede the remote mapping). Only
  // while the user is still on this view — a switch elsewhere cleared it.
  useEffect(() => {
    if (!viewingPreparingRun) return;
    if (viewingPreparingRun.projectId !== currentProject?.id) {
      setViewingPreparingRun(null);
      return;
    }
    const decision = resolvePreparingSwitch(viewingPreparingEntry, aliveSessionIds);
    if (decision.kind === 'switch') selectBranchSession(decision.branch, decision.sessionId);
  }, [viewingPreparingRun, viewingPreparingEntry, aliveSessionIds, currentProject?.id, selectBranchSession]);

  const handleSessionStarted = useCallback((startedSession: AgentSession) => {
    refetchBranchActivity();
    // Full-row MRU touch: the quick switcher's instant first frame renders
    // from a cached snapshot that predates this session; without a full copy
    // the overlay can't show it, so it would pop in when the first
    // /api/search lands — shifting rows under the cmdk highlight. Before the
    // processAlive gate: opening counts as recent regardless of process state.
    const startedProject = projects.find((p) => p.id === startedSession.projectId);
    touchSessionStarted({
      sessionId: startedSession.id,
      projectId: startedSession.projectId,
      projectName: startedProject?.name ?? '',
      targetId: startedProject?.agent_mode ?? '',
      branch: startedSession.branch,
    });
    // Sidebar rows mean "holds a process" — the gate and the row shape live in
    // residentSeedForStartedSession, next to the hook that consumes them.
    const seed = residentSeedForStartedSession(startedSession);
    if (seed) setResidentSessionSeed(seed);
  }, [refetchBranchActivity, projects]);

  const handleSessionTitleUpdated = useCallback((sessionId: string, title: string) => {
    // Per-session WS path: also write the title into the quick-switcher
    // caches. The global `session:title` SSE listener (QuickSwitcher) is the
    // primary channel, but WS can deliver while the shared SSE stream is
    // stale — and the write-through is idempotent.
    if (title.trim()) updateCachedSessionTitle(sessionId, title.trim());
    // The sidebar row is deliberately NOT re-seeded from here. `useResidentSessions`
    // owns the row title through the global `session:title` SSE channel, which
    // updates it in place; re-seeding instead re-published the *start*
    // snapshot (`status: 'running'`, `processAlive: true`). Title generation
    // takes ~1-2s, so hitting Stop right after the first message let that
    // stale seed land after the session's process-death event had already
    // dropped the row — re-inserting it as running, blue and pulsing, forever.
  }, []);

  // New Conversation seeds "idle" so the dot turns gray immediately. The
  // backend doesn't emit anything when the user clicks New Conv (no DB
  // session is created until the first message), so this optimistic seed
  // is the only signal until the first send.
  const handleNewConversation = useCallback(() => {
    setOptimisticActivity(selectedBranch, "idle");
  }, [selectedBranch, setOptimisticActivity]);

  // task:* events drive the Tasks panel. Session-status / -finished /
  // -taskCompleted SSE events are no longer consumed here — useBranchActivity
  // owns the workspace dot, and the only task auto-mutation
  // (auto-mark-done-on-success) emits task:updated downstream.
  const handleGlobalTaskChanged = useCallback(() => {
    refetchTasks();
  }, [refetchTasks]);

  useGlobalEvents(currentProject?.id ?? null, {
    onTaskChanged: handleGlobalTaskChanged,
  });

  const handleStartTask = useCallback((task: Task) => {
    startTaskTransition(async () => {
      await agentRef.current?.submitMessage(task.description ?? task.title);
    });
  }, []);

  // Tasks page "Start session ▾": a new conversation in the picked workspace
  // with the task already picked in its composer. Marking the workspace a
  // placeholder first makes it open empty instead of loading (and flashing)
  // its latest session; AgentConversation applies the chip once it is there.
  const [taskSessionRequest, setTaskSessionRequest] = useState<TaskSessionRequest | null>(null);
  const handleStartTaskSession = useCallback((task: Task, branch: string | null) => {
    if (!currentProject) return;
    addPlaceholder(workspaceKey(currentProject.id, branch, currentProject.agent_mode));
    setTaskSessionRequest({
      projectId: currentProject.id,
      branch,
      tasks: [{ ...task, subtasks: directSubtasks(tasks, task.id) }],
      nonce: Date.now(),
    });
    setActiveView('workspace');
    selectWorkspace(branch);
    setActivateAgentTabNonce((nonce) => nonce + 1);
  }, [currentProject, tasks, selectWorkspace]);

  const handleResetTask = useCallback((taskId: string) => {
    // Unassigning a task is metadata-only — agent_sessions stays put, so
    // there's no branch-activity transition to seed here.
    updateTask(taskId, { assigned_branch: null });
  }, [updateTask]);

  // Auto-select first worktree if current selection is not in the list
  useEffect(() => {
    const pending = pendingWorkspaceRef.current;
    // A staged target whose project is no longer the current one was
    // superseded — by a sidebar project click, or by a later jump. Retire it
    // here, before anything else: leaving it parked would let its project
    // becoming current again (minutes later, by any route) replay a target the
    // user has long since navigated away from. Its pins go with it — nothing
    // will complete this navigation, and the pin safety net below never fires
    // while the branch is null, which the root workspace's is.
    //
    // Deliberately ahead of the worktree guards: this decision is about which
    // project is current, and needs no branch list at all.
    if (pending !== undefined && pending.projectId !== currentProject?.id) {
      pendingWorkspaceRef.current = undefined;
      setSessionNavPending(false);
      setBranchNavPending(false);
    }
    // A cache-seeded list (stale=false, fetch still revalidating) is good
    // enough to APPLY a pending selection — that is what makes a jump into a
    // previously-visited project instant. It is NOT good enough to DROP one:
    // the target branch may have been created after the cache was written, so
    // a miss is only authoritative once the fresh fetch settles (loading
    // false). The fallback auto-select stays fresh-list-only too.
    if (worktreesStale || worktrees.length === 0) return;
    // Honor a pending cross-project workspace selection before any fallback.
    if (pending !== undefined && pending.projectId === currentProject?.id) {
      const target = worktrees.find(w => w.branch === pending.branch);
      if (target && pending.checkPlacement) {
        // A quick-switcher workspace jump: finish it the way the sidebar row
        // click would, now that the new project's list is here to ask.
        pendingWorkspaceRef.current = undefined;
        setSessionNavPending(false);
        setBranchNavPending(false);
        const placement = workspacePlacement(target, currentProject?.agent_mode ?? '');
        if (placement.kind === 'absent') {
          setMissingOnRemote(placement.missing);
          return;
        }
        if (placement.kind === 'creating') {
          toast.info(`'${pending.branch}' is still being created on ${placement.machineName}`);
        }
        selectWorkspace(pending.branch);
        return;
      }
      if (target) {
        pendingWorkspaceRef.current = undefined;
        // Normally already applied by the render-phase switch, in which case
        // confirming it costs nothing but releasing the pins. Re-apply only if
        // something moved the selection since (a superseded jump, the fallback
        // below) so the staged target still wins.
        if (selectedBranch !== pending.branch || urlSessionId !== pending.sessionId) {
          if (pending.sessionId) {
            selectBranchSession(pending.branch, pending.sessionId);
          } else {
            selectWorkspace(pending.branch);
          }
        } else if (pending.sessionId) {
          // Skipping selectBranchSession also skips its MRU touch. The quick
          // switcher records its own (full-row) open, but a notification
          // deep-link has no other path to Recents.
          touchRecentSessionOpen(pending.sessionId);
        }
        // Lift the suspension in the SAME batch the target branch lands: the
        // agent hook's reset effect runs once per (branch, sessionId) change
        // and never re-runs on suspension lift alone, so clearing a render
        // later would permanently skip the target's warm cache preview.
        setBranchNavPending(false);
        // Both pins, unconditionally: skipping the re-apply above also skips
        // selectBranchSession's own clear, and a jump to the ROOT workspace
        // leaves selectedBranch null — so the pin's safety net never fires
        // either, and it would stay stuck forcing the Agent tab.
        setSessionNavPending(false);
        return;
      }
      if (worktreesLoading) return;
      // Target branch isn't in the freshly-loaded project. Release the pins,
      // since no selection will complete for this navigation, and undo the
      // optimistic apply here rather than falling through — the generic
      // fallback below would warn about the same missing branch a second time.
      pendingWorkspaceRef.current = undefined;
      setSessionNavPending(false);
      setBranchNavPending(false);
      toast.warning(`Workspace "${pending.branch ?? 'main'}" no longer exists`);
      selectWorkspace(worktrees[0].branch);
      return;
    }
    if (worktreesLoading) return;
    if (!worktrees.some(w => w.branch === selectedBranch)) {
      // The selected workspace vanished from the authoritative list (deleted
      // worktree, or a jump targeted a branch that's gone). Fall back to the
      // first workspace; a pinned session can't outlive its branch, so say so
      // instead of silently showing a different conversation.
      if (urlSessionId) {
        toast.warning(`Workspace "${selectedBranch ?? 'main'}" no longer exists`);
      }
      selectWorkspace(worktrees[0].branch);
    }
  }, [worktrees, worktreesLoading, worktreesStale, selectedBranch, urlSessionId, currentProject?.id, currentProject?.agent_mode, selectBranchSession, selectWorkspace]);

  // Safety net for the Agent-tab pin. sessionNavPending only exists to bridge
  // the window between a cross-project session jump and its target being
  // confirmed; the explicit clears above cover the happy paths, but
  // a superseding navigation (project/workspace switch, branch-only jump that
  // overwrites pendingWorkspaceRef) or an empty worktree list could otherwise
  // leave the pin stuck, permanently forcing the Agent tab and swallowing manual
  // tab clicks. Tie its lifetime to the invariant instead: once a branch has
  // resolved (non-null), or the target project has no worktrees to resolve
  // against, the pin's job is done. It never fires during the window we need
  // (selectedBranch is null and worktrees are still loading / non-empty then).
  useEffect(() => {
    if (!sessionNavPending && !branchNavPending) return;
    if (selectedBranch !== null || (!worktreesLoading && worktrees.length === 0)) {
      setSessionNavPending(false);
      setBranchNavPending(false);
    }
  }, [sessionNavPending, branchNavPending, selectedBranch, worktreesLoading, worktrees]);


  // Jump to the workspace a completion notification points at. Same project →
  // select the branch (and, when known, the exact completed session) directly;
  // different project → switch projects and let the auto-select effect honor
  // pendingWorkspaceRef once its worktrees load.
  const handleNavigateToWorkspace = useCallback(
    (projectId: string, branch: string | null, sessionId: string | null = null) => {
      const isCurrentJump = beginJump();
      if (projectId === currentProject?.id) {
        setActiveView('workspace');
        if (sessionId) {
          selectBranchSession(branch, sessionId);
        } else {
          selectWorkspace(branch);
        }
        return;
      }
      void findProject(projectId, isCurrentJump).then((target) => {
        if (!target) return;
        setActiveView('workspace');
        // Same cross-project Agent-tab pin as the quick switcher, but only when a
        // specific session is targeted (branch-only jumps keep their persisted
        // tab — they suspend the agent hook via branchNavPending instead).
        if (sessionId) setSessionNavPending(true);
        else setBranchNavPending(true);
        pendingWorkspaceRef.current = { projectId, branch, sessionId };
        selectProject(target);
      });
    },
    [beginJump, currentProject?.id, findProject, selectProject, selectBranchSession, selectWorkspace],
  );

  const [switcherOpen, setSwitcherOpen] = useState(false);
  // Session content search: `nonce` re-arms the dialog's open-time search.
  const [contentSearch, setContentSearch] = useState<{ open: boolean; query: string; nonce: number; fromSwitcher: boolean }>(
    { open: false, query: '', nonce: 0, fromSwitcher: false },
  );
  // Read in the callback, not a dependency: the handoff only needs to know
  // whether ⌘K is on screen at the moment content search opens.
  const switcherOpenRef = useRef(false);
  useEffect(() => { switcherOpenRef.current = switcherOpen; }, [switcherOpen]);
  const openContentSearch = useCallback((query: string) => {
    // Opening from ⌘K swaps one dialog for the other in the same commit; the
    // new backdrop must not fade in from clear, or the page flashes bright.
    const fromSwitcher = switcherOpenRef.current;
    setSwitcherOpen(false);
    setContentSearch((previous) => ({ open: true, query, nonce: previous.nonce + 1, fromSwitcher }));
  }, []);
  const hasProject = !!currentProject;

  // Cmd/Ctrl+K opens the quick switcher (same pattern as the sidebar's Cmd+B).
  // Cmd/Ctrl+Shift+O starts a new agent conversation — same as clicking the
  // New Conversation button. Workspace view only; also raises the Agent tab
  // so the action is visible when Diff/Terminal/Executors is in front.
  // ⌘⇧K / Ctrl+Shift+K opens session content search.
  // ⌃⇧M / Ctrl+Alt+M toggles the Main Chat column, like the header button
  // (same workspace-view gate as that button).
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (matchContentSearchShortcut(event)) {
        event.preventDefault();
        if (!event.repeat) openContentSearch('');
        return;
      }
      if (event.key === "k" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        setSwitcherOpen((o) => !o);
        return;
      }
      if (matchComboShortcut(event, MAIN_CHAT_SHORTCUT_CODE)) {
        if (activeView !== "workspace" || !hasProject) return;
        event.preventDefault();
        if (!event.repeat) toggleMainChat();
        return;
      }
      if (
        event.key.toLowerCase() === "o" &&
        event.shiftKey &&
        (event.metaKey || event.ctrlKey) &&
        activeView === "workspace"
      ) {
        event.preventDefault();
        setActivateAgentTabNonce((nonce) => nonce + 1);
        void agentRef.current?.startNewConversation();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activeView, hasProject, toggleMainChat, openContentSearch]);

  // Ignore further switcher selections while one navigation (which may await
  // a mode PATCH) is still in flight — a double-click or Enter+click race
  // would otherwise kick off two navigations.
  const switcherNavigationInFlightRef = useRef(false);

  // Cross-target navigation: agent_mode is the single source of truth for
  // which worker a project talks to — switch it (and wait) before navigating.
  // Uses useProjects' updateProject (the same mechanism as the header's mode
  // dropdown) so the hook's `projects` array and `currentProject` stay in
  // sync with the DB — a raw api call would leave them stale and make the
  // next cross-target check compare against an outdated agent_mode.
  const resolveProjectForTarget = useCallback(async (
    projectId: string,
    targetId: string,
    isCurrentJump: () => boolean = beginJump(),
  ) => {
    const project = await findProject(projectId, isCurrentJump);
    if (!project) return null;
    // No machine named (or a legacy "local"/"remote" alias, which means the
    // primary): stay where the project already is.
    if (!targetId || targetId === "local" || targetId === "remote") return project;
    if (project.agent_mode !== targetId) {
      return updateProject(project.id, { agentMode: targetId });
    }
    return project;
  }, [beginJump, findProject, updateProject]);

  const projectActivityActions = useProjectActivityActions({
    projectId: currentProject?.id ?? null,
    resolveProjectForTarget,
    getScheduleRun: api.getScheduleRun,
    getSchedules: api.getSchedules,
    runScheduleNow: runScheduleNow,
    selectAgentSession: (branch, sessionId) => {
      setActiveView("workspace");
      selectBranchSession(branch, sessionId);
    },
    openScheduleRun: (scheduleId, runId) => {
      setSelectedScheduleId(scheduleId);
      setSelectedScheduleRunId(runId);
      setActiveView("schedules");
    },
    onRerunResult: (result) => {
      if (!result.replay || !result.status || result.status === "starting" || result.status === "running") {
        toast.success("Schedule run started");
      } else if (result.status === "completed") {
        toast.success("Schedule run already completed");
      } else {
        toast.error(`Schedule run already ${result.status}`);
      }
    },
    onError: (kind, error) => {
      console.error(`Project activity ${kind} failed:`, error);
      if (kind === "session-navigation") toast.error("Failed to open agent session");
      else if (kind === "schedule-navigation") toast.error("Failed to open schedule run");
      else toast.error(error instanceof Error ? error.message : "Failed to start schedule run");
    },
  });

  const projectChatContextNavigation = useProjectChatContextNavigation({
    projectId: currentProject?.id ?? null,
    schedules,
    getTask: api.getTask,
    resolveProjectForTarget,
    openTask: setProjectChatContextTask,
    selectAgentSession: (branch, sessionId) => {
      setActiveView("workspace");
      selectBranchSession(branch, sessionId);
    },
    selectWorkspace: (branch) => {
      selectWorkspace(branch);
      setActiveView("workspace");
    },
    selectSchedule: (scheduleId) => {
      setSelectedScheduleId(scheduleId);
      setActiveView("schedules");
    },
    openScheduleRun: projectActivityActions.openScheduleRun,
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Unable to open Context item");
    },
  });

  const openProjectChatThread = useCallback((threadId: string) => {
    setSelectedProjectChatThreadId(threadId);
    selectWorkspace(null);
    setActiveView("project-chat");
  }, [selectWorkspace]);

  const showProjectOverview = useCallback(() => {
    setSelectedProjectChatThreadId(null);
    setActiveView("project-info");
  }, []);

  // Unlike replaceState-driven in-app navigation, browser back/forward changes
  // useUrlState. Restore the selected Project Chat thread (or normal view)
  // without stopping a turn that may still be running on the server.
  useEffect(() => {
    setActiveView(urlTab);
    setSelectedProjectChatThreadId(urlTab === "project-chat" ? urlThreadId : null);
    if (urlTab === "project-chat") {
      selectWorkspace(null);
    }
  }, [urlTab, urlThreadId, selectWorkspace]);

  const handleScheduleRunOpened = useCallback((runId: string) => {
    setSelectedScheduleRunId((current) => current === runId ? null : current);
  }, []);

  const handleSwitcherProject = useCallback((projectId: string) => {
    if (switcherNavigationInFlightRef.current) return;
    setSwitcherOpen(false);
    void findProject(projectId, beginJump()).then((project) => {
      if (!project) return;
      selectProject(project);
      setActiveView("project-info");
    });
  }, [beginJump, findProject, selectProject]);

  /** Resolves true once the navigation to `s` has been issued. */
  const handleSwitcherSession = useCallback(async (s: SearchResultSession): Promise<boolean> => {
    if (switcherNavigationInFlightRef.current) return false;
    switcherNavigationInFlightRef.current = true;
    setSwitcherOpen(false);
    try {
      const isCurrentJump = beginJump();
      const project = await resolveProjectForTarget(s.projectId, s.targetId, isCurrentJump);
      if (!project || !isCurrentJump()) return false;
      // Full-row touch: keeps a copy the MRU merge can surface in Recents even
      // after this session drops out of the server's recency window. The
      // cross-project path never reaches selectBranchSession's id-only touch,
      // so this is also what records the open at all in that case.
      touchRecentSessionOpen(s.sessionId, s);
      setActiveView("workspace");
      if (project.id === currentProject?.id) {
        selectBranchSession(s.branch, s.sessionId);
      } else {
        // Cross-project session jump: stage branch + session so the
        // render-phase selection switch can apply them the moment the target
        // project becomes current, and the worktrees-loaded effect can
        // validate them once its branch list lands.
        // Pin the Agent tab for the whole load window so the new project's
        // persisted tab (e.g. Executors) never shows before the session lands.
        setSessionNavPending(true);
        pendingWorkspaceRef.current = { projectId: project.id, branch: s.branch, sessionId: s.sessionId };
        selectProject(project);
      }
      return true;
    } catch (error) {
      console.error("Quick switcher navigation failed:", error);
      toast.error("Failed to open session");
      return false;
    } finally {
      switcherNavigationInFlightRef.current = false;
    }
  }, [beginJump, currentProject?.id, resolveProjectForTarget, selectProject, selectBranchSession]);

  // A content-search hit: stage the reveal (keyed by session, so it survives
  // a cross-project jump), then navigate exactly like a Cmd+K session pick.
  const handleContentSearchOpen = useCallback((target: ContentSearchOpenTarget) => {
    setContentSearch((previous) => ({ ...previous, open: false }));
    // Staged first: the session's initial history load reads it.
    const reveal = requestReveal({ sessionId: target.session.id, entryIndex: target.match.entryIndex, query: target.query });
    // The hit is shown in the Agent tab, whatever tab is in front now.
    setActivateAgentTabNonce((nonce) => nonce + 1);
    void handleSwitcherSession({
      sessionId: target.session.id,
      projectId: target.session.projectId,
      projectName: target.session.projectName,
      targetId: target.session.targetId,
      branch: target.session.branch,
      title: target.session.title,
      lastActiveAt: target.session.lastActiveAt,
      favoritedAt: null,
    }).then((navigated) => {
      // The jump never started: no overlay over the session on screen.
      if (!navigated) clearReveal(reveal.id);
    });
  }, [handleSwitcherSession]);

  // Sync state to URL. Pure serialization: `selection` is atomic (every
  // navigation states branch AND sessionId together), so there is no
  // change-detection or ?session=-stripping to do here.
  useEffect(() => {
    // A failed project load must leave the address bar alone: Retry reloads
    // the page, and it has to land back on the same project/session.
    if (projectsLoading || routeProjectPending || routeProjectNotFound || routeProjectLoadFailed) return;

    const url = buildUrl({
      projectId: currentProject?.id,
      tab: activeView,
      branch: selectedBranch,
      threadId: selectedProjectChatThreadId,
    });
    let next = url;
    if (urlSessionId) {
      const u = new URL(url, window.location.origin);
      // Aliases resolve within the project in the path; a project-less page
      // (/settings, /remote-servers) keeps the full id so it can still be read.
      const scopeProjectId = u.pathname.startsWith('/p/') ? currentProject?.id : undefined;
      u.searchParams.set('session', scopeProjectId ? sessionUrlParam(urlSessionId) : urlSessionId);
      if (scopeProjectId) rememberSessionUrlAlias(scopeProjectId, urlSessionId);
      next = u.pathname + u.search;
    } else if (pendingSessionAlias && url.startsWith('/p/')) {
      // An alias still resolving (or retrying) stays in the address bar while
      // the user is on the project page it belongs to; navigating elsewhere
      // (Settings) writes that destination instead.
      const u = new URL(url, window.location.origin);
      u.searchParams.set('session', pendingSessionAlias);
      next = u.pathname + u.search;
    }
    window.history.replaceState(null, '', next);
    saveLastLocation(next);
  }, [currentProject?.id, activeView, selectedBranch, selectedProjectChatThreadId, projectsLoading, routeProjectPending, routeProjectNotFound, routeProjectLoadFailed, urlSessionId, pendingSessionAlias]);

  // The remembered location (lib/last-location) points at a project that is
  // gone or no longer shared with this user. The user never asked for it, so
  // don't show "Project not found" — forget it and land on the bare root,
  // which opens the first project as before.
  useEffect(() => {
    // Can't tell yet whether the project exists; settle after a load succeeds.
    if (routeProjectPending || routeProjectLoadFailed) return;
    if (!settleRestoredLocation(!routeProjectNotFound)) return;
    selectWorkspace(null);
    window.history.replaceState(null, '', '/');
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, [routeProjectPending, routeProjectNotFound, routeProjectLoadFailed, selectWorkspace]);

  const handleWorktreeCreated = useCallback((branch: string) => {
    refetchWorktrees();
    selectWorkspace(branch);
  }, [refetchWorktrees, selectWorkspace]);

  const openWorkspaceManagement = useCallback((worktree: Worktree, selection?: string[]) => {
    if (!worktree.branch) return;
    setRecreateWorkspace(worktree);
    setRecreateSelection(selection);
    setCreateWorktreeDialogOpen(true);
  }, []);

  // A sidebar row click, looked at before it becomes a selection: the hub
  // may know that the current remote — where the session would run — does
  // not have this workspace. That is a prompt, not a wall: the view was not
  // a request to create anything, and the hub's record can be stale. An
  // unplaced machine is not a reason to stop, and one still creating it
  // only gets a word.
  const handleSidebarBranchChange = useCallback((branch: string | null) => {
    cancelPendingJump();
    const worktree = branch === null ? undefined : worktrees.find((w) => w.branch === branch);
    const placement = workspacePlacement(worktree, currentProject?.agent_mode ?? '');
    if (placement.kind === 'absent') {
      setMissingOnRemote(placement.missing);
      return;
    }
    if (placement.kind === 'creating') {
      toast.info(`'${branch}' is still being created on ${placement.machineName}`);
    }
    selectWorkspace(branch);
  }, [cancelPendingJump, worktrees, currentProject?.agent_mode, selectWorkspace]);

  // A workspace picked in the quick switcher opens exactly like its sidebar
  // row: the project's current remote is left alone (a workspace checked out
  // on several machines is one result, not one per machine). Cross-project
  // there is no sidebar row yet: the jump is staged, and the placement check
  // runs once the new project's worktrees load (the auto-select effect).
  const handleSwitcherWorkspace = useCallback((w: SearchResultWorkspace) => {
    setSwitcherOpen(false);
    const isCurrentJump = beginJump();
    if (w.projectId === currentProject?.id) {
      setActiveView("workspace");
      handleSidebarBranchChange(w.branch);
      return;
    }
    void findProject(w.projectId, isCurrentJump).then((target) => {
      if (!target) return;
      setActiveView("workspace");
      setBranchNavPending(true);
      pendingWorkspaceRef.current = { projectId: w.projectId, branch: w.branch, sessionId: null, checkPlacement: true };
      selectProject(target);
    });
  }, [beginJump, currentProject?.id, findProject, handleSidebarBranchChange, selectProject]);

  const handleMergeRequest = useCallback(() => {
    const prompt = `Please perform the following git operations for this worktree:

1. Commit all current uncommitted changes with an appropriate commit message
2. Fetch the latest changes from the remote main branch
3. Rebase the current branch onto main (resolve any conflicts if needed)
4. Merge the current branch into main

Please proceed step by step and let me know if there are any issues or conflicts that need manual resolution.`;

    agentRef.current?.submitMessage(prompt);
  }, []);

  const handleAgentModeChange = useCallback(async (mode: string) => {
    if (!currentProject) return;
    try {
      await updateProject(currentProject.id, { agentMode: mode });
    } catch (error) {
      console.error('Failed to update agent mode:', error);
    }
  }, [currentProject, updateProject]);

  const handleExecutorModeChange = useCallback(async (mode: string) => {
    if (!currentProject) return;
    try {
      await updateProject(currentProject.id, { executorMode: mode });
    } catch (error) {
      console.error('Failed to update executor mode:', error);
    }
  }, [currentProject, updateProject]);

  const needsProject = !currentProject;

  return (
    <FocusRegionProvider>
    <LocateProvider>
    <NotificationInboxProvider value={notificationInbox}>
    <div className="h-screen flex flex-col w-full">
      {/* One remote list for the whole project screen. It covers the dialogs as
          well as the panels: the create-workspace dialog needs to know the
          project's machines the moment it opens, and by then this has had them
          since the project was selected. */}
      <ProjectRemotesProvider projectId={currentProject?.id ?? undefined}>
        {/* Header with Project Selector */}
        <div data-focus-region="default" className="border-b border-border bg-card px-3 h-[44px] flex items-center justify-between sticky top-0 z-10">
          <div className="flex items-center gap-[9px]">
            <Logo size={22} />
            <h1 className="text-[13px] font-semibold tracking-tight text-foreground">
              VibeDeck<span className="text-primary font-bold">X</span>
            </h1>
          </div>
          <div className="flex items-center gap-2.5">
            {/* Leftmost so the status pill ("Update available" / "Disconnected")
                grows into empty space instead of shoving the buttons beside it. */}
            <ConnectionStatusIndicator />
            {/* Only the workspace view has a Main Chat column to toggle. */}
            {activeView === 'workspace' && !needsProject && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={mainChatToggleLabel}
                aria-pressed={mainChatCollapsed}
                title={`${mainChatToggleLabel} (${comboShortcutHint(isMac, MAIN_CHAT_SHORTCUT_CODE)})`}
                onClick={toggleMainChat}
              >
                {mainChatCollapsed
                  ? <PanelLeftOpen className="h-4 w-4" />
                  : <PanelLeftClose className="h-4 w-4" />}
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Search projects, workspaces, and sessions"
              title="Search (⌘K / Ctrl+K)"
              onClick={() => setSwitcherOpen(true)}
            >
              <Search className="h-4 w-4" />
            </Button>
            <KeyboardShortcutsOverlay />
            <DocsButton />
            <DiscordButton inviteUrl={config?.discordInviteUrl} />
            <CompletionNotificationsMenu
              notifications={notifications}
              unreadCount={unreadCount}
              projects={projects}
              onNavigate={handleNavigateToWorkspace}
              markRead={markNotificationRead}
              markAllRead={markAllNotificationsRead}
              remove={removeNotification}
              clear={clearNotifications}
            />
            <UserMenu />
          </div>
        </div>

        <div className="flex-1 flex overflow-hidden">
          {/* Sidebar Navigation */}
          <AppSidebar
            activeView={activeView}
            onViewChange={(view) => {
              cancelPendingJump();
              if (view !== "project-chat") setSelectedProjectChatThreadId(null);
              setActiveView(view);
            }}
            worktrees={worktrees}
            worktreesStale={worktreesStale}
            staleRemoteName={worktreeListWarning.staleRemote?.name ?? null}
            activeRemoteInvalid={worktreeListWarning.activeRemoteInvalid}
            selectedBranch={selectedBranch}
            onBranchChange={handleSidebarBranchChange}
            currentProject={currentProject}
            onCreateWorktreeOpen={() => setCreateWorktreeDialogOpen(true)}
            onDeleteWorktree={(wt) => {
              setWorktreeToDelete(wt);
              setDeleteWorktreeDialogOpen(true);
            }}
            onManageWorkspaceRemotes={(wt) => openWorkspaceManagement(wt)}
            onAnchorRootWorkspace={async (branch) => {
              if (!currentProject) return;
              try {
                await api.anchorRootWorkspace(currentProject.id, branch);
                toast.success(`Main workspace anchored to ${branch}`);
              } catch (error) {
                toast.error(error instanceof Error ? error.message : "Failed to anchor workspace");
              }
              refetchWorktrees();
            }}
            onSetRootWorkspaceBranch={async (branch) => {
              if (!currentProject) return;
              try {
                await api.setRootWorkspaceBranch(currentProject.id, branch);
                toast.success(`Main workspace anchored to ${branch}`);
              } catch (error) {
                toast.error(error instanceof Error ? error.message : "Failed to change workspace branch");
              }
              refetchWorktrees();
            }}
            mergeStatuses={mergeStatuses}
            mergeRootDirty={mergeRootDirty}
            mergeDefaultTarget={mergeDefaultTarget}
            mergeRepositoryLabel={mergeRepositoryLabel}
            mergeRepositoryServerId={mergeRepositoryServerId}
            onMergeTargetChange={setMergeTarget}
            onMergeBadgeClick={(branch) => {
              cancelPendingJump();
              selectWorkspace(branch);
              setActiveView("workspace");
              setDiffCompareNonce((n) => n + 1);
            }}
            workspaceStatuses={workspaceStatuses}
            residentSessions={sidebarSessions}
            selectedSessionId={viewingPreparingEntry ? viewingPreparingEntry.reviewerSessionId : urlSessionId}
            onResidentSessionSelect={handleResidentSessionSelect}
            hasProject={!needsProject}
            projects={projects}
            onSelectProject={(project) => {
              cancelPendingJump();
              selectProject(project);
            }}
            onCreateProjectOpen={() => setCreateDialogOpen(true)}
            schedules={schedules}
            selectedScheduleId={selectedScheduleId}
            onScheduleSelect={(id) => {
              cancelPendingJump();
              setSelectedScheduleId(id);
              setActiveView("schedules");
            }}
            onCreateScheduleOpen={() => {
              cancelPendingJump();
              setActiveView("schedules");
              setScheduleCreateOpen(true);
            }}
            tasks={tasks}
            selectedTaskId={selectedTaskId}
            onTasksOpen={() => setActiveView("tasks")}
            onTaskSelect={openTaskInTasks}
            onCreateTaskOpen={() => {
              setTaskOpenRequest({ kind: "draft" });
              setActiveView("tasks");
            }}
          />

          {/* Welcome state — shown for project-dependent views when no project exists */}
          <div className={
            needsProject && (activeView === 'workspace' || activeView === 'tasks' || activeView === 'project-info' || activeView === 'project-chat')
              ? 'flex-1 overflow-hidden'
              : 'hidden'
          }>
            <div className="h-full flex items-center justify-center bg-background">
              <div className="text-center space-y-6">
                <div className="mx-auto w-16 h-16 rounded-2xl bg-primary/10 flex items-center justify-center">
                  {routeProjectLoadFailed || routeProjectNotFound
                    ? <AlertTriangle className="h-8 w-8 text-destructive" />
                    : <Plus className="h-8 w-8 text-primary" />}
                </div>
                <h1 className="text-3xl font-bold tracking-tight text-foreground">
                  {routeProjectLoadFailed
                    ? "Couldn't load projects"
                    : routeProjectNotFound ? "Project not found" : "Welcome to VibeDeckX"}
                </h1>
                <p className="text-muted-foreground max-w-sm mx-auto leading-relaxed" role={routeProjectLoadFailed || routeProjectNotFound ? "alert" : undefined}>
                  {routeProjectLoadFailed
                    ? "The project list failed to load, likely a network hiccup. Retry to reload this page."
                    : routeProjectNotFound
                    ? "This project does not exist or you do not have access to it."
                    : "Create your first project to get started with AI-powered development."}
                </p>
                {routeProjectLoadFailed ? (
                  <Button variant="outline" size="lg" onClick={() => window.location.reload()}>
                    Retry
                  </Button>
                ) : routeProjectNotFound ? (
                  <Button variant="outline" size="lg" onClick={() => leaveToProject(projects[0])}>
                    Back to projects
                  </Button>
                ) : (
                  <Button variant="accent" size="lg" onClick={() => setCreateDialogOpen(true)} className="shadow-md">
                    <Plus className="h-5 w-5 mr-2" />
                    Create Project
                  </Button>
                )}
              </div>
            </div>
          </div>

          {/* Workspace View — kept mounted, hidden via CSS to preserve WebSocket */}
          <div className={(activeView !== 'workspace' || needsProject) ? 'hidden' : 'flex-1 overflow-hidden flex'}>
            <ResizablePanelGroup direction="horizontal" autoSaveId="workspace-panels">
              {/* Left Panel: Project Card + Main Chat */}
              <ResizablePanel
                ref={mainChatPanelRef}
                defaultSize={33}
                minSize={25}
                collapsible
                collapsedSize={0}
                onCollapse={() => setMainChatCollapsed(true)}
                onExpand={() => setMainChatCollapsed(false)}
              >
                <div data-focus-region="default" className="h-full flex flex-col overflow-hidden">
                  <div className="flex-1 overflow-hidden">
                    {/* Keyed on the workspace: a different workspace is a different
                        conversation, so its UI state (draft, scroll, run panel) resets by
                        remount instead of by Effects (react.dev "Resetting all state when
                        a prop changes"). */}
                    <MainConversation
                      key={`${currentProject?.id ?? ""}:${selectedBranch ?? ""}`}
                      ref={mainChatRef}
                      projectId={currentProject?.id ?? null}
                      branch={selectedBranch}
                    />
                  </div>
                </div>
              </ResizablePanel>

              <ResizableHandle />

              {/* Right Panel: Agent/Executors/Diff/Terminal as tabs */}
              <ResizablePanel defaultSize={67} minSize={25}>
                <div className="h-full flex flex-col overflow-hidden">
                  <RightPanel
                    active={activeView === 'workspace'}
                    agentSessionId={renderedSessionId}
                    onAgentTabActiveChange={setAgentTabActive}
                    projectId={currentProject?.id ?? null}
                    selectedBranch={selectedBranch}
                    activateAgentTabNonce={activateAgentTabNonce}
                    diffCompareNonce={diffCompareNonce}
                    terminalRequest={terminalRequest}
                    fileOpenRequest={fileOpenRequest}
                    forceAgentTab={sessionNavPending}
                    mergeTarget={
                      selectedBranch
                        ? (effectiveTarget(mergeStatuses.get(selectedBranch)) ??
                          mergeDefaultTarget)
                        : null
                    }
                    onMergeRequest={handleMergeRequest}
                    project={currentProject}
                    onExecutorModeChange={handleExecutorModeChange}
                    agentSlot={
                      <>
                        {showPreparingView && viewingPreparingRun && (
                          <PreparingReviewView
                            runId={viewingPreparingRun.runId}
                            entry={viewingPreparingEntry}
                            title={viewingPreparingEntry
                              ? preparingReviewTitle(viewingPreparingEntry, sourceSessionTitle(viewingPreparingEntry.sourceSessionId))
                              : 'Review'}
                            onOpenSource={(sourceSessionId, branch) => selectBranchSession(branch, sourceSessionId)}
                          />
                        )}
                        {/* Kept mounted (it deliberately survives workspace
                            switches) but hidden and suspended behind the
                            stand-in view. */}
                        <div className={showPreparingView ? 'hidden' : 'contents'}>
                      <AgentConversation
                        ref={agentRef}
                        projectId={currentProject?.id ?? null}
                        branch={selectedBranch}
                        sessionId={urlSessionId}
                        navPending={sessionNavPending || branchNavPending || showPreparingView || sessionAliasPending}
                        preparingReviews={preparingReviews.entries}
                        onReviewStarted={preparingReviews.addRun}
                        onViewPreparingReview={handleViewPreparingReview}
                        setSessionUrlParam={setSessionUrlParam}
                        onActiveSessionChange={setRenderedSessionId}
                        onActiveSessionResultAtChange={setRenderedResultAt}
                        onActiveSessionTurnEndAtChange={setRenderedTurnEndAt}
                        project={currentProject}
                        onAgentModeChange={handleAgentModeChange}
                        onTaskCompleted={handleTaskCompleted}
                        onSessionStarted={handleSessionStarted}
                        onSessionTitleUpdated={handleSessionTitleUpdated}
                        onSessionSelected={touchRecentSessionOpen}
                        onStatusChange={handleStatusChange}
                        onNewConversation={handleNewConversation}
                        onOpenSchedule={(scheduleId) => {
                          setSelectedScheduleId(scheduleId);
                          setActiveView("schedules");
                        }}
                        onOpenTask={setProjectChatContextTask}
                        taskSessionRequest={taskSessionRequest}
                        onTaskSessionRequestHandled={() => setTaskSessionRequest(null)}
                      />
                        </div>
                      </>
                    }
                  />
                </div>
              </ResizablePanel>
            </ResizablePanelGroup>
          </div>

          {/* Tasks View — kept mounted, hidden via CSS */}
          <div className={(activeView !== 'tasks' || needsProject) ? 'hidden' : 'flex-1 overflow-hidden'}>
            <TasksView
              active={activeView === 'tasks' && !needsProject}
              projectId={currentProject?.id ?? null}
              tasks={tasks}
              loading={tasksLoading}
              worktrees={worktrees}
              onCreateTask={createTask}
              onUpdateTask={updateTask}
              onDeleteTask={deleteTask}
              onArchiveTask={archive}
              onUnarchiveTask={unarchive}
              onOpenSourceSession={(task) => {
                if (!task.source_session_id) return;
                if (task.source_tool_use_id) requestProposalCardFocus(task.source_tool_use_id);
                setActiveView("workspace");
                selectBranchSession(task.source_session?.branch ?? null, task.source_session_id);
              }}
              onStartSession={handleStartTaskSession}
              onOpenFile={openFileInWorkspace}
              openRequest={taskOpenRequest}
              onSelectedTaskChange={setSelectedTaskId}
            />
          </div>

          {/* Project Info View — only mounted when active to avoid background polling */}
          {activeView === 'project-info' && !needsProject && currentProject && (
            <div className="flex-1 overflow-hidden">
              <ProjectInfoView
                project={currentProject}
                waitingCount={projectWaitingCount}
                onOpenProjectChatThread={openProjectChatThread}
                onOpenAgentSession={(sessionId, target, branch) => {
                  void projectActivityActions.openAgentSession(sessionId, target, branch);
                }}
                onOpenScheduleRun={(runId, scheduleId) => {
                  void projectActivityActions.openScheduleRun(runId, scheduleId);
                }}
                onRunScheduleAgain={projectActivityActions.runScheduleAgain}
                onViewAllTasks={() => setActiveView("tasks")}
                onOpenTaskInTasks={openTaskInTasks}
                onProjectUpdated={updateProject}
                onDeleteProject={async (id) => {
                  await deleteProject(id);
                  leaveToProject(projects.find((p) => p.id !== id));
                }}
              />
            </div>
          )}

          {/* Project Chat — project scoped, deliberately independent of branch/workspace. */}
          {activeView === 'project-chat' && !needsProject && currentProject && selectedProjectChatThreadId && (
            <div className="flex-1 overflow-hidden">
              <ProjectChatWorkbench
                projectId={currentProject.id}
                threadId={selectedProjectChatThreadId}
                projectName={currentProject.name}
                onBack={showProjectOverview}
                onSelectThread={openProjectChatThread}
                onOpenContext={(ref) => { void projectChatContextNavigation.open(ref); }}
                onOpenAgentSession={(sessionId, target, branch) => (
                  projectActivityActions.openAgentSession(sessionId, target, branch)
                )}
                onOpenScheduleRun={(runId, scheduleId) => (
                  projectActivityActions.openScheduleRun(runId, scheduleId)
                )}
                onRunScheduleAgain={projectActivityActions.runScheduleAgain}
              />
            </div>
          )}

          {/* Schedules View — only mounted when active to avoid background polling */}
          {activeView === 'schedules' && !needsProject && currentProject && (
            <div className="flex-1 overflow-hidden">
              <SchedulesView
                projectId={currentProject?.id ?? ""}
                schedules={schedules}
                loading={schedulesLoading}
                selectedId={selectedScheduleId}
                onSelect={setSelectedScheduleId}
                worktrees={worktrees}
                onCreate={createSchedule}
                onUpdate={updateSchedule}
                onDelete={async (id) => {
                  await deleteSchedule(id);
                  if (selectedScheduleId === id) setSelectedScheduleId(null);
                }}
                onOpenSourceSession={(branch, sessionId) => {
                  setActiveView("workspace");
                  selectBranchSession(branch, sessionId);
                }}
                onRunNow={runScheduleNow}
                createOpen={scheduleCreateOpen}
                onCreateOpenChange={setScheduleCreateOpen}
                openRunId={selectedScheduleRunId}
                onOpenRunHandled={handleScheduleRunOpened}
              />
            </div>
          )}

          {/* Remote Servers View — only mounted when active to avoid background polling */}
          {activeView === 'remote-servers' && (
            <div className="flex-1 overflow-hidden">
              <div className="h-full flex flex-col overflow-auto">
                <PageHeader title="Remote Servers" />
                <div className="flex-1 px-6 py-5 flex justify-center">
                  <div className="w-full max-w-2xl">
                    <RemoteServersSettings />
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Settings View — kept mounted, hidden via CSS */}
          <div className={activeView !== 'settings' ? 'hidden' : 'flex-1 overflow-hidden'}>
            <SettingsView />
          </div>
        </div>

        {/* Sidebar's Create Worktree Dialog */}
        {currentProject && (
          <CreateWorktreeDialog
            projectId={currentProject.id}
            open={createWorktreeDialogOpen}
            onOpenChange={(open) => {
              setCreateWorktreeDialogOpen(open);
              if (!open) {
                setRecreateWorkspace(undefined);
                setRecreateSelection(undefined);
              }
            }}
            onWorktreeCreated={handleWorktreeCreated}
            initialBranchName={recreateWorkspace?.branch ?? undefined}
            initialMachines={recreateWorkspace?.machines}
            initialTargets={recreateWorkspace?.targets}
            initialSelectedTargets={recreateSelection}
          />
        )}
        <WorkspaceMissingOnRemoteDialog
          missing={missingOnRemote}
          onOpenChange={(open) => { if (!open) setMissingOnRemote(null); }}
          onCreateHere={() => {
            const missing = missingOnRemote;
            setMissingOnRemote(null);
            if (!missing) return;
            const worktree = worktrees.find((w) => w.branch === missing.branch);
            if (worktree) openWorkspaceManagement(worktree, [missing.current.serverId]);
          }}
          onOpenAnyway={() => {
            const missing = missingOnRemote;
            setMissingOnRemote(null);
            if (missing) selectWorkspace(missing.branch);
          }}
        />
        <TaskDetailDialog
          task={projectChatContextTask}
          open={projectChatContextTask !== null}
          onOpenChange={(open) => { if (!open) setProjectChatContextTask(null); }}
          onOpenInTasks={openTaskInTasks}
        />
        <CreateProjectDialog
          open={createDialogOpen}
          onOpenChange={setCreateDialogOpen}
          onProjectCreated={(project) => {
            addProject(project);
            setActiveView("project-info");
          }}
          onOpenRemoteServers={() => {
            cancelPendingJump();
            setSelectedProjectChatThreadId(null);
            setActiveView("remote-servers");
          }}
        />
        {currentProject && (
          <DeleteWorktreeDialog
            projectId={currentProject.id}
            worktree={worktreeToDelete}
            open={deleteWorktreeDialogOpen}
            onOpenChange={setDeleteWorktreeDialogOpen}
            onWorktreeDeleted={refetchWorktrees}
            onOpenTerminal={(branch, targetId) => {
              // Select the workspace first: the terminal panel opens the shell
              // in whichever workspace is current, and both land in the same
              // render, so the request never sees the previous one.
              selectWorkspace(branch);
              setActiveView('workspace');
              setTerminalRequest((previous) => ({ targetId, nonce: (previous?.nonce ?? 0) + 1 }));
            }}
          />
        )}
        <QuickSwitcher
          open={switcherOpen}
          onOpenChange={setSwitcherOpen}
          onNavigateProject={handleSwitcherProject}
          onNavigateWorkspace={handleSwitcherWorkspace}
          onNavigateSession={handleSwitcherSession}
          onSearchContent={openContentSearch}
        />
        <ContentSearchDialog
          open={contentSearch.open}
          onOpenChange={(open) => setContentSearch((previous) => ({ ...previous, open }))}
          projectId={currentProject?.id ?? null}
          initialQuery={contentSearch.query}
          openNonce={contentSearch.nonce}
          continueBackdrop={contentSearch.fromSwitcher}
          onOpenMatch={handleContentSearchOpen}
        />
      </ProjectRemotesProvider>
    </div>
    </NotificationInboxProvider>
    </LocateProvider>
    </FocusRegionProvider>
  );
}
