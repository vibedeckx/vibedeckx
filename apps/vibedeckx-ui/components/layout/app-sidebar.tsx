"use client";

import { useEffect, useMemo, useRef } from "react";
import { Anchor, AlertTriangle, Columns3, ListTodo, FolderOpen, Plus, Globe, Settings, WifiOff } from "lucide-react";
import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { ProjectGlyph } from "@/components/project/project-glyph";
import { WorkspaceDirtyDot, WorkspaceMergeBadge } from "./workspace-merge-badge";
import { WorkspaceMachineLine } from "./workspace-machine-line";
import { WorkspaceRowMenu } from "./workspace-row-menu";
import { RootWorkspaceMenu } from "./root-workspace-menu";
import { useLocateScope, useLocateEngagement } from "@/components/locate/locate-context";
import { LocateMatchText } from "@/components/locate/locate-highlight";
import { useFocusRegion } from "@/components/locate/focus-region";

import type { Worktree, Project, Schedule, Task } from "@/lib/api";
import type { WorkspaceStatus } from "@/app/page";
import type { ResidentSidebarSession } from "@/hooks/use-resident-sessions";
import { useMaxVisibleRows } from "@/hooks/use-max-visible-rows";
import { ThinScrollArea } from "@/components/ui/thin-scroll-area";
import { effectiveTarget, type BranchMergeInfo } from "@/hooks/use-merge-status";
import { coverageTooltipLead, machinesFromTargets, workspaceCoverage } from "@/lib/worktree-target-results";

export type ActiveView = "workspace" | "tasks" | "schedules" | "remote-servers" | "settings" | "project-info" | "project-chat";

interface AppSidebarProps {
  activeView: ActiveView;
  onViewChange: (view: ActiveView) => void;
  worktrees?: Worktree[];
  /**
   * True while the current project's list hasn't loaded yet (cross-project
   * navigation window; `useWorktrees` hands out an empty list then). Shows a
   * loading placeholder instead of the bare "Workspace" fallback row.
   */
  worktreesStale?: boolean;
  /** The current remote could not be asked for the list; it is the hub's record of it. */
  staleRemoteName?: string | null;
  /** Sessions target a remote the project no longer has. */
  activeRemoteInvalid?: boolean;
  selectedBranch?: string | null;
  onBranchChange?: (branch: string | null) => void;
  currentProject?: Project | null;
  onCreateWorktreeOpen?: () => void;
  onDeleteWorktree?: (worktree: Worktree) => void;
  /** Repair a workspace some machine never got: create it again, prefilled. */
  /** Open a workspace's per-remote management (create where missing, retry, confirm). */
  onManageWorkspaceRemotes?: (worktree: Worktree) => void;
  onAnchorRootWorkspace?: (branch: string) => void;
  /** Anchor the main workspace to a branch picked from the list, checked out or not. */
  onSetRootWorkspaceBranch?: (branch: string) => void;
  mergeStatuses?: Map<string, BranchMergeInfo>;
  /** The root workspace has no branch identity, so its dirty state is separate. */
  mergeRootDirty?: boolean;
  mergeDefaultTarget?: string | null;
  mergeRepositoryLabel?: string | null;
  /** Whose Git the merge statuses describe: the primary remote's id. */
  mergeRepositoryServerId?: string | null;
  onMergeTargetChange?: (branch: string, target: string | null) => void;
  onMergeBadgeClick?: (branch: string | null) => void;
  workspaceStatuses?: Map<string, WorkspaceStatus>;
  residentSessions?: Map<string, ResidentSidebarSession[]>;
  selectedSessionId?: string | null;
  onResidentSessionSelect?: (session: ResidentSidebarSession) => void;
  hasProject?: boolean;
  projects?: Project[];
  onSelectProject?: (project: Project) => void;
  onCreateProjectOpen?: () => void;
  schedules?: Schedule[];
  selectedScheduleId?: string | null;
  onScheduleSelect?: (id: string) => void;
  onCreateScheduleOpen?: () => void;
  tasks?: Task[];
  /** Task open in the Tasks view's side panel. */
  selectedTaskId?: string | null;
  onTasksOpen?: () => void;
  onTaskSelect?: (task: Task) => void;
  onCreateTaskOpen?: () => void;
}

