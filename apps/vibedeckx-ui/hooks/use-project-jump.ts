"use client";

import { useCallback, useRef } from "react";
import { toast } from "sonner";
import type { Project } from "@/lib/api";

/**
 * Project lookup for cross-project jumps (notification click, quick switcher).
 *
 * The local list can be behind — the project was created on another machine
 * while this tab's event stream was down — so a miss re-syncs once before
 * giving up, and giving up says so rather than leaving the click with no
 * effect.
 *
 * The re-sync makes the jump asynchronous, so it can finish after the user has
 * already gone somewhere else. Each jump takes a ticket from `beginJump()`; a
 * lookup whose ticket was superseded resolves to null — the synced list still
 * lands, but the stale jump neither switches the page nor reports a failure
 * nobody is waiting for. Navigation that is not itself a jump (the sidebar)
 * calls `cancelPendingJump()` for the same reason.
 */
export function useProjectJump(
  projects: Project[],
  syncProjects: () => Promise<Project[] | null>,
) {
  const jumpSeqRef = useRef(0);
  const beginJump = useCallback(() => {
    const seq = ++jumpSeqRef.current;
    return () => seq === jumpSeqRef.current;
  }, []);

  // The user navigated some other way (sidebar project/workspace/view): any
  // lookup still syncing is no longer what they are waiting for.
  const cancelPendingJump = useCallback(() => {
    jumpSeqRef.current += 1;
  }, []);

  const findProject = useCallback(async (
    projectId: string,
    isCurrentJump: () => boolean,
  ): Promise<Project | null> => {
    const known = projects.find((p) => p.id === projectId);
    if (known) return known;
    const fresh = await syncProjects();
    if (!isCurrentJump()) return null;
    const found = fresh?.find((p) => p.id === projectId) ?? null;
    if (!found) {
      toast.warning(fresh
        ? "Project not found — it may have been deleted"
        : "Couldn't load that project. Check your connection and try again.");
    }
    return found;
  }, [projects, syncProjects]);

  return { beginJump, cancelPendingJump, findProject };
}
