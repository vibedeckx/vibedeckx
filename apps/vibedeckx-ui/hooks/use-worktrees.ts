"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { api, type Worktree } from "@/lib/api";
import { useGlobalEventStream } from "@/hooks/global-event-stream";

export const WORKTREE_DRIFT_BACKSTOP_MS = 5 * 60_000;
// Returning to the page is a resync point, not a change notification. The two
// events that mean it — visibilitychange→visible and window focus — are
// dispatched separately, and fetchWorktrees' in-flight guard only collapses
// them while the first request is still airborne (tens of milliseconds for a
// local project), so in practice the pair became two full round-trips of a
// route that is not cheap: `git worktree prune` + `list --porcelain` + a
// registry reconciliation, or a tunnel round-trip for a remote project. A
// second return trigger this soon after a successful fetch is therefore
// dropped. Only the return triggers are gated — a long absence always
// refreshes, since the cooldown can only bite when the list was just fetched.
//
// Kept short deliberately: the pair to collapse arrives tens of milliseconds
// to a couple of seconds apart (uncovered, then clicked), so a few seconds
// buys the whole dedup, while every extra second widens the window in which a
// Git change made outside the app — the case these triggers exist for — is
// missed until the five-minute backstop.
export const RETURN_REFRESH_COOLDOWN_MS = 5_000;

/**
 * True while the worktree list can't be trusted for `scope` — a fetch is in
 * flight, or no fetch for this scope (project + target) has SUCCEEDED yet.
 * Pure — exported for tests.
 *
 * The second clause is what closes the cross-project navigation race: a
 * `setFetching(true)` from the fetch effect isn't visible to sibling effects
 * in the same commit, so a flag alone would let page.tsx's auto-select effect
 * consume a pending workspace selection against the PREVIOUS scope's
 * worktrees and fall back to the main workspace. Deriving loading from the
 * last-validated scope holds in the very render the scope changes — and keeps
 * a failed revalidation (kept seed / error stub) non-authoritative, so a
 * transient tunnel failure can never justify DROPPING a pending selection.
 */
export function isWorktreesLoading(
  fetching: boolean,
  validatedScope: string | null,
  scope: string | null,
): boolean {
  return fetching || validatedScope !== scope;
}

/** Per-machine health, flattened so a change to it counts as a list change. */
function healthKey(worktree: Worktree): string {
  const targets = (worktree.targets ?? [])
    .map((target) => `${target.targetId}:${target.label}:${target.state}:${target.status ?? ""}:${target.error ?? ""}`)
    .join("|");
  const machines = (worktree.machines ?? [])
    .map((machine) => `${machine.serverId}:${machine.name}:${machine.state}:${machine.error ?? ""}:${machine.deleted ? "d" : ""}`)
    .join("|");
  return `${targets}/${machines}`;
}

export function worktreesEqual(left: Worktree[], right: Worktree[]): boolean {
  return left.length === right.length && left.every((worktree, index) =>
    worktree.branch === right[index].branch
    && worktree.currentBranch === right[index].currentBranch
    && worktree.expectedBranch === right[index].expectedBranch
    // Health is why a row is marked; without it here a refresh that only
    // resolves (or discovers) a partial delete never reaches the sidebar.
    && healthKey(worktree) === healthKey(right[index])
  );
}

/** Keep a selected workspace reachable when an old worker renames it on a background refresh. */
export function preserveSelectedWorkspace(
  previous: Worktree[],
  incoming: Worktree[],
  selectedBranch: string | null | undefined,
): Worktree[] {
  if (selectedBranch === undefined || incoming.some((worktree) => worktree.branch === selectedBranch)) {
    return incoming;
  }
  const previousIndex = previous.findIndex((worktree) => worktree.branch === selectedBranch);
  if (previousIndex < 0) return incoming;
  const preserved = [...incoming];
  preserved.splice(Math.min(previousIndex, preserved.length), 0, previous[previousIndex]);
  return preserved;
}

// Tab-lifetime cache of the last fetched worktree list per scope
// (project + agent target). A revisited scope is seeded from it synchronously
// (render-phase, below), so cross-project navigation can apply a staged
// workspace/session selection immediately instead of waiting a network
// round-trip (remote projects list worktrees over the tunnel); the regular
// fetch then revalidates. Values are server truth from the last completed
// fetch — never the preserveSelectedWorkspace hybrid.
//
// Mirrored to sessionStorage so a page reload doesn't empty it: without that,
// the first visit to each project after a reload waits the full round-trip.
// An older entry is safe for the same reason a page-lifetime one is — a seed
// may APPLY a staged selection but never DROP one, and page.tsx re-selects
// when the fresh list no longer has the selected workspace. sessionStorage
// (not localStorage) keeps it per tab and gone with the tab.
export const WORKTREE_CACHE_STORAGE_KEY = "vibedeckx:worktree-lists:v1";
/** Most recently written scopes kept in storage; older ones fall out. */
export const WORKTREE_CACHE_MAX_SCOPES = 50;