function StatusDot({ status }: { status?: WorkspaceStatus }) {
  const base = "relative h-[7px] w-[7px] rounded-full shrink-0";
  if (!status || status === "idle") {
    return <span className={cn(base, "bg-muted-foreground/40")} />;
  }
  if (status === "working") {
    return (
      <span className={cn(base, "bg-blue-500")}>
        <span
          className="absolute inset-[-2px] rounded-full bg-blue-500"
          style={{ animation: "status-dot-pulse 1.6s ease-out infinite", opacity: 0.5 }}
        />
      </span>
    );
  }
  if (status === "main-running") {
    return (
      <span className={cn(base, "bg-violet-500")}>
        <span
          className="absolute inset-[-2px] rounded-full bg-violet-500"
          style={{ animation: "status-dot-pulse 1.6s ease-out infinite", opacity: 0.5 }}
        />
      </span>
    );
  }
  if (status === "main-waiting") {
    // Still on the task between replies, waiting for results or for you: the
    // orchestrator's violet as a hollow ring, with a slower pulse than running.
    return (
      <span className={cn(base, "border-[1.5px] border-violet-500 bg-transparent")}>
        <span
          className="absolute inset-[-2px] rounded-full border border-violet-500"
          style={{ animation: "status-dot-pulse 2.4s ease-out infinite", opacity: 0.4 }}
        />
      </span>
    );
  }
  if (status === "main-completed") {
    // Cool green for workspace completion; agent-completed uses a warm
    // yellow-green (lime) so the two completion states stay clearly distinct.
    return <span className={cn(base, "bg-emerald-500")} />;
  }
  if (status === "stopped") {
    return <span className={cn(base, "bg-amber-500")} />;
  }
  return <span className={cn(base, "bg-lime-400")} />;
}

function ResidentSessionDot({ status }: { status: string }) {
  const base = "relative h-[7px] w-[7px] rounded-full shrink-0";
  if (status === "running") {
    return (
      <span className={cn(base, "bg-blue-500")}>
        <span
          className="absolute inset-[-2px] rounded-full bg-blue-500"
          style={{ animation: "status-dot-pulse 1.6s ease-out infinite", opacity: 0.5 }}
        />
      </span>
    );
  }
  if (status === "error") return <span className={cn(base, "bg-red-500")} />;
  if (status === "preparing") {
    // Stand-in row for a review whose reviewer is still being prepared (no
    // process yet): a slow grey pulse, distinct from the blue "running" one.
    return (
      <span className={cn(base, "bg-muted-foreground/60")}>
        <span
          className="absolute inset-[-2px] rounded-full bg-muted-foreground/60"
          style={{ animation: "status-dot-pulse 2.4s ease-out infinite", opacity: 0.4 }}
        />
      </span>
    );
  }
  return <span className={cn(base, "bg-lime-400")} />;
}

function workspaceDotStatus(status: WorkspaceStatus | undefined, hasResidentSessions: boolean): WorkspaceStatus | undefined {
  if (!hasResidentSessions) return status;
  if (status === "main-running" || status === "main-waiting" || status === "main-completed") return status;
  return "idle";
}

// Last-run status for a scheduled task; blue pulse while a run is active
// (same visual language as StatusDot, plus red for failures).
function ScheduleDot({ schedule }: { schedule: Schedule }) {
  const base = "relative h-[7px] w-[7px] rounded-full shrink-0";
  if (schedule.running) {
    return (
      <span className={cn(base, "bg-blue-500")}>
        <span
          className="absolute inset-[-2px] rounded-full bg-blue-500"
          style={{ animation: "status-dot-pulse 1.6s ease-out infinite", opacity: 0.5 }}
        />
      </span>
    );
  }
  const last = schedule.last_run;
  if (!last || last.status === "skipped") {
    return <span className={cn(base, "bg-muted-foreground/40")} />;
  }
  if (last.status === "completed") {
    return <span className={cn(base, "bg-emerald-500")} />;
  }
  if (last.status === "failed" || last.status === "timeout" || last.status === "killed") {
    return <span className={cn(base, "bg-red-500")} />;
  }
  return <span className={cn(base, "bg-blue-500")} />;
}

