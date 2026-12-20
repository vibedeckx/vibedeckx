"use client";

import { useEffect, useState, useCallback, useRef } from "react";
import { ChevronDown, Pencil, Trash2, Check, X, Star } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Hint } from "@/components/ui/hint";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import {
  listBranchSessions,
  renameSession,
  deleteSession,
  setSessionFavorited,
  api,
  type BranchSessionSummary,
} from "@/lib/api";
import { useGlobalEventStream } from "@/hooks/global-event-stream";

// How long after creation we assume a session's AI title may still be
// generating. Within this window an untitled session shows the "Generating
// title…" loader; past it, an untitled session is treated as permanently
// untitled and shows its timestamp. Comfortably above the ~1–2s typical
// generation latency and aligned with the parent's pending-title safety net.
const TITLE_GENERATION_WINDOW_MS = 30_000;

// While the trigger is still waiting on a title, refetch the list once after
// this long. Both push channels (global SSE `session:title`, per-session WS
// `titleUpdated`) are one-shot and unreplayed, so if both missed — or the list
// request that would have carried the title was slow or failed — this is the
// only path left that can recover it before the loader times out.
const TITLE_FALLBACK_REFETCH_MS = 8_000;

/** Client clock for ordering pushed titles against list requests. */
function clientNow(): number {
  return Date.now();
}

/** Identity of the workspace a fetched session list belongs to. */
function workspaceListKey(projectId: string, branch: string | null): string {
  // `:` is unambiguous: a git refname cannot contain one.
  return `${projectId}:${branch ?? ""}`;
}

interface SessionHistoryDropdownProps {
  projectId: string;
  branch: string | null;
  currentSessionId: string | null;
  /** Bumping this value forces a session-list refresh (used after the
   *  backend writes an AI-generated title). */
  refreshKey?: number;
  /** When set, the matching session renders a "Generating title…" loader
   *  instead of its persisted title. Cleared once the AI title arrives. */
  pendingTitleSessionId?: string | null;
  /** WS-delivered AI title for a session whose row in `sessions` may still
   *  hold the older snippet title. Used as an optimistic display value to
   *  bridge the gap between WS arrival and the async list refresh — without
   *  it the snippet briefly flashes before the AI title settles in. */
  aiTitleOverride?: { sessionId: string; title: string; at?: number } | null;
  onSwitch: (sessionId: string) => void;
  onDelete?: (sessionId: string, remaining: BranchSessionSummary[]) => void;
}