function isWorktreeList(value: unknown): value is Worktree[] {
  return Array.isArray(value) && value.every((item) =>
    typeof item === "object" && item !== null
    && (typeof (item as Worktree).branch === "string" || (item as Worktree).branch === null));
}

function readStoredLists(): Map<string, Worktree[]> {
  const map = new Map<string, Worktree[]>();
  if (typeof window === "undefined") return map;
  try {
    const raw = window.sessionStorage.getItem(WORKTREE_CACHE_STORAGE_KEY);
    const entries: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(entries)) return map;
    for (const entry of entries) {
      if (Array.isArray(entry) && typeof entry[0] === "string" && isWorktreeList(entry[1])) {
        map.set(entry[0], entry[1]);
      }
    }
  } catch {
    // Unreadable or corrupt storage: start empty, the fetch fills it.
  }
  return map;
}

let worktreeLists: Map<string, Worktree[]> | null = null;
const worktreeListCache = {
  get(scope: string): Worktree[] | undefined {
    worktreeLists ??= readStoredLists();
    return worktreeLists.get(scope);
  },
  set(scope: string, list: Worktree[]): void {
    worktreeLists ??= readStoredLists();
    // Re-insert so Map order is write recency; the oldest fall out first.
    worktreeLists.delete(scope);
    worktreeLists.set(scope, list);
    while (worktreeLists.size > WORKTREE_CACHE_MAX_SCOPES) {
      worktreeLists.delete(worktreeLists.keys().next().value!);
    }
    if (typeof window === "undefined") return;
    try {
      window.sessionStorage.setItem(WORKTREE_CACHE_STORAGE_KEY, JSON.stringify([...worktreeLists]));
    } catch {
      // Quota or disabled storage: the in-memory copy still serves this page.
    }
  },
};

/** Test hook: forget the in-memory copy so the next read rehydrates from storage (a reload). */
export function __resetWorktreeListCacheForTests(): void {
  worktreeLists = null;
}

export interface ListWarning {
  /** The current remote could not be asked; the list is the hub's record. */
  staleRemote: { serverId: string; name: string } | null;
  /** Sessions target a remote the project no longer has. */
  activeRemoteInvalid: boolean;
}
const NO_WARNING: ListWarning = { staleRemote: null, activeRemoteInvalid: false };
// Stable identity: consumers key effects off the array (useMergeStatus).
const NO_WORKTREES: Worktree[] = [];

