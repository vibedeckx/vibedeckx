"use client";

/**
 * Search the text of session transcripts — separate from Cmd+K (titles,
 * workspaces), opened from Cmd+K's last row or ⌘⇧K / Ctrl+Shift+K.
 *
 * Enter searches; once results for the typed query are on screen, ↑↓ move
 * between excerpts and Enter opens the selected one at its message. The
 * search scans transcripts on each machine (seconds on a cold cache), so the
 * dialog shows a clear "searching" state and aborts superseded requests.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, MessageSquare, Search } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  searchSessionContent,
  type ContentSearchMatch,
  type ContentSearchResponse,
  type ContentSearchScope,
  type ContentSearchSession,
} from "@/lib/api";
import { findQuery, splitOnHits } from "@/lib/entry-readable-text";
import { MatchKindIcon } from "./match-kind-icon";

export interface ContentSearchOpenTarget {
  session: ContentSearchSession;
  match: ContentSearchMatch;
  query: string;
}

export interface ContentSearchDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Current project; absent → the dialog searches all projects. */
  projectId: string | null;
  /** Searched immediately on open (from Cmd+K); empty opens a blank dialog. */
  initialQuery?: string;
  /** Changes with every open so the same initial query searches again. */
  openNonce?: number;
  /**
   * Opened straight from ⌘K, whose backdrop vanished in the same commit:
   * show this backdrop at full strength at once instead of fading it in from
   * clear, so the page does not flash bright between the two dialogs.
   */
  continueBackdrop?: boolean;
  onOpenMatch: (target: ContentSearchOpenTarget) => void;
}

type SearchState =
  | { kind: "idle" }
  | { kind: "searching"; query: string }
  | { kind: "done"; query: string; scope: ContentSearchScope; result: ContentSearchResponse }
  | { kind: "error"; query: string };

function relativeTime(ms: number | null): string {
  if (!ms) return "";
  const diff = Date.now() - ms;
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

const KIND_LABELS: Record<string, string> = {
  user: "You",
  assistant: "Agent",
  thinking: "Thinking",
  system: "System",
  error: "Error",
  approval: "Approval",
};

export function kindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? kind;
}

export function Highlighted({ text, query }: { text: string; query: string }) {
  return (
    <>
      {splitOnHits(text, query).map((part, index) => part.hit
        ? <mark key={index} className="rounded-sm bg-amber-300/60 px-0.5 text-foreground dark:bg-amber-500/40">{part.text}</mark>
        : <span key={index}>{part.text}</span>)}
    </>
  );
}

/** Characters kept before the first hit, so it is on screen in a one-line row. */
const EXCERPT_LEAD_CHARS = 40;

/**
 * An excerpt as one line: whitespace collapsed (line breaks, indentation),
 * and started shortly before the first hit so the end-truncated row still
 * shows it.
 */
export function excerptLine(excerpt: string, query: string): string {
  const line = excerpt.replace(/\s+/g, " ").trim();
  const at = findQuery(line, query);
  if (at <= EXCERPT_LEAD_CHARS) return line;
  const start = line.lastIndexOf(" ", at - EXCERPT_LEAD_CHARS + 10);
  const from = start > 0 && start < at ? start + 1 : at - EXCERPT_LEAD_CHARS;
  return `…${line.slice(from).replace(/^…/, "")}`;
}

/** One-line summary of the machines/projects the search could not cover. */
export function incompleteSummary(incomplete: ContentSearchResponse["incomplete"]): string | null {
  if (incomplete.length === 0) return null;
  const byReason = new Map<string, Set<string>>();
  for (const entry of incomplete) {
    const reason = entry.reason === "not searched" || entry.reason === "timed out" ? "timed out" : entry.reason;
    const names = byReason.get(reason) ?? new Set<string>();
    names.add(reason === "timed out" ? entry.projectName : entry.machineName);
    byReason.set(reason, names);
  }
  const parts: string[] = [];
  for (const [reason, names] of byReason) {
    const list = [...names];
    const who = list.length <= 2 ? list.join(", ") : `${list.length} ${reason === "timed out" ? "projects" : "machines"}`;
    if (reason === "timed out") parts.push(`${who} not fully searched (time limit)`);
    else if (reason === "offline") parts.push(`${who} offline`);
    else if (reason === "worker too old") parts.push(`${who} needs a newer worker`);
    else parts.push(`${who} could not be searched`);
  }
  return `Partial results: ${parts.join("; ")}.`;
}