export function SessionHistoryDropdown({
  projectId,
  branch,
  currentSessionId,
  refreshKey,
  pendingTitleSessionId,
  aiTitleOverride,
  onSwitch,
  onDelete,
}: SessionHistoryDropdownProps) {
  const [sessions, setSessions] = useState<BranchSessionSummary[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingValue, setEditingValue] = useState("");
  const [open, setOpen] = useState(false);
  // Session awaiting delete confirmation. Held as the full summary (not just
  // the id) so the dialog can keep showing its title while the row animates
  // out of the reloaded list underneath.
  const [pendingDelete, setPendingDelete] = useState<BranchSessionSummary | null>(null);
  // Schedules proposed from the session awaiting delete, so the dialog can
  // say they'll lose their source link. Retention holds don't block a manual
  // delete — this is the only place the user hears about them.
  const [pendingDeleteSchedules, setPendingDeleteSchedules] = useState<{ sessionId: string; count: number } | null>(null);
  const pendingDeleteId = pendingDelete?.id ?? null;
  useEffect(() => {
    if (!pendingDeleteId) return;
    let stale = false;
    api.getSchedules(projectId).then(
      (schedules) => {
        if (stale) return;
        const count = schedules.filter((s) => s.source_session_id === pendingDeleteId).length;
        setPendingDeleteSchedules({ sessionId: pendingDeleteId, count });
      },
      () => undefined,
    );
    return () => {
      stale = true;
    };
  }, [projectId, pendingDeleteId]);
  const sourcedScheduleCount =
    pendingDeleteSchedules?.sessionId === pendingDeleteId ? pendingDeleteSchedules.count : 0;
  // Sessions whose row has landed in the list but is still awaiting its AI
  // title — surfaced via the self-heal refetch below the moment we observe a
  // freshly-appeared, untitled row. Drives the "Generating title…" loader so
  // the trigger doesn't flash the created_at timestamp while generation runs.
  const [awaitingTitleId, setAwaitingTitleId] = useState<string | null>(null);

  // Titles pushed to this window, keyed by session id, independent of the
  // fetched list. The global `session:title` event is the reliable carrier: its
  // SSE stream is already open when a session is created, whereas the session's
  // own WS (the `titleUpdated` → `aiTitleOverride` path) can still be
  // connecting when a fast title lands, and that broadcast is never replayed.
  // Both are sent only after the title is persisted, so an entry here is
  // final — it is shown immediately and never waits for the list to confirm it.
  // A `null` title is one the user cleared.
  //
  // Newest wins against the list: each entry carries when it reached this
  // client (`at`), the list carries when its request was SENT
  // (`listRequestedAt`). A list requested before the event can't revert the
  // title; one requested after it is authoritative and corrects an entry made
  // stale by an event this window missed (e.g. a rename in another window
  // while this one's SSE was down).
  const [liveTitles, setLiveTitles] = useState<Record<string, { title: string | null; at: number }>>({});
  const [listRequestedAt, setListRequestedAt] = useState(0);
  const liveTitlesRef = useRef(liveTitles);
  useEffect(() => {
    liveTitlesRef.current = liveTitles;
  }, [liveTitles]);
  useGlobalEventStream((event) => {
    if (event.type !== "session:title" || typeof event.sessionId !== "string") return;
    const sessionId = event.sessionId;
    const trimmed = typeof event.title === "string" ? event.title.trim() : "";
    const at = Date.now();
    setLiveTitles((prev) => ({ ...prev, [sessionId]: { title: trimmed || null, at } }));
  });

  // `reloadToken` is the explicit "re-fetch the list now" signal, bumped only
  // from user events (opening the menu, the Refresh item). Funnelling event
  // refetches through one token — rather than each event/effect calling
  // listBranchSessions() itself — means several bumps in a single commit batch
  // into one token change, i.e. one fetch.
  const [reloadToken, setReloadToken] = useState(0);
  const reload = useCallback(() => setReloadToken((t) => t + 1), []);

  // The single data-fetching Effect: keep `sessions` synchronized with the
  // server for the current (projectId, branch). Re-runs on a workspace switch,
  // when an AI title arrives (refreshKey), or on an explicit reload(). The
  // `ignore` cleanup discards stale responses, so a rapid A→B→A switch can't
  // render the wrong branch's list out of order — the data-fetch race condition
  // from https://react.dev/learn/you-might-not-need-an-effect#fetching-data.
  //
  // Note it deliberately does NOT depend on `currentSessionId`: switching to a
  // session already in the list doesn't change the list, and that dependency
  // was what fanned a single workspace switch into ~4 identical requests. A
  // brand-new session's row arrives via `refreshKey` once its title is written;
  // until then the parent shows a "Generating title…" loader, so the row's
  // absence is already covered without a refetch here.
  // The workspace whose fetch has settled. Until it matches the current one,
  // `sessions` still describes a DIFFERENT workspace, so "the session isn't in
  // it" means "its list hasn't arrived", not "it doesn't exist" — the
  // distinction the self-heal below has to make. Set on failure too: a settled
  // failure leaves the list wrong in a way the self-heal can legitimately
  // retry, whereas a request still in flight is nothing to react to.
  const [settledKey, setSettledKey] = useState<string | null>(null);
  const listKey = workspaceListKey(projectId, branch);

  useEffect(() => {
    let ignore = false;
    const requestedAt = Date.now();
    listBranchSessions(projectId, branch)
      .then((data) => {
        if (ignore) return;
        setSessions(data.sessions);
        setListRequestedAt(requestedAt);
        setSettledKey(workspaceListKey(projectId, branch));
      })
      .catch((e) => {
        if (ignore) return;
        console.error("[SessionHistoryDropdown] refresh failed:", e);
        setSettledKey(workspaceListKey(projectId, branch));
      });
    return () => {
      ignore = true;
    };
  }, [projectId, branch, refreshKey, reloadToken]);

  // Self-heal a stale list: when the displayed session isn't in our fetched
  // list, refetch once so its row appears. This covers a commander-spawned
  // session auto-surfaced into the open window — its one-shot `titleUpdated` WS
  // broadcast (the usual `refreshKey` trigger) isn't replayed to subscribers
  // that attach after it fires, so this window can miss it and the trigger would
  // otherwise sit on a "Generating title…" placeholder (via `!currentSession`)
  // until the user manually opens the menu. A ref guard ensures we only attempt
  // one refetch per missing session id, so a session that genuinely never lands
  // (cross-branch / remote edge cases) can't spin an infinite refetch loop. We
  // fetch inline (rather than via reload()) so setSessions stays inside the
  // async callback — a synchronous setState here would cascade re-renders.
  const missingSessionReloadRef = useRef<string | null>(null);
  useEffect(() => {
    if (!currentSessionId) return;
    // Wait for this workspace's own list. Every workspace switch that also
    // changes the session would otherwise self-heal against the PREVIOUS
    // workspace's list — the session is legitimately absent from it — turning
    // one navigation into two identical requests.
    if (settledKey !== listKey) return;
    if (sessions.some((s) => s.id === currentSessionId)) {
      missingSessionReloadRef.current = null;
      return;
    }
    if (missingSessionReloadRef.current === currentSessionId) return;
    missingSessionReloadRef.current = currentSessionId;
    const healingId = currentSessionId;
    let ignore = false;
    const requestedAt = Date.now();
    listBranchSessions(projectId, branch)
      .then((data) => {
        if (ignore) return;
        setSessions(data.sessions);
        setListRequestedAt(requestedAt);
        setSettledKey(workspaceListKey(projectId, branch));
        // A self-healed row that landed without a title is a freshly
        // created/surfaced session whose AI title generation is still in
        // flight (its one-shot `titleUpdated` either hasn't fired yet or won't
        // be replayed to this late subscriber). Mark it so the trigger keeps
        // showing the loader instead of flashing the created_at timestamp.
        const landed = data.sessions.find((s) => s.id === healingId);
        const titled =
          !!landed &&
          (!!liveTitlesRef.current[landed.id]?.title ||
            aiTitleOverride?.sessionId === landed.id ||
            !!(landed.title && landed.title.trim().length > 0));
        if (landed && !titled) setAwaitingTitleId(healingId);
      })
      .catch((e) => {
        if (!ignore)
          console.error("[SessionHistoryDropdown] missing-session refresh failed:", e);
      });
    return () => {
      ignore = true;
    };
  }, [currentSessionId, sessions, projectId, branch, listKey, settledKey, aiTitleOverride]);

  // The marker needs no explicit clear-on-resolve / clear-on-switch effect:
  // `isAwaitingTitle` already returns false once the row has a resolved title
  // (so the loader yields to the real title on the next render), and it only
  // matches its own session id (so a stale marker can't affect a different
  // current session). The one case left is a title that never arrives — handle
  // that with a single safety timeout so the loader can't spin forever.
  useEffect(() => {
    if (!awaitingTitleId) return;
    const captured = awaitingTitleId;
    const timer = setTimeout(() => {
      setAwaitingTitleId((prev) => (prev === captured ? null : prev));
    }, TITLE_GENERATION_WINDOW_MS);
    return () => clearTimeout(timer);
  }, [awaitingTitleId]);

  const handleRename = async (id: string, next: string) => {
    const title = next.trim().length > 0 ? next.trim() : null;
    try {
      await renameSession(id, title);
      setSessions((prev) => prev.map((s) => (s.id === id ? { ...s, title } : s)));
      // Outrank any earlier pushed title (e.g. the AI one) for this session.
      const at = clientNow();
      setLiveTitles((prev) => ({ ...prev, [id]: { title, at } }));
      setEditingId(null);
      toast.success("Renamed");
    } catch (e) {
      toast.error("Rename failed");
      console.error(e);
    }
  };

  const handleToggleFavorite = async (id: string, prevTs: number | null) => {
    const next = prevTs == null;
    const nextTs = next ? Date.now() : null;
    setSessions((prev) =>
      prev.map((s) => (s.id === id ? { ...s, favorited_at: nextTs } : s))
    );
    try {
      await setSessionFavorited(id, next);
    } catch (e) {
      setSessions((prev) =>
        prev.map((s) => (s.id === id ? { ...s, favorited_at: prevTs } : s))
      );
      toast.error(next ? "Favorite failed" : "Unfavorite failed");
      console.error(e);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await deleteSession(id);
      const remaining = sessions.filter((s) => s.id !== id);
      setSessions(remaining);
      onDelete?.(id, remaining);
      toast.success("Deleted");
    } catch (e) {
      toast.error("Delete failed");
      console.error(e);
    }
  };

  // The title to show for a session. The newest pushed value — a global
  // `session:title` event, the user's own rename, or the WS-delivered AI
  // title — wins over the list unless the list was requested after it.
  const resolvedTitle = (sessionId: string, row?: BranchSessionSummary): string | null => {
    const live = liveTitles[sessionId];
    const ws =
      aiTitleOverride && aiTitleOverride.sessionId === sessionId
        ? { title: aiTitleOverride.title, at: aiTitleOverride.at ?? 0 }
        : undefined;
    const pushed = live && ws ? (ws.at > live.at ? ws : live) : (live ?? ws);
    if (pushed && (!row || pushed.at >= listRequestedAt)) return pushed.title;
    return row?.title && row.title.trim().length > 0 ? row.title : null;
  };

  const label = (s: BranchSessionSummary): string => {
    const title = resolvedTitle(s.id, s);
    if (title) return title;
    return s.updated_at
      ? new Date(s.updated_at).toLocaleString()
      : new Date(s.created_at).toLocaleString();
  };

  const isTitlePending = (sessionId: string) =>
    pendingTitleSessionId !== null && pendingTitleSessionId === sessionId;

  // Does this session have a displayable title yet? (Pushed, WS-delivered, or
  // persisted in the list.)
  const hasResolvedTitle = (s: BranchSessionSummary): boolean => !!resolvedTitle(s.id, s);

  // Show the "Generating title…" loader (instead of the bare timestamp) while a
  // session has no resolved title yet AND a title is still incoming — either the
  // parent explicitly armed it (first-message send path) or the self-heal
  // refetch flagged it as a freshly-appeared untitled row (`awaitingTitleId`).
  // The latter covers commander-surfaced sessions, which the parent can't arm
  // (session id + messages land in one commit, so its arming effect's
  // prev-session guard never fires). Older untitled sessions fall through to
  // their timestamp.
  const isAwaitingTitle = (s: BranchSessionSummary): boolean =>
    !hasResolvedTitle(s) && (isTitlePending(s.id) || awaitingTitleId === s.id);

  const currentSession = sessions.find((s) => s.id === currentSessionId);
  // Treat "we have a session id but the local list hasn't caught up" as
  // pending — covers the brief window after a freshly created or freshly
  // switched-to session, where currentSession would otherwise be undefined
  // and the trigger would fall through to "History". Once the row lands but is
  // still untitled, `isAwaitingTitle` keeps the loader up (rather than flashing
  // the timestamp) until its AI title arrives.
  // A title that has already arrived is shown even before the list lands.
  const currentTitle = currentSessionId !== null ? resolvedTitle(currentSessionId, currentSession) : null;
  const triggerPending =
    currentSessionId !== null &&
    !currentTitle &&
    (!currentSession || isAwaitingTitle(currentSession));
  // No currentSessionId → user is in the placeholder state after clicking
  // New Conversation; show "New Session" rather than "History".
  const triggerLabel = currentTitle
    ?? (currentSession
      ? label(currentSession)
      : currentSessionId === null
        ? "New Session"
        : "History");

  // Last resort while the trigger waits: refetch once per session. The timer
  // is cancelled the moment a title arrives (triggerPending goes false).
  const fallbackRefetchRef = useRef<string | null>(null);
  useEffect(() => {
    if (!triggerPending || currentSessionId === null) return;
    if (fallbackRefetchRef.current === currentSessionId) return;
    const sessionId = currentSessionId;
    const timer = setTimeout(() => {
      fallbackRefetchRef.current = sessionId;
      reload();
    }, TITLE_FALLBACK_REFETCH_MS);
    return () => clearTimeout(timer);
  }, [triggerPending, currentSessionId, reload]);
  const triggerTitle = triggerPending ? "Generating title…" : triggerLabel;

  return (
    <>
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        // Refetch because the user opened the menu — an event, not a render
        // side-effect, so it belongs in the handler rather than an Effect.
        if (next) reload();
      }}
    >
      <Hint label={triggerTitle}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 text-xs gap-1 w-[200px] justify-start"
          >
            {triggerPending ? (
              <span
                className="block h-3 flex-1 rounded-sm bg-accent animate-pulse"
                role="status"
                aria-label="Generating title"
              />
            ) : (
              <span className="truncate flex-1 text-left">{triggerLabel}</span>
            )}
            <ChevronDown className="h-3 w-3 flex-shrink-0" />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="start" className="w-80 max-h-96 overflow-y-auto">
        {sessions.length === 0 && (
          <div className="px-2 py-3 text-xs text-muted-foreground">No history yet.</div>
        )}
        {sessions.map((s) => {
          const isCurrent = s.id === currentSessionId;
          const editing = editingId === s.id;
          return (
            <DropdownMenuItem
              key={s.id}
              onSelect={(e) => {
                if (editing) e.preventDefault();
                else if (!isCurrent) onSwitch(s.id);
              }}
              // While a rename is in progress, keep focus in the <Input>. Radix
              // menu items focus themselves on pointer-move (see react-menu Item
              // onPointerMove), which would blur the input the moment the cursor
              // twitches — over this row or over any other session row. The
              // item's own handler is gated on `!event.defaultPrevented`, so
              // preventing default on every row while `editingId` is set
              // suppresses the focus-steal menu-wide (padding included).
              onPointerMove={
                editingId !== null ? (e) => e.preventDefault() : undefined
              }
              className={`flex items-center gap-2 group ${
                isCurrent ? "bg-accent text-accent-foreground" : ""
              }`}
            >
              <div className="flex-1 min-w-0">
                {editing ? (
                  <div className="flex items-center gap-1">
                    <Input
                      value={editingValue}
                      onChange={(e) => setEditingValue(e.target.value)}
                      onKeyDown={(e) => {
                        // Stop the keystroke before it bubbles to Radix's menu
                        // Content, whose typeahead search (react-menu
                        // handleTypeaheadSearch) would otherwise move focus to a
                        // matching item and eject the cursor from this input.
                        e.stopPropagation();
                        if (e.key === "Enter") void handleRename(s.id, editingValue);
                        if (e.key === "Escape") setEditingId(null);
                      }}
                      autoFocus
                      className="h-6 text-xs"
                    />
                    <button
                      type="button"
                      aria-label="Save rename"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleRename(s.id, editingValue);
                      }}
                    >
                      <Check className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      aria-label="Cancel rename"
                      onClick={(e) => {
                        e.stopPropagation();
                        setEditingId(null);
                      }}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ) : isAwaitingTitle(s) ? (
                  <div className="py-0.5" title="Generating title…">
                    <span
                      className="block h-3 w-40 rounded-sm bg-accent animate-pulse"
                      role="status"
                      aria-label="Generating title"
                    />
                  </div>
                ) : (
                  <div
                    className="truncate text-xs"
                    title={`${
                      s.updated_at
                        ? new Date(s.updated_at).toLocaleString()
                        : new Date(s.created_at).toLocaleString()
                    } • ${s.entry_count ?? 0} messages • status: ${s.status} • model: ${s.model ?? "Default"}`}
                  >
                    {label(s)}
                  </div>
                )}
              </div>
              {!editing && (
                <div className="flex items-center gap-1">
                  <div className="opacity-0 group-hover:opacity-100 flex items-center gap-1">
                    <button
                      type="button"
                      aria-label="Rename conversation"
                      onClick={(e) => {
                        e.stopPropagation();
                        setEditingId(s.id);
                        setEditingValue(resolvedTitle(s.id, s) ?? "");
                      }}
                      className="p-1 hover:bg-muted rounded"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      aria-label="Delete conversation"
                      onClick={(e) => {
                        e.stopPropagation();
                        // Close the menu before opening the confirm dialog —
                        // two stacked Radix modal layers fight over focus and
                        // body pointer-events.
                        setOpen(false);
                        setPendingDelete(s);
                      }}
                      className="p-1 hover:bg-muted rounded text-destructive"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                  <button
                    type="button"
                    aria-label={s.favorited_at != null ? "Unfavorite conversation" : "Favorite conversation"}
                    title={s.favorited_at != null ? "Unfavorite" : "Favorite"}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleToggleFavorite(s.id, s.favorited_at ?? null);
                    }}
                    className={`p-1 hover:bg-muted rounded ${
                      s.favorited_at != null
                        ? "opacity-100 text-yellow-500"
                        : "opacity-0 group-hover:opacity-100 text-muted-foreground"
                    }`}
                  >
                    <Star
                      className={`h-3 w-3 ${s.favorited_at != null ? "fill-current" : ""}`}
                    />
                  </button>
                </div>
              )}
            </DropdownMenuItem>
          );
        })}
        {sessions.length > 0 && <DropdownMenuSeparator />}
        <DropdownMenuItem onSelect={() => reload()} className="text-xs text-muted-foreground">
          Refresh
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    <AlertDialog
      open={pendingDelete !== null}
      onOpenChange={(dialogOpen) => {
        if (!dialogOpen) setPendingDelete(null);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete conversation?</AlertDialogTitle>
          <AlertDialogDescription>
            {pendingDelete ? (
              <>
                <span className="font-medium text-foreground">
                  {label(pendingDelete)}
                </span>{" "}
                and its message history will be permanently deleted. This cannot
                be undone.
                {sourcedScheduleCount > 0 && (
                  <span className="mt-2 block">
                    {sourcedScheduleCount === 1
                      ? "1 scheduled task was created from this conversation. It keeps running, but will no longer link back here."
                      : `${sourcedScheduleCount} scheduled tasks were created from this conversation. They keep running, but will no longer link back here.`}
                  </span>
                )}
              </>
            ) : null}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            className={cn(buttonVariants({ variant: "destructive" }), "border-transparent")}
            onClick={() => {
              if (pendingDelete) void handleDelete(pendingDelete.id);
              setPendingDelete(null);
            }}
          >
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    </>
  );
}
