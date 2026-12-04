"use client";

import { useCallback, useState } from "react";
import { Check, FolderGit2, FolderSearch, Loader2, Search, Server, X } from "lucide-react";
import {
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { api, type ProjectReference } from "@/lib/api";
import type { ReferencedProject, ReferencedProjectRef } from "@/lib/project-references";
import { cn } from "@/lib/utils";

/** Why a project can't be picked, or null when it can. */
function blockedReason(ref: ProjectReference, crossRemoteEnabled: boolean): string | null {
  if (ref.same_machine) return null;
  if (!crossRemoteEnabled) return `Only on ${ref.machine}; cross-remote access is not available on this server`;
  if (ref.access === "unavailable") return `Only on ${ref.machine}, where cross-remote access is off`;
  return null;
}

/**
 * "Project" (Reference project): the composer's entry for pointing the next message at
 * another of the user's projects, so its directory never has to be looked up
 * and typed. Same submenu shape as Select task; picks toggle and keep the menu
 * open. The picked projects ride along as a `<vprojects>` block
 * (lib/project-references.ts).
 *
 * A project on the session's own machine is just a path. One that lives only
 * on another machine is readable through cross-remote access alone, so picking
 * it also grants that machine — visibly, as its Remote access chip.
 */
export function ReferenceProjectMenuItem({
  projectId,
  sessionId,
  selected,
  onToggle,
  grantedServerIds,
  crossRemoteEnabled,
  disabled,
}: {
  projectId: string | null;
  /** The conversation on screen, if one exists: projects are located from the machine it runs on. */
  sessionId: string | null;
  selected: ReferencedProject[];
  onToggle: (ref: ProjectReference, select: boolean) => void;
  /** The grant chips on screen: a project on several machines resolves to one already granted. */
  grantedServerIds: string[];
  /** False where the server offers no cross-remote grants; other-machine projects are then unreadable. */
  crossRemoteEnabled: boolean;
  disabled?: boolean;
}) {
  const [refs, setRefs] = useState<ProjectReference[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [query, setQuery] = useState("");

  // Fetched on each open, like Select task: links and machine tiers change in
  // Settings, and most users never open this menu.
  const grantedKey = grantedServerIds.join(",");
  const load = useCallback(() => {
    if (!projectId) return;
    setLoadError(false);
    api.getProjectReferences(projectId, { grantedServerIds: grantedKey ? grantedKey.split(",") : [], sessionId })
      .then(setRefs)
      .catch(() => setLoadError(true));
  }, [projectId, sessionId, grantedKey]);

  const term = query.trim().toLowerCase();
  const visible = (refs ?? []).filter((r) => !term || r.name.toLowerCase().includes(term));

  return (
    <DropdownMenuSub onOpenChange={(open) => { if (open) { setQuery(""); load(); } }}>
      <DropdownMenuSubTrigger disabled={disabled || !projectId}>
        <FolderGit2 className="mr-2 size-4" />
        {/* Short on purpose: with the count badge it must stay narrower than the
            menu's widest row, or picking a project would resize the menu. */}
        Project
        {selected.length > 0 && (
          <span className="ml-auto rounded-full bg-sky-500/15 px-1.5 text-[11px] font-medium text-sky-700 dark:text-sky-300">
            {selected.length}
          </span>
        )}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-[280px] p-1">
        <div className="px-2 pt-1.5 pb-2">
          <div className="text-sm font-medium">Reference project</div>
          <div className="text-xs text-muted-foreground">Tell the agent where another project lives</div>
        </div>
        <div className="relative px-1 pb-1">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-[60%] text-muted-foreground" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            // The menu's typeahead would otherwise eat the keystrokes.
            onKeyDown={(e) => { if (e.key !== "Escape") e.stopPropagation(); }}
            placeholder="Filter projects"
            aria-label="Filter projects"
            className="h-7 w-full rounded-md border bg-transparent pr-2 pl-7 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
        </div>
        <DropdownMenuSeparator />
        <div className="max-h-72 overflow-y-auto">
          {refs === null && !loadError && (
            <div className="flex items-center gap-2 px-2 py-3 text-sm text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" /> Loading projects…
            </div>
          )}
          {loadError && <div className="px-2 py-3 text-sm text-muted-foreground">Could not load projects.</div>}
          {refs !== null && !loadError && visible.length === 0 && (
            <div className="flex flex-col items-center gap-2 px-4 py-5 text-center">
              <div className="flex size-9 items-center justify-center rounded-full bg-muted">
                <FolderSearch className="size-4 text-muted-foreground" />
              </div>
              <div className="text-sm font-medium">{refs.length === 0 ? "No other projects" : "No matching projects"}</div>
              {refs.length === 0 && (
                <div className="text-xs text-muted-foreground">Your other projects show up here once they are linked to a machine.</div>
              )}
            </div>
          )}
          {visible.map((ref) => {
            const isSelected = selected.some((s) => s.id === ref.id);
            const blocked = blockedReason(ref, crossRemoteEnabled);
            return (
              <DropdownMenuItem
                key={ref.id}
                role="menuitemcheckbox"
                aria-checked={isSelected}
                // A picked project stays removable even if it has since become unreachable.
                disabled={blocked !== null && !isSelected}
                // Keep the menu open: picking two projects should take two clicks.
                onSelect={(e) => {
                  e.preventDefault();
                  onToggle(ref, !isSelected);
                }}
                className="gap-2.5 py-1.5"
              >
                <FolderGit2 className="size-4 shrink-0 text-muted-foreground" />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">{ref.name}</span>
                  {blocked ? (
                    <span className="truncate text-[11px] text-muted-foreground">{blocked}</span>
                  ) : (
                    <span className="flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground">
                      {!ref.same_machine && (
                        <span
                          className="flex shrink-0 items-center gap-1"
                          title={ref.access === "needs_grant" ? `Picking this grants remote access to ${ref.machine}` : undefined}
                        >
                          <Server className="size-3" />
                          {ref.machine}
                          {!ref.machine_online && " (offline)"}
                          <span aria-hidden>·</span>
                        </span>
                      )}
                      <span className="truncate font-mono" title={ref.path}>{ref.path}</span>
                    </span>
                  )}
                </span>
                <Check className={cn("size-4 shrink-0 text-sky-600 dark:text-sky-400", !isSelected && "invisible")} />
              </DropdownMenuItem>
            );
          })}
        </div>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** The projects the next message refers to, each removable by its own ✕. One-shot: cleared on send. */
export function ReferencedProjectChips({
  projects,
  onRemove,
}: {
  projects: ReferencedProject[];
  onRemove: (project: ReferencedProject) => void;
}) {
  if (projects.length === 0) return null;
  // Bare pills: the composer owns the shared chip row.
  return (
    <>
      {projects.map((project) => (
        <button
          key={project.id}
          type="button"
          onClick={() => onRemove(project)}
          title={project.same_machine ? project.path : `${project.machine} · ${project.path}`}
          className="inline-flex max-w-44 shrink-0 items-center gap-1.5 rounded-full bg-sky-500/10 px-2.5 py-0.5 text-xs font-medium text-sky-700 transition-colors hover:bg-sky-500/20 dark:text-sky-300"
        >
          <FolderGit2 className="size-3 shrink-0" />
          <span className="truncate">{project.name}</span>
          <X className="size-3 shrink-0" />
        </button>
      ))}
    </>
  );
}

/** The `<vprojects>` block on a user message's header: which projects the message referred to. */
export function ReferencedProjectsMeta({ refs }: { refs: ReferencedProjectRef[] }) {
  return (
    <span className="flex min-w-0 items-baseline gap-1 text-xs font-normal text-muted-foreground">
      <FolderGit2 className="h-3 w-3 shrink-0 self-center" />
      <span className="flex min-w-0 items-baseline gap-1 truncate">
        {refs.map((ref, i) => (
          <span key={`${ref.name}:${ref.path}`} className="truncate" title={ref.local ? ref.path : `${ref.machine} · ${ref.path}`}>
            {ref.name}
            {i < refs.length - 1 && ","}
          </span>
        ))}
      </span>
    </span>
  );
}