// Section grouping — design's `.sidebar-section` with hairline divider between
const SIDEBAR_LIST_MAX_ROWS = 5;
const SIDEBAR_TASK_LIST_MAX_ROWS = 4;

function SidebarSection({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("px-2 pt-2.5 pb-1.5 border-t border-border/50 first:border-t-0", className)}>
      {children}
    </div>
  );
}

function SectionLabel({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.06em] text-muted-foreground/80">
      <span>{children}</span>
      {action}
    </div>
  );
}

// Top-level nav row — design's `.nav-item` with accent left bar on active
function NavItem({
  icon,
  label,
  active,
  disabled,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  active: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "relative w-full flex items-center gap-[9px] rounded-md px-2 py-[5px] text-[12.5px] font-normal transition-colors",
        disabled && "text-muted-foreground/40 cursor-not-allowed",
        !disabled && !active && "text-foreground/75 hover:bg-muted hover:text-foreground",
        active && "bg-card text-foreground font-medium shadow-sm"
      )}
    >
      {active && (
        <span className="absolute -left-2 top-1.5 bottom-1.5 w-[2px] rounded-full bg-primary" />
      )}
      <span className={cn("shrink-0 flex items-center justify-center", active ? "text-foreground" : "text-muted-foreground")}>
        {icon}
      </span>
      <span className="truncate text-left">{label}</span>
    </button>
  );
}