export function ContentSearchDialog({
  open, onOpenChange, projectId, initialQuery = "", openNonce = 0, continueBackdrop = false, onOpenMatch,
}: ContentSearchDialogProps) {
  const [query, setQuery] = useState(initialQuery);
  const [scope, setScope] = useState<ContentSearchScope>(projectId ? "project" : "all");
  const [state, setState] = useState<SearchState>({ kind: "idle" });
  const [selected, setSelected] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const runSearch = useCallback(async (q: string, searchScope: ContentSearchScope) => {
    const trimmed = q.trim();
    abortRef.current?.abort();
    if (!trimmed) {
      setState({ kind: "idle" });
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setState({ kind: "searching", query: trimmed });
    try {
      const result = await searchSessionContent(
        { query: trimmed, scope: searchScope, ...(searchScope === "project" && projectId ? { projectId } : {}) },
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      setState({ kind: "done", query: trimmed, scope: searchScope, result });
      setSelected(0);
    } catch {
      if (controller.signal.aborted) return;
      setState({ kind: "error", query: trimmed });
    }
  }, [projectId]);

  // Each open starts fresh: scope back to the current project, the Cmd+K
  // term (if any) searched right away.
  const [prevOpenKey, setPrevOpenKey] = useState<string | null>(null);
  const openKey = open ? `${openNonce}` : null;
  if (openKey !== prevOpenKey) {
    setPrevOpenKey(openKey);
    if (open) {
      setQuery(initialQuery);
      setScope(projectId ? "project" : "all");
      setState({ kind: "idle" });
      setSelected(0);
    }
  }
  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      return;
    }
    if (initialQuery.trim()) void runSearch(initialQuery, projectId ? "project" : "all");
    // Only on the open transition.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, openNonce]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const flat = useMemo(() => {
    if (state.kind !== "done") return [] as Array<{ session: ContentSearchSession; match: ContentSearchMatch }>;
    return state.result.sessions.flatMap((session) => session.matches.map((match) => ({ session, match })));
  }, [state]);

  useEffect(() => {
    listRef.current?.querySelector(`[data-result-index="${selected}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const changeScope = (next: ContentSearchScope) => {
    if (next === scope) return;
    setScope(next);
    // Re-run the term already searched (or being searched) in the new scope.
    const searched = state.kind === "idle" ? query : state.query;
    if (searched.trim()) void runSearch(searched, next);
  };

  const openAt = (index: number) => {
    const item = flat[index];
    if (!item || state.kind !== "done") return;
    onOpenMatch({ session: item.session, match: item.match, query: state.query });
  };

  const resultsAreForQuery = state.kind === "done" && state.query === query.trim() && state.scope === scope;

  // Bound to the search input only: a focused result or scope button keeps
  // its own Enter/Space activation (opening THAT result, switching scope).
  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" && flat.length > 0) {
      event.preventDefault();
      setSelected((index) => Math.min(flat.length - 1, index + 1));
    } else if (event.key === "ArrowUp" && flat.length > 0) {
      event.preventDefault();
      setSelected((index) => Math.max(0, index - 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (resultsAreForQuery && flat.length > 0) openAt(selected);
      else void runSearch(query, scope);
    }
  };

  let flatIndex = 0;
  const summary = state.kind === "done" ? incompleteSummary(state.result.incomplete) : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="top-[max(1rem,calc(50%_-_240px))] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-2xl"
        showCloseButton={false}
        overlayClassName={continueBackdrop ? "data-[state=open]:animate-none!" : undefined}
      >
        <DialogTitle className="sr-only">Search session content</DialogTitle>
        <DialogDescription className="sr-only">Search the full text of agent session transcripts</DialogDescription>
        <div className="flex items-center gap-2 border-b px-3">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
          <input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Search session content… (Enter to search)"
            aria-label="Search session content"
            maxLength={256}
            className="h-12 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
          <div role="radiogroup" aria-label="Scope" className="flex shrink-0 rounded-md border p-0.5 text-xs">
            {([["project", "This project"], ["all", "All projects"]] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={scope === value}
                disabled={value === "project" && !projectId}
                onClick={() => changeScope(value)}
                className={cn(
                  "rounded px-2 py-1 transition-colors disabled:opacity-40",
                  scope === value ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <div ref={listRef} className="max-h-[400px] overflow-y-auto" role="listbox" aria-label="Matches">
          {state.kind === "idle" && (
            <p className="px-4 py-6 text-center text-sm text-muted-foreground">
              Type a term and press Enter to search the text of every session.
            </p>
          )}
          {state.kind === "searching" && (
            <div className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground" data-searching="">
              <Loader2 className="h-4 w-4 animate-spin" />
              Searching sessions… (the first search on a machine can take a few seconds)
            </div>
          )}
          {state.kind === "error" && (
            <div className="flex items-center justify-between gap-2 px-4 py-3 text-sm text-destructive">
              <span>Search failed.</span>
              <Button variant="link" size="sm" className="h-auto p-0 text-destructive" onClick={() => void runSearch(state.query, scope)}>
                Retry
              </Button>
            </div>
          )}
          {state.kind === "done" && state.result.sessions.length === 0 && (
            <p className="px-4 py-6 text-center text-sm text-muted-foreground">
              No sessions mention &ldquo;{state.query}&rdquo;.
            </p>
          )}
          {state.kind === "done" && state.result.sessions.map((session) => (
            <div key={session.id} className="border-b last:border-b-0 py-1">
              <div className="flex items-center gap-2 px-3 pt-1.5 pb-1 text-xs">
                <MessageSquare className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate font-medium text-foreground">
                  <Highlighted text={session.title ?? "Untitled session"} query={state.query} />
                </span>
                <span className="ml-auto shrink-0 text-muted-foreground">
                  {state.scope === "all" && `${session.projectName} · `}
                  {session.branch ?? "main"} · {session.hitCount} {session.hitCount === 1 ? "hit" : "hits"}
                  {session.lastActiveAt ? ` · ${relativeTime(session.lastActiveAt)}` : ""}
                </span>
              </div>
              {session.matches.map((match) => {
                const index = flatIndex++;
                return (
                  <button
                    key={`${session.id}-${match.entryIndex}`}
                    type="button"
                    role="option"
                    aria-selected={index === selected}
                    data-result-index={index}
                    onMouseMove={() => setSelected(index)}
                    onClick={() => openAt(index)}
                    className={cn(
                      "flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs",
                      index === selected ? "bg-accent text-accent-foreground" : "hover:bg-accent/50",
                    )}
                  >
                    {/* The conversation's icon for this kind of message (same
                        width for all, so every excerpt starts at the same x);
                        one line per excerpt so every row has the same height. */}
                    <MatchKindIcon kind={match.kind} agentType={session.agentType} label={kindLabel(match.kind)} />
                    <span className="min-w-0 flex-1 truncate text-foreground/90" data-excerpt="">
                      <Highlighted text={excerptLine(match.excerpt, state.query)} query={state.query} />
                    </span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
        {state.kind === "done" && (summary || state.result.truncated) && (
          <div className="border-t px-3 py-1.5 text-[11px] text-muted-foreground" data-incomplete="">
            {state.result.truncated && <span>Showing the top {state.result.sessions.length} sessions. </span>}
            {summary}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