export function useWorktrees(
  projectId: string | null,
  selectedBranch?: string | null,
  agentMode?: string | null,
) {
  // Worktree lists are per (project, target): the server routes the fetch by
  // the project's CURRENT agent_mode, so a mode switch must invalidate the
  // list on hand — otherwise navigation gets validated against the previous
  // target's branches.
  const scope = projectId ? `${projectId}::${agentMode ?? "local"}` : null;
  const [worktrees, setWorktrees] = useState<Worktree[]>([]);
  // What the server said about the list it sent (see `WorktreeList`). Not
  // cached with the list: it describes one fetch, not the scope.
  const [listWarning, setListWarning] = useState<ListWarning>(NO_WARNING);
  const [fetching, setFetching] = useState(true);
  // The scope the current `worktrees` list was fetched for (ownership: drives
  // `stale`, seed reuse, and the error-stub decision).
  const [loadedScope, setLoadedScope] = useState<string | null>(null);
  // The scope whose fetch last SUCCEEDED (authority: drives `loading`). A
  // failed revalidation settles `fetching` but never validates, so consumers
  // keep treating the kept seed / error stub as non-authoritative.
  const [validatedScope, setValidatedScope] = useState<string | null>(null);
  // Mirror for reads inside fetchWorktrees: its deps must stay [projectId,
  // scope] (the fetch effect keys off its identity), so the state value would
  // be a stale closure there.
  const loadedScopeRef = useRef<string | null>(null);
  const markLoadedFor = (s: string | null) => {
    loadedScopeRef.current = s;
    setLoadedScope(s);
  };

  // Seed a revisited scope's list from cache DURING render — same pattern
  // as page.tsx's render-phase branch reset — so sibling effects in the very
  // first commit after a project switch already see a non-stale list.
  const [seededScope, setSeededScope] = useState<string | null>(null);
  if (scope !== seededScope) {
    setSeededScope(scope);
    // Authority never survives a scope switch — even back to a scope that
    // validated earlier this page lifetime: branches created while we were
    // away wouldn't be in that old result, so DROP decisions must wait for a
    // success in the CURRENT visit. (Same-scope failures don't clear this,
    // so a refresh failing after this visit's success keeps authority.)
    setValidatedScope(null);
    const cached = scope ? worktreeListCache.get(scope) : undefined;
    if (cached) {
      setWorktrees(cached);
      markLoadedFor(scope);
      // The project-change revalidation is about to start, but the fetch
      // effect's own setFetching(true) is invisible to sibling effects in
      // this first commit. Set it here, synchronously, or that commit exposes
      // (stale=false, loading=false) — an "authoritative" list — and
      // page.tsx's pending-apply effect would DROP a staged branch that is
      // newer than this cache instead of waiting for the fresh list.
      setFetching(true);
    }
  }
  const requestGeneration = useRef(0);
  const requestController = useRef<AbortController | null>(null);
  // Epoch ms of the last fetch that SUCCEEDED; gates the return triggers only.
  // Failures deliberately don't count: the cooldown asserts "the list on
  // screen is this fresh", and a failed fetch didn't refresh it. Stamping
  // there would let one transient error at the moment of return suppress the
  // focus refresh that follows it, and nothing is scheduled when a cooldown
  // expires — the list would stay stale until an SSE event, an explicit
  // refetch, or the five-minute backstop. Cleared when a fetch is accepted
  // (below), so the stamp only ever describes the request that last landed.
  const lastSettledAtRef = useRef(0);
  const previousSelectionRef = useRef<{ projectId: string | null; branch: string | null | undefined } | null>(null);
  const selectedBranchRef = useRef(selectedBranch);
  selectedBranchRef.current = selectedBranch;

  const fetchWorktrees = useCallback(async (background = false) => {
    if (background && requestController.current) return;
    requestController.current?.abort();
    const controller = new AbortController();
    requestController.current = controller;
    // An accepted fetch invalidates the freshness stamp up front: from here
    // until this request succeeds, nothing on screen is known to be current.
    // Without it an earlier success would keep gating the return triggers
    // through a failed load — including one for a different scope (project A
    // succeeded, project B's load failed) or one that a change notification
    // asked for, which is exactly when a return refresh must be allowed.
    lastSettledAtRef.current = 0;
    const generation = requestGeneration.current;
    if (!projectId || !scope) {
      requestController.current = null;
      setWorktrees([]);
      setListWarning(NO_WARNING);
      markLoadedFor(null);
      setValidatedScope(null);
      setFetching(false);
      return;
    }

    if (!background) setFetching(true);
    // No list of this scope on hand (first visit, nothing cached): ask the
    // hub for its own record too. It answers without the tunnel round-trip
    // and the worker's Git, so it usually lands well before the full list.
    // It is shown the way a cache seed is — owned (stale=false) but never
    // validated, so it may APPLY a staged selection and never DROP one — and
    // it is not cached: the cache holds full lists only.
    if (!background && loadedScopeRef.current !== scope) {
      void api.getProjectWorktreeRegistryList(projectId, controller.signal)
        .then((provisional) => {
          if (!provisional || generation !== requestGeneration.current) return;
          // The full list (or a cache seed) got here first: it outranks this.
          if (requestController.current !== controller || loadedScopeRef.current === scope) return;
          setWorktrees(provisional);
          markLoadedFor(scope);
        })
        .catch(() => { /* aborted or failed: the full list still comes */ });
    }
    let succeeded = false;
    try {
      const list = await api.getProjectWorktreeList(projectId, undefined, controller.signal);
      if (generation !== requestGeneration.current) return;
      const data = list.worktrees;
      worktreeListCache.set(scope, data);
      setValidatedScope(scope);
      setListWarning((previous) => {
        const next = { staleRemote: list.stale ?? null, activeRemoteInvalid: list.activeRemoteInvalid === true };
        return previous.staleRemote?.serverId === next.staleRemote?.serverId
          && previous.activeRemoteInvalid === next.activeRemoteInvalid ? previous : next;
      });
      succeeded = true;
      setWorktrees((previous) => {
        const next = background
          ? preserveSelectedWorkspace(previous, data, selectedBranchRef.current)
          : data;
        return worktreesEqual(previous, next) ? previous : next;
      });
    } catch (error) {
      if (generation !== requestGeneration.current) return;
      if (error instanceof Error && error.name === "AbortError") return;
      console.error("Failed to fetch worktrees:", error);
      // A background health refresh must not erase a valid workspace list on a
      // transient network failure — and neither should a failed revalidation
      // of a cache-seeded list (the seed is a better answer than the stub).
      if (!background && loadedScopeRef.current !== scope) {
        setWorktrees([{ branch: null }]);
      }
    } finally {
      if (generation !== requestGeneration.current || requestController.current !== controller) return;
      if (succeeded) lastSettledAtRef.current = Date.now();
      markLoadedFor(scope);
      if (!background) setFetching(false);
      requestController.current = null;
    }
  }, [projectId, scope]);

  /**
   * The single entry point for "the user came back". Both signals below feed
   * it because neither subsumes the other — `focus` alone misses a window that
   * was uncovered without being clicked (and mobile backgrounding), while
   * `visibilitychange` alone misses alt-tabbing to another app with the window
   * still on screen — but they mean the same thing, so only the first one
   * through fetches. Gating here rather than inside fetchWorktrees keeps every
   * other caller unthrottled: the scope load, the selection refresh, the SSE
   * handlers (a `taskCompleted` is a change notification and must never be
   * dropped), the backstop poll, and the explicit `refetch()`.
   */
  const refreshOnReturn = useCallback(() => {
    if (Date.now() - lastSettledAtRef.current < RETURN_REFRESH_COOLDOWN_MS) return;
    void fetchWorktrees(true);
  }, [fetchWorktrees]);

  useEffect(() => {
    void fetchWorktrees();
    return () => {
      requestController.current?.abort();
      requestController.current = null;
      requestGeneration.current += 1;
    };
  }, [fetchWorktrees]);

  // Selecting another workspace is a natural point to verify its physical
  // checkout. Do not duplicate the initial/scope-change fetch above.
  useEffect(() => {
    const previous = previousSelectionRef.current;
    previousSelectionRef.current = { projectId: scope, branch: selectedBranch };
    if (
      previous
      && previous.projectId === scope
      && previous.branch !== selectedBranch
    ) {
      void fetchWorktrees(true);
    }
  }, [scope, selectedBranch, fetchWorktrees]);

  // Agent turns and executors are the normal sources of Git changes. Refresh
  // when they finish instead of spawning Git processes every few seconds.
  useGlobalEventStream((event) => {
    if (!projectId || event.projectId !== projectId) return;
    const terminalSessionStatus = event.type === "session:status"
      && (event.status === "stopped" || event.status === "error");
    if (
      event.type === "session:taskCompleted"
      || event.type === "executor:stopped"
      || terminalSessionStatus
    ) {
      void fetchWorktrees(true);
    }
  });

  // External Git commands may not produce an app event. Refresh immediately
  // when the user returns, then retain a low-frequency visible-tab backstop.
  useEffect(() => {
    let timer: number | null = null;
    const stop = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const start = () => {
      stop();
      timer = window.setInterval(() => void fetchWorktrees(true), WORKTREE_DRIFT_BACKSTOP_MS);
    };
    const onFocus = () => refreshOnReturn();
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        refreshOnReturn();
        start();
      } else {
        stop();
      }
    };

    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    if (document.visibilityState === "visible") start();
    return () => {
      stop();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [fetchWorktrees, refreshOnReturn]);

  const refetch = useCallback(() => fetchWorktrees(false), [fetchWorktrees]);

  // Narrower than `loading`: true only while the list on hand belongs to a
  // DIFFERENT scope (the cross-project/cross-target navigation window — a
  // never-visited scope has no cached seed, so it lasts until the fetch
  // lands). Same-scope refetches keep it false.
  const stale = loadedScope !== scope;
  return {
    // Derived, not reset: the previous scope's list stays in state (the fetch
    // and seed logic own it), but nothing outside ever sees it. Exposing it
    // showed the wrong project's workspaces in the sidebar and sent merge
    // status requests for its branch names against the new project.
    worktrees: stale ? NO_WORKTREES : worktrees,
    loading: isWorktreesLoading(fetching, validatedScope, scope),
    stale,
    /**
     * What the server said about the list on hand: an unreachable current
     * remote, an unlinked `agent_mode`. It describes a completed fetch, so it
     * is shown only once one has succeeded for THIS scope — a seeded or
     * provisional list owns the scope (stale=false) before that, and the
     * state still holds the previous scope's warning then.
     */
    listWarning: validatedScope === scope ? listWarning : NO_WARNING,
    refetch,
  };
}