export function AppSidebar({
  activeView,
  onViewChange,
  worktrees,
  worktreesStale,
  staleRemoteName,
  activeRemoteInvalid,
  selectedBranch,
  onBranchChange,
  currentProject,
  onCreateWorktreeOpen,
  onDeleteWorktree,
  onManageWorkspaceRemotes,
  onAnchorRootWorkspace,
  onSetRootWorkspaceBranch,
  mergeStatuses,
  mergeRootDirty,
  mergeDefaultTarget,
  mergeRepositoryLabel,
  mergeRepositoryServerId,
  onMergeTargetChange,
  onMergeBadgeClick,
  workspaceStatuses,
  residentSessions,
  selectedSessionId,
  onResidentSessionSelect,
  hasProject = true,
  projects,
  onSelectProject,
  onCreateProjectOpen,
  schedules,
  selectedScheduleId,
  onScheduleSelect,
  onCreateScheduleOpen,
  tasks,
  selectedTaskId,
  onTasksOpen,
  onTaskSelect,
  onCreateTaskOpen,
}: AppSidebarProps) {
  const selectedProjectRef = useRef<HTMLButtonElement | null>(null);
  const selectedScheduleRef = useRef<HTMLButtonElement | null>(null);
  // Projects / Schedule show at most 5 rows and Tasks at most 4, then scroll.
  const projectListRef = useMaxVisibleRows<HTMLDivElement>(SIDEBAR_LIST_MAX_ROWS);
  const taskListRef = useMaxVisibleRows<HTMLDivElement>(SIDEBAR_TASK_LIST_MAX_ROWS);
  const scheduleListRef = useMaxVisibleRows<HTMLDivElement>(SIDEBAR_LIST_MAX_ROWS);

  // Only in-progress tasks get rows; the backlog lives in the Tasks view.
  const { inProgressTasks, openTaskCount } = useMemo(() => {
    const active = (tasks ?? []).filter((t) => t.archived_at === null);
    return {
      inProgressTasks: active.filter((t) => t.status === "in_progress"),
      openTaskCount: active.filter((t) => t.status === "todo" || t.status === "in_progress").length,
    };
  }, [tasks]);

  // Type-to-locate over the workspace list, enabled only while the default
  // region holds the keyboard. When the right panel is focused, typing
  // belongs to that tab's own scope — or to nothing if the tab has none
  // (Diff, Files…); falling back to workspaces there would be surprising.
  // Esc releases the region and typing locates workspaces again.
  const { region } = useFocusRegion();
  const workspaceLocate = useLocateEngagement("workspaces");
  useLocateScope(
    {
      id: "workspaces",
      label: "Workspaces",
      priority: 0,
      getItems: () =>
        (worktrees ?? []).map((wt) => ({
          id: wt.branch ?? "__main__",
          text: wt.branch ?? wt.expectedBranch ?? "main",
        })),
      onCommit: (item) => {
        const wt = (worktrees ?? []).find((w) => (w.branch ?? "__main__") === item.id);
        if (!wt) return;
        onBranchChange?.(wt.branch);
        onViewChange("workspace");
      },
    },
    Boolean(currentProject && worktrees && worktrees.length > 0 && region === "default"),
  );

  // Keep the locate candidate visible while ↑↓ cycles through matches.
  const locateSelectedId = workspaceLocate?.selectedId ?? null;
  useEffect(() => {
    if (locateSelectedId === null) return;
    document
      .querySelector(`[data-locate-id="${CSS.escape(locateSelectedId)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [locateSelectedId]);

  // Keep the current project visible in the scrollable projects list
  useEffect(() => {
    selectedProjectRef.current?.scrollIntoView({ block: "nearest" });
  }, [currentProject?.id, projects]);

  // Same for the schedule list — selecting one from elsewhere (a notification,
  // the schedules view) must scroll it into view. The ref is only attached to
  // the active row, so this no-ops unless a schedule is actually selected.
  useEffect(() => {
    selectedScheduleRef.current?.scrollIntoView({ block: "nearest" });
  }, [selectedScheduleId, activeView, schedules]);

  return (
    <nav
      data-focus-region="default"
      className="w-[220px] border-r border-border bg-sidebar flex flex-col overflow-hidden"
    >
      {/* Projects Section */}
      <SidebarSection>
        <SectionLabel
          action={
            <button
              onClick={onCreateProjectOpen}
              className="p-0.5 rounded hover:bg-muted hover:text-foreground transition-colors text-muted-foreground"
              title="Create new project"
            >
              <Plus className="h-3 w-3" />
            </button>
          }
        >
          Projects
        </SectionLabel>
        {projects && projects.length > 0 ? (
          <TooltipProvider delayDuration={300}>
            <ThinScrollArea viewportRef={projectListRef} className="mt-0.5" viewportClassName="flex flex-col gap-0.5">
              {projects.map((project) => {
                const isSelected = currentProject?.id === project.id;
                const isActiveInfo = isSelected && (activeView === "project-info" || activeView === "project-chat");
                return (
                  <Tooltip key={project.id}>
                    <TooltipTrigger asChild>
                      <button
                        ref={isSelected ? selectedProjectRef : undefined}
                        onClick={() => {
                          onSelectProject?.(project);
                          onViewChange("project-info");
                        }}
                        className={cn(
                          "relative w-full shrink-0 flex items-center gap-1.5 rounded-md px-2 py-[5px] text-[12.5px] transition-colors min-w-0",
                          "hover:bg-muted hover:text-foreground",
                          isSelected ? "text-foreground font-medium" : "text-foreground/75"
                        )}
                      >
                        {isActiveInfo && (
                          <span className="absolute -left-2 top-1.5 bottom-1.5 w-[2px] rounded-full bg-primary" />
                        )}
                        <ProjectGlyph name={project.name} />
                        <span className="truncate flex-1 text-left">{project.name}</span>
                        {isSelected && <FolderOpen className="h-3 w-3 shrink-0 text-muted-foreground ml-auto" />}
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="right">{project.name}</TooltipContent>
                  </Tooltip>
                );
              })}
            </ThinScrollArea>
          </TooltipProvider>
        ) : (
          <span className="block px-2 mt-1 text-[11.5px] text-muted-foreground/60">No projects yet</span>
        )}
      </SidebarSection>

      {/* Tasks Section — in-progress tasks, then the way into the full list */}
      <SidebarSection>
        <SectionLabel
          action={
            hasProject ? (
              <button
                onClick={() => {
                  onBranchChange?.(null);
                  onCreateTaskOpen?.();
                }}
                className="p-0.5 rounded hover:bg-muted hover:text-foreground transition-colors text-muted-foreground"
                title="Create task"
              >
                <Plus className="h-3 w-3" />
              </button>
            ) : undefined
          }
        >
          Tasks
        </SectionLabel>
        {hasProject && inProgressTasks.length > 0 && (
          <ThinScrollArea viewportRef={taskListRef} viewportClassName="flex flex-col gap-px">
            {inProgressTasks.map((t) => {
              const isActive = activeView === "tasks" && selectedTaskId === t.id;
              return (
                <button
                  key={t.id}
                  onClick={() => {
                    onBranchChange?.(null);
                    onTaskSelect?.(t);
                  }}
                  title={t.title}
                  className={cn(
                    "w-full min-w-0 shrink-0 flex items-center gap-2 rounded-[5px] px-2 py-1 text-[11.5px] transition-colors overflow-hidden",
                    !isActive && "text-foreground/80 hover:bg-muted",
                    isActive && "bg-accent text-accent-foreground font-medium"
                  )}
                >
                  <span className="h-[7px] w-[7px] rounded-full shrink-0 bg-blue-500" />
                  <span className="truncate text-left flex-1">{t.title}</span>
                  {t.assigned_branch !== null && (
                    <span className="shrink-0 max-w-[64px] truncate font-mono text-[10px] text-muted-foreground">
                      {t.assigned_branch === "" ? "main" : t.assigned_branch}
                    </span>
                  )}
                </button>
              );
            })}
          </ThinScrollArea>
        )}
        <button
          onClick={() => {
            if (!hasProject) return;
            onBranchChange?.(null);
            onTasksOpen?.();
          }}
          disabled={!hasProject}
          className={cn(
            "w-full flex items-center gap-2 rounded-[5px] px-2 py-1 text-[11.5px] transition-colors",
            !hasProject && "text-muted-foreground/40 cursor-not-allowed",
            hasProject && activeView === "tasks" && !selectedTaskId
              ? "bg-accent text-accent-foreground font-medium"
              : hasProject && "text-muted-foreground hover:bg-muted hover:text-foreground"
          )}
        >
          <ListTodo className="h-3 w-3 shrink-0" />
          <span className="flex-1 text-left">All tasks</span>
          {hasProject && openTaskCount > 0 && (
            <span className="tabular-nums text-[10.5px] text-muted-foreground">{openTaskCount}</span>
          )}
        </button>
      </SidebarSection>

      {/* Schedule Section — cron tasks for the current project */}
      <SidebarSection>
        <SectionLabel
          action={
            currentProject ? (
              <button
                onClick={onCreateScheduleOpen}
                className="p-0.5 rounded hover:bg-muted hover:text-foreground transition-colors text-muted-foreground"
                title="Create scheduled task"
              >
                <Plus className="h-3 w-3" />
              </button>
            ) : undefined
          }
        >
          Schedule
        </SectionLabel>
        {currentProject && schedules && schedules.length > 0 && (
          <ThinScrollArea viewportRef={scheduleListRef} viewportClassName="flex flex-col gap-px">
            {schedules.map((s) => {
              const isActive = activeView === "schedules" && selectedScheduleId === s.id;
              return (
                <button
                  key={s.id}
                  ref={isActive ? selectedScheduleRef : undefined}
                  onClick={() => onScheduleSelect?.(s.id)}
                  className={cn(
                    "w-full min-w-0 shrink-0 flex items-center gap-2 rounded-[5px] px-2 py-1 text-[11.5px] transition-colors overflow-hidden",
                    !isActive && "text-foreground/80 hover:bg-muted",
                    isActive && "bg-accent text-accent-foreground font-medium",
                    !s.enabled && "opacity-50"
                  )}
                >
                  <ScheduleDot schedule={s} />
                  <span className="truncate text-left flex-1">{s.name}</span>
                </button>
              );
            })}
          </ThinScrollArea>
        )}
        {currentProject && schedules && schedules.length === 0 && (
          <span className="block px-2 mt-1 text-[11.5px] text-muted-foreground/60">No scheduled tasks</span>
        )}
      </SidebarSection>

      {/* Workspace Section — branches as mono tree. The section itself doesn't
          scroll; only the tree below does, so the "Workspace" label and its +
          button stay pinned like the other sections' labels. */}
      <SidebarSection className="flex-1 min-h-0 flex flex-col">
        <SectionLabel
          action={
            currentProject ? (
              <button
                onClick={onCreateWorktreeOpen}
                className="p-0.5 rounded hover:bg-muted hover:text-foreground transition-colors text-muted-foreground"
                title="Create new workspace"
              >
                <Plus className="h-3 w-3" />
              </button>
            ) : undefined
          }
        >
          Workspace
        </SectionLabel>

        <ThinScrollArea className="flex-1 flex flex-col" viewportClassName="flex-1 min-h-0">
        {/* What the server said about the list: not an error, the list is
            still the hub's record, but the user should know whose Git it
            is not. */}
        {currentProject && activeRemoteInvalid && (
          <div role="status" className="mx-1 mb-1 flex items-start gap-1.5 rounded-[3px] border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[10.5px] text-amber-700 dark:text-amber-400">
            <AlertTriangle className="mt-px h-3 w-3 shrink-0" />
            <span>Sessions target a remote this project no longer has. Pick one in the session header.</span>
          </div>
        )}
        {currentProject && staleRemoteName && (
          <div role="status" className="mx-1 mb-1 flex items-start gap-1.5 rounded-[3px] border bg-muted/60 px-2 py-1 text-[10.5px] text-muted-foreground">
            <WifiOff className="mt-px h-3 w-3 shrink-0" />
            <span>{staleRemoteName} is offline; this list may not be current.</span>
          </div>
        )}
        {currentProject && worktrees && worktrees.length > 0 && (
          <>
            <TooltipProvider delayDuration={300}>
              <div className="flex flex-col gap-px">
                {worktrees.map((wt) => {
                  const isActive = activeView === "workspace" && selectedBranch === wt.branch;
                  const branchKey = wt.branch === null ? "" : wt.branch;
                  const hasBranchDrift = wt.currentBranch !== undefined;
                  const currentBranchLabel = wt.currentBranch ?? "detached HEAD";
                  // The root workspace has no branch identity to print. "main"
                  // is a generic stand-in that reads fine alone, but beside the
                  // live branch it would look like a real comparison — so use
                  // the anchored branch the server names whenever it sends one.
                  const branchLabel = wt.branch ?? wt.expectedBranch ?? "main";
                  const liveSessions = residentSessions?.get(branchKey) ?? [];
                  const dotStatus = workspaceDotStatus(workspaceStatuses?.get(branchKey), liveSessions.length > 0);
                  const locateId = wt.branch ?? "__main__";
                  const isLocateMatch = workspaceLocate?.matchSet.has(locateId) ?? false;
                  const isLocateSelected = workspaceLocate?.selectedId === locateId;
                  // The per-machine view, from the newer field or the older
                  // one an earlier server sends (only machines holding rows).
                  const machines = wt.branch !== null
                    ? wt.machines ?? (wt.targets ? machinesFromTargets(wt.targets) : undefined)
                    : undefined;
                  // The merge badge reads the primary remote's Git. When that
                  // machine has no checkout of this workspace, its branch ref
                  // (if kept) is frozen at whatever it last held, so the
                  // numbers would describe nothing current. The coverage
                  // marker already says where it lives.
                  const mergeHolder = machines?.find((machine) => machine.serverId === mergeRepositoryServerId);
                  const mergeBadgeStale = mergeHolder?.state === "absent" || mergeHolder?.state === "error";
                  return (
                    <div
                      key={wt.branch ?? "__main__"}
                      data-locate-id={locateId}
                      className={cn(
                        "min-w-0 rounded-[3px]",
                        isActive && "bg-accent",
                        // Locate feedback: non-matches recede, matches get the
                        // hover tint + a bold label (bold alone is invisible at
                        // this size), the ↑↓ candidate gets the same accent bg
                        // a selected workspace would.
                        workspaceLocate && !isLocateMatch && "opacity-40",
                        workspaceLocate && isLocateMatch && !isLocateSelected && "bg-muted",
                        isLocateSelected && "bg-accent",
                      )}
                    >
                      <div className="group relative flex items-center min-w-0 gap-0.5 pr-1">
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <button
                              onClick={() => {
                                onBranchChange?.(wt.branch);
                                onViewChange("workspace");
                              }}
                              className={cn(
                                "flex-1 min-w-0 flex items-center gap-2 rounded-[3px] pl-2 pr-1 py-1 font-mono text-[11.5px] transition-colors overflow-hidden",
                                !isActive && "text-foreground/80 hover:bg-muted",
                                isActive && "text-accent-foreground font-medium"
                              )}
                            >
                              <StatusDot status={dotStatus} />
                              <span className={cn("truncate text-left", isLocateMatch && "text-foreground")}>
                                {workspaceLocate && isLocateMatch ? (
                                  <LocateMatchText text={branchLabel} query={workspaceLocate.query} />
                                ) : (
                                  branchLabel
                                )}
                                {hasBranchDrift && (
                                  <span className="text-amber-600 dark:text-amber-400">
                                    {" → "}{currentBranchLabel}
                                  </span>
                                )}
                              </span>
                            </button>
                          </TooltipTrigger>
                          <TooltipContent side="right">
                            {hasBranchDrift
                              ? `Workspace branch: ${branchLabel}; currently checked out: ${currentBranchLabel}`
                              : branchLabel}
                          </TooltipContent>
                        </Tooltip>
                        {/* The main workspace's anchor was captured once, from
                            whatever branch it sat on when the project was first
                            listed. Only the user can say a later switch was
                            deliberate — without this the warning can be cleared
                            only by switching back. Detached HEAD names no
                            branch, so there is nothing to adopt. */}
                        {wt.branch === null && wt.currentBranch && (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <button
                                onClick={() => onAnchorRootWorkspace?.(wt.currentBranch!)}
                                className="shrink-0 p-0.5 rounded text-amber-600 dark:text-amber-400 hover:bg-muted transition-colors"
                              >
                                <Anchor className="h-3 w-3" />
                              </button>
                            </TooltipTrigger>
                            <TooltipContent side="right">
                              {`Anchor this workspace to ${wt.currentBranch}`}
                            </TooltipContent>
                          </Tooltip>
                        )}
                        {/* Coverage: the one marker for a workspace that is
                            not on every linked machine, whatever the cause —
                            made on some only, deleted on some only, or failed
                            on one. The count is neutral because the common
                            case is deliberate; the tooltip names each machine
                            and says what the gap is, and the click opens the
                            per-remote management where any of them is fixed.
                            Not rendered, and not reserved, when every machine
                            has it. */}
                        {machines && (() => {
                          const coverage = workspaceCoverage(machines);
                          if (!coverage.missing) return null;
                          const lead = coverageTooltipLead(machines, {
                            branch: wt.branch!,
                            currentId: currentProject?.agent_mode ?? "",
                            primaryId: mergeRepositoryServerId,
                            unfinishedDelete: wt.unfinishedDelete,
                          });
                          return (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <button
                                  onClick={() => onManageWorkspaceRemotes?.(wt)}
                                  aria-label={`${branchLabel} exists on ${coverage.present} of ${coverage.total} remotes`}
                                  className="shrink-0 rounded px-0.5 font-mono text-[9.5px] tabular-nums text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
                                >
                                  {coverage.present}/{coverage.total}
                                </button>
                              </TooltipTrigger>
                              <TooltipContent side="right">
                                <div className="space-y-0.5">
                                  {lead.map((line) => <div key={line}>{line}</div>)}
                                </div>
                                <div className="mt-1.5 space-y-0.5">
                                  {machines.map((machine) => (
                                    <WorkspaceMachineLine
                                      key={machine.serverId}
                                      machine={machine}
                                      primary={machine.serverId === mergeRepositoryServerId}
                                    />
                                  ))}
                                </div>
                              </TooltipContent>
                            </Tooltip>
                          );
                        })()}
                        {wt.branch === null && mergeRootDirty && (
                          <WorkspaceDirtyDot
                            repositoryLabel={mergeRepositoryLabel}
                            onClick={() => onMergeBadgeClick?.(null)}
                          />
                        )}
                        {wt.branch !== null && mergeStatuses?.get(wt.branch) && !mergeBadgeStale && (
                          <WorkspaceMergeBadge
                            info={mergeStatuses.get(wt.branch)!}
                            repositoryLabel={mergeRepositoryLabel}
                            onClick={() => onMergeBadgeClick?.(wt.branch!)}
                          />
                        )}
                        {wt.branch === null && currentProject && (
                          <RootWorkspaceMenu
                            projectId={currentProject.id}
                            anchoredBranch={wt.expectedBranch ?? null}
                            onAnchorChange={(b) => onSetRootWorkspaceBranch?.(b)}
                          />
                        )}
                        {wt.branch !== null && currentProject && (
                          <WorkspaceRowMenu
                            projectId={currentProject.id}
                            branch={wt.branch}
                            currentTarget={
                              effectiveTarget(mergeStatuses?.get(wt.branch)) ??
                              mergeDefaultTarget ??
                              null
                            }
                            onTargetChange={(t) => onMergeTargetChange?.(wt.branch!, t)}
                            onTargetReset={() => onMergeTargetChange?.(wt.branch!, null)}
                            onDelete={() => onDeleteWorktree?.(wt)}
                            // Always there on a multi-machine project: it is
                            // the way to retry a failure or confirm an
                            // unknown, not only to fill a gap.
                            onManageRemotes={
                              onManageWorkspaceRemotes && wt.machines && wt.machines.length > 1
                                ? () => onManageWorkspaceRemotes(wt)
                                : undefined
                            }
                          />
                        )}
                      </div>
                      {liveSessions.length > 0 && (
                        <div className="ml-4 mt-px flex flex-col gap-px">
                          {liveSessions.map((session) => {
                            const sessionActive = activeView === "workspace" && selectedSessionId === session.id;
                            return (
                              <Tooltip key={session.id}>
                                <TooltipTrigger asChild>
                                  <button
                                    onClick={() => onResidentSessionSelect?.(session)}
                                    className={cn(
                                      "min-w-0 flex items-center gap-1.5 rounded-[3px] py-0.5 pl-1.5 pr-2 font-mono text-[11px] transition-colors",
                                      // The active row steps past the workspace
                                      // label it sits under — deeper indigo in
                                      // light, pure white in dark.
                                      !sessionActive && "text-foreground/70 hover:text-foreground",
                                      sessionActive && "text-[oklch(0.42_0.22_268)] dark:text-white font-medium"
                                    )}
                                  >
                                    <span className="shrink-0 text-muted-foreground/70">└</span>
                                    <ResidentSessionDot status={session.status} />
                                    <span className="truncate text-left">{session.title}</span>
                                  </button>
                                </TooltipTrigger>
                                <TooltipContent side="right">
                                  {session.kind === "preparing-review" ? `${session.title} · preparing` : session.title}
                                </TooltipContent>
                              </Tooltip>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </TooltipProvider>
          </>
        )}

        {currentProject && worktreesStale && (
          <div className="flex flex-col gap-1.5 px-2 py-1" aria-busy="true" aria-label="Loading workspaces">
            {[70, 55, 62].map((width) => (
              <div key={width} className="h-3.5 animate-pulse rounded-[3px] bg-muted" style={{ width: `${width}%` }} />
            ))}
          </div>
        )}

        {!(currentProject && worktreesStale) && (!worktrees || worktrees.length === 0) && (
          <div className="mt-0.5">
            <NavItem
              icon={<Columns3 className="h-3.5 w-3.5" />}
              label="Workspace"
              active={activeView === "workspace"}
              onClick={() => onViewChange("workspace")}
            />
          </div>
        )}
        </ThinScrollArea>
      </SidebarSection>

      {/* Bottom Section */}
      <SidebarSection>
        <div className="flex flex-col gap-0.5">
          <NavItem
            icon={<Globe className="h-3.5 w-3.5" />}
            label="Remote Servers"
            active={activeView === "remote-servers"}
            onClick={() => onViewChange("remote-servers")}
          />
          <NavItem
            icon={<Settings className="h-3.5 w-3.5" />}
            label="Settings"
            active={activeView === "settings"}
            onClick={() => onViewChange("settings")}
          />
        </div>
      </SidebarSection>
    </nav>
  );
}
