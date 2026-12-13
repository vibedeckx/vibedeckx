"use client";

/**
 * Opening a session at a content-search hit so the user SEES the hit.
 *
 * - `RevealContext` names the target entry and query while a reveal is
 *   active; `RevealEntryScope` wraps each rendered message so a card can ask
 *   "am I the target?" via `useMessageReveal()`.
 * - `RevealableText` replaces the cards' `text.substring(0, N)` truncation:
 *   unchanged normally; on the target it shows the N characters around the
 *   hit with the hit as `<mark data-reveal-hit>`. `useRevealOpen` opens the
 *   enclosing `<details>` for as long as the reveal lasts.
 * - Messages that render their own text (markdown chat messages) get the
 *   matched words highlighted in place via the CSS Custom Highlight API
 *   (`::highlight(vdx-reveal-hit)`, styled at runtime — see
 *   ensureRevealHighlightStyle), without touching React's DOM.
 * - `RevealFallbackPanel` is the last resort, when the hit is not on screen
 *   at all (a tool input's key name, an uncovered collapsed card): the hit's
 *   text, centred on the hit, above the message.
 * - `ConversationRevealController` runs the sequence: overlay → (one history
 *   request if needed) → stop stick-to-bottom → scroll the mark into view →
 *   final correction after the layout goes quiet (or a fixed 3 s deadline
 *   that content changes do NOT extend) → highlight.
 */
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { useStickToBottomContext } from "use-stick-to-bottom";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import type { AgentMessage } from "@/hooks/use-agent-session";
import { clearReveal, type RevealRequest } from "@/lib/session-reveal";
import { entryReadableText, findQuery, imagePayloadSpans, windowAroundHit } from "@/lib/entry-readable-text";

export interface ActiveReveal {
  entryIndex: number;
  query: string;
  /** No card rendered a mark: show the fallback panel above the message. */
  fallback: boolean;
}

export const RevealContext = createContext<ActiveReveal | null>(null);
const EntryIndexContext = createContext<number | null>(null);

export function RevealEntryScope({ entryIndex, children }: { entryIndex: number; children: ReactNode }) {
  return <EntryIndexContext.Provider value={entryIndex}>{children}</EntryIndexContext.Provider>;
}

/** The query when the enclosing message is the reveal target, else null. */
export function useMessageReveal(): string | null {
  const reveal = useContext(RevealContext);
  const entryIndex = useContext(EntryIndexContext);
  return reveal && entryIndex !== null && reveal.entryIndex === entryIndex ? reveal.query : null;
}

/**
 * `open` for a `<details>` that holds `text`: forced open while it holds the
 * reveal target's hit, otherwise left to the card's default.
 */
export function useRevealOpen(text: string | null | undefined): boolean | undefined {
  const query = useMessageReveal();
  return query !== null && typeof text === "string" && findQuery(text, query) >= 0 ? true : undefined;
}

export function RevealableText({ text, limit, ellipsis = "..." }: { text: string; limit: number; ellipsis?: string }) {
  const query = useMessageReveal();
  const window = query !== null ? windowAroundHit(text, query, limit) : null;
  if (!window) return <>{text.length > limit ? text.substring(0, limit) + ellipsis : text}</>;
  return (
    <>
      {window.clippedStart && "…"}
      {window.before}
      <mark data-reveal-hit="" className="rounded-sm bg-amber-300/70 text-foreground dark:bg-amber-500/50">{window.hit}</mark>
      {window.after}
      {window.clippedEnd && "…"}
    </>
  );
}

const FALLBACK_PANEL_CHARS = 400;

/**
 * The text the panel shows: the readable text when it holds the hit; else —
 * a hit only a structured field's JSON form holds, such as a tool input's key
 * name (`file_path`), which the search deliberately still matches — the
 * entry's JSON, exactly as the backend excerpt falls back to it.
 */
function fallbackWindow(message: AgentMessage, query: string) {
  const readable = entryReadableText(message);
  const window = windowAroundHit(readable, query, FALLBACK_PANEL_CHARS);
  if (window) return { window, text: readable };
  let json = "";
  try {
    json = JSON.stringify(message) ?? "";
  } catch {
    json = "";
  }
  const escaped = JSON.stringify(query.trim()).slice(1, -1);
  return { window: windowAroundHit(json, escaped, FALLBACK_PANEL_CHARS), text: readable };
}

export function RevealFallbackPanel({ message, query }: { message: AgentMessage; query: string }) {
  const { window, text } = fallbackWindow(message, query);
  return (
    <div data-reveal-fallback="" className="mb-1 ml-11 rounded-md border border-amber-500/40 bg-amber-500/5 p-2">
      <p className="mb-1 conv-text-xs font-medium text-muted-foreground">Matched content</p>
      <p className="whitespace-pre-wrap break-words conv-text-xs text-foreground/90">
        {window ? (
          <>
            {window.clippedStart && "…"}
            {window.before}
            <mark data-reveal-hit="" className="rounded-sm bg-amber-300/70 text-foreground dark:bg-amber-500/50">{window.hit}</mark>
            {window.after}
            {window.clippedEnd && "…"}
          </>
        ) : (
          text.slice(0, FALLBACK_PANEL_CHARS)
        )}
      </p>
    </div>
  );
}

/** Layout quiet time that counts as "settled" around the target. */
export const REVEAL_QUIET_MS = 300;
/** Hard cap from the merge; content changes never extend it. */
export const REVEAL_DEADLINE_MS = 3_000;
/** How long a highlighted target stays highlighted. */
export const REVEAL_HIGHLIGHT_MS = 2_000;
/** Cards return to normal after this, or as soon as the user scrolls. */
export const REVEAL_LINGER_MS = 30_000;
/** A navigation that never lands on the session gives up. */
export const REVEAL_NAVIGATION_TIMEOUT_MS = 20_000;

export interface ConversationRevealControllerProps {
  request: RevealRequest | null;
  /** The session the conversation view is asked to show (URL). */
  requestedSessionId: string | null;
  /** The session the hook has actually loaded. */
  loadedSessionId: string | null;
  /** The loaded session's history is committed and on screen. */
  ready: boolean;
  entryIndices: number[];
  revealEntry: (entryIndex: number, opts: { signal?: AbortSignal }) => Promise<"ok" | "missing" | "cancelled">;
  contentRef: React.RefObject<HTMLElement | null>;
  onActiveChange: (reveal: ActiveReveal | null) => void;
}

/** CSS Custom Highlight name for a hit inside a message's own rendered text. */
export const REVEAL_TEXT_HIGHLIGHT = "vdx-reveal-hit";

/**
 * The highlight's colours. Injected at runtime rather than kept in
 * globals.css: the production CSS pipeline (Turbopack's parser) rejects the
 * `::highlight()` pseudo-element and fails the build, while every browser
 * that has the Highlight API parses it fine.
 */
const REVEAL_HIGHLIGHT_STYLE_ID = "vdx-reveal-hit-style";
const REVEAL_HIGHLIGHT_CSS = `::highlight(${"vdx-reveal-hit"}) { background-color: rgb(252 211 77 / 0.7); color: inherit; }
.dark ::highlight(${"vdx-reveal-hit"}) { background-color: rgb(245 158 11 / 0.5); }`;
function ensureRevealHighlightStyle(): void {
  if (typeof document === "undefined" || document.getElementById(REVEAL_HIGHLIGHT_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = REVEAL_HIGHLIGHT_STYLE_ID;
  style.textContent = REVEAL_HIGHLIGHT_CSS;
  document.head.appendChild(style);
}

type HighlightRegistry = { set(name: string, value: unknown): void; delete(name: string): void };
function highlightRegistry(): { registry: HighlightRegistry; Highlight: new (...ranges: Range[]) => unknown } | null {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  const Highlight = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (!css?.highlights || !Highlight) return null;
  ensureRevealHighlightStyle();
  return { registry: css.highlights, Highlight };
}

function isRendered(node: Node): boolean {
  const parent = node.parentElement;
  if (!parent) return false;
  // UI embedded in message text (paste chips, file cards, card headers).
  if (parent.closest("[data-reveal-ignore]")) return false;
  // Inside a closed <details>, only the summary is on screen.
  const details = parent.closest("details");
  if (details && !details.open && !parent.closest("summary")) return false;
  return true;
}

/**
 * The first on-screen occurrence of `query` in an entry's rendered text, as a
 * DOM Range — for messages that render their own markup (markdown chat
 * text), where the hit can be highlighted in place without touching the
 * React-owned DOM. Matches may span text nodes (inline code, emphasis).
 */
export function findTextHit(entry: Element, query: string): Range | null {
  const needle = query.trim();
  if (!needle || typeof document === "undefined") return null;
  const nodes: Text[] = [];
  const starts: number[] = [];
  let text = "";
  // Only the message's own text (`data-reveal-text` containers), never its
  // chrome — the "You" label, buttons, badges.
  // Skipped text (ignored UI, a closed <details>) and scope ends leave a
  // separator no query contains, so a match never spans what was skipped —
  // while adjacent text nodes (inline markdown) still join seamlessly.
  const SEPARATOR = "\u0000";
  const separate = () => {
    if (text && !text.endsWith(SEPARATOR)) text += SEPARATOR;
  };
  for (const scope of entry.querySelectorAll("[data-reveal-text]")) {
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const value = node.nodeValue ?? "";
      if (!value) continue;
      if (!isRendered(node)) {
        separate();
        continue;
      }
      nodes.push(node as Text);
      starts.push(text.length);
      text += value;
    }
    separate();
  }
  if (nodes.length === 0) return null;
  // Image data the search never matched (data URIs, imageBase64) is skipped.
  const payloads = imagePayloadSpans(text);
  const payloadAt = (at: number, end: number) => payloads.find(([start, stop]) => at < stop && end > start);
  const locate = (offset: number): { node: Text; offset: number } => {
    let index = 0;
    while (index + 1 < nodes.length && starts[index + 1] <= offset) index++;
    return { node: nodes[index], offset: offset - starts[index] };
  };
  for (let from = 0, guard = 0; guard < 50; guard++) {
    const relative = findQuery(text.slice(from), needle);
    if (relative < 0) return null;
    const at = from + relative;
    // Inside image data: jump past the whole payload, however many copies
    // of the query it holds.
    const payload = payloadAt(at, at + needle.length);
    if (payload) {
      from = payload[1];
      continue;
    }
    const start = locate(at);
    const end = locate(at + needle.length - 1);
    const range = document.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset + 1);
    // Laid-out text has client rects; jsdom has no layout at all.
    if (typeof range.getClientRects !== "function" || range.getClientRects().length > 0) return range;
    from = at + needle.length;
  }
  return null;
}

/**
 * Centre a range's own box (not its parent element's, which for a long
 * message can be screens tall, or one long code line wide) in each
 * scrollable ancestor up to `outer`, innermost first: vertically always,
 * horizontally when the match lies outside the ancestor's visible width.
 */
export function scrollRangeIntoView(range: Range, outer: HTMLElement | null): void {
  if (typeof range.getBoundingClientRect !== "function") return;
  let node: HTMLElement | null = range.startContainer.parentElement;
  while (node) {
    const style = getComputedStyle(node);
    const scrollsY = node === outer || (node.scrollHeight > node.clientHeight && /(auto|scroll)/.test(style.overflowY));
    const scrollsX = node.scrollWidth > node.clientWidth && /(auto|scroll)/.test(style.overflowX);
    if (scrollsY || scrollsX) {
      const box = range.getBoundingClientRect();
      const frame = node.getBoundingClientRect();
      if (scrollsY) node.scrollTop += box.top + box.height / 2 - (frame.top + node.clientHeight / 2);
      if (scrollsX && (box.left < frame.left || box.right > frame.left + node.clientWidth)) {
        node.scrollLeft += box.left + box.width / 2 - (frame.left + node.clientWidth / 2);
      }
    }
    if (node === outer) break;
    node = node.parentElement;
  }
}

function hitIn(container: HTMLElement | null, entryIndex: number): HTMLElement | null {
  const entry = container?.querySelector<HTMLElement>(`[data-entry-index="${entryIndex}"]`);
  return entry?.querySelector<HTMLElement>("[data-reveal-hit]") ?? null;
}

const nextFrame = () => new Promise<void>((resolve) => {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => resolve());
  else setTimeout(resolve, 0);
});

export function ConversationRevealController({
  request,
  requestedSessionId,
  loadedSessionId,
  ready,
  entryIndices,
  revealEntry,
  contentRef,
  onActiveChange,
}: ConversationRevealControllerProps) {
  const { stopScroll, scrollRef } = useStickToBottomContext();
  // The overlay is up exactly while the store holds a request: finishing
  // (done, missing, cancelled) clears it.
  const runRef = useRef<{ id: number; abort: AbortController; matched: boolean; started: boolean } | null>(null);
  const lingerCleanupRef = useRef<(() => void) | null>(null);
  const latest = useRef({ entryIndices, revealEntry, onActiveChange, stopScroll });
  useLayoutEffect(() => {
    latest.current = { entryIndices, revealEntry, onActiveChange, stopScroll };
  });

  const endLinger = useCallback(() => {
    lingerCleanupRef.current?.();
    lingerCleanupRef.current = null;
  }, []);

  const finish = useCallback((id: number, outcome: "done" | "missing" | "cancelled") => {
    const run = runRef.current;
    if (!run || run.id !== id) return;
    run.abort.abort();
    runRef.current = null;
    if (outcome !== "done") latest.current.onActiveChange(null);
    clearReveal(id);
    if (outcome === "missing") toast.error("Couldn't find that message in the session");
  }, []);

  // A new request supersedes whatever is running; one that never lands on
  // its session gives up.
  useEffect(() => {
    if (!request) return;
    if (runRef.current?.id === request.id) return;
    runRef.current?.abort.abort();
    endLinger();
    latest.current.onActiveChange(null);
    // The budget runs from the request, not from this mount: a request left
    // behind by an unmounted view must not fire long after the click.
    const remaining = REVEAL_NAVIGATION_TIMEOUT_MS - (performance.now() - request.requestedAt);
    if (remaining <= 0) {
      clearReveal(request.id);
      return;
    }
    runRef.current = { id: request.id, abort: new AbortController(), matched: false, started: false };
    const timer = setTimeout(() => {
      // Navigation never landed (blocked, or the user went elsewhere): drop
      // the request quietly.
      if (runRef.current?.id === request.id && !runRef.current.started) finish(request.id, "cancelled");
    }, remaining);
    return () => clearTimeout(timer);
  }, [request, endLinger, finish]);

  useEffect(() => {
    const run = runRef.current;
    if (!run || !request || run.id !== request.id) return;
    // Navigating away from the target session (after reaching it) cancels:
    // the view never drags the user back.
    // A null id mid-navigation (cross-project jumps pass through one) is
    // not "away" until the target has actually been reached.
    if (requestedSessionId !== request.sessionId) {
      if (run.matched && (requestedSessionId !== null || run.started)) finish(run.id, "cancelled");
      return;
    }
    run.matched = true;
    if (run.started || !ready || loadedSessionId !== request.sessionId) return;
    run.started = true;
    const { id } = run;
    const signal = run.abort.signal;
    void (async () => {
      const present = latest.current.entryIndices.includes(request.entryIndex);
      const outcome = present ? "ok" : await latest.current.revealEntry(request.entryIndex, { signal });
      if (signal.aborted || runRef.current?.id !== id) return;
      if (outcome !== "ok") {
        finish(id, outcome);
        return;
      }
      // From here to the end, stick-to-bottom must let go — the same signal
      // a user scrolling up sends — or the merged history's layout churn
      // drags the view back to the bottom.
      latest.current.stopScroll();
      const deadline = performance.now() + REVEAL_DEADLINE_MS;
      latest.current.onActiveChange({ entryIndex: request.entryIndex, query: request.query, fallback: false });
      // Let the cards re-render with the reveal (marks, open <details>).
      await nextFrame();
      await nextFrame();
      if (signal.aborted || runRef.current?.id !== id) return;
      if (!contentRef.current?.querySelector(`[data-entry-index="${request.entryIndex}"]`)) {
        finish(id, "missing");
        return;
      }
      const highlights = highlightRegistry();
      // Clear the in-place highlight on any way out — cancel, a newer
      // request, unmount — except a completed reveal, whose linger owns it.
      let completed = false;
      signal.addEventListener("abort", () => {
        if (!completed) highlights?.registry.delete(REVEAL_TEXT_HIGHLIGHT);
      });
      const entryEl = () => contentRef.current?.querySelector<HTMLElement>(`[data-entry-index="${request.entryIndex}"]`) ?? null;
      // Where the hit is on screen: a card's own <mark>, else the matched
      // words in the message's rendered text (highlighted in place), else
      // nothing — only then the "Matched content" panel.
      const locate = (): { el: Element; range?: Range } | null => {
        const mark = hitIn(contentRef.current, request.entryIndex);
        if (mark) return { el: mark };
        const entry = entryEl();
        // Without the Highlight API an in-place hit could not be marked:
        // fall through to the panel, which always renders a mark.
        const range = entry && highlights ? findTextHit(entry, request.query) : null;
        return range ? { el: range.startContainer.parentElement ?? entry!, range } : null;
      };
      if (!locate()) {
        latest.current.onActiveChange({ entryIndex: request.entryIndex, query: request.query, fallback: true });
        // The panel always renders a mark; wait (bounded) for it to commit.
        for (let frame = 0; frame < 10 && !hitIn(contentRef.current, request.entryIndex); frame++) {
          await nextFrame();
          if (signal.aborted || runRef.current?.id !== id) return;
        }
      }
      const scrollToHit = () => {
        latest.current.stopScroll();
        const hit = locate();
        // Re-located every time: markdown renders in phases and replaces the
        // text nodes a previous range pointed into.
        if (hit?.range && highlights) highlights.registry.set(REVEAL_TEXT_HIGHLIGHT, new highlights.Highlight(hit.range));
        (hit?.el ?? entryEl())?.scrollIntoView({ block: "center" });
        // The element may be far taller than the match: refine on the range.
        if (hit?.range) scrollRangeIntoView(hit.range, scrollRef.current);
      };
      scrollToHit();
      // Settle: quiet for REVEAL_QUIET_MS, or the fixed deadline, whichever
      // comes first. Layout changes re-aim at the hit but never move the
      // deadline.
      await new Promise<void>((resolve) => {
        let quietTimer: ReturnType<typeof setTimeout> | undefined;
        const armQuiet = () => {
          if (quietTimer) clearTimeout(quietTimer);
          quietTimer = setTimeout(done, REVEAL_QUIET_MS);
        };
        const observer = typeof ResizeObserver !== "undefined" && contentRef.current
          ? new ResizeObserver(() => {
            scrollToHit();
            armQuiet();
          })
          : null;
        const deadlineTimer = setTimeout(() => done(), Math.max(0, deadline - performance.now()));
        function done() {
          if (quietTimer) clearTimeout(quietTimer);
          clearTimeout(deadlineTimer);
          observer?.disconnect();
          signal.removeEventListener("abort", done);
          resolve();
        }
        signal.addEventListener("abort", done);
        if (observer && contentRef.current) observer.observe(contentRef.current);
        armQuiet();
      });
      if (signal.aborted || runRef.current?.id !== id) return;
      scrollToHit();
      const entry = contentRef.current?.querySelector<HTMLElement>(`[data-entry-index="${request.entryIndex}"]`);
      entry?.setAttribute("data-reveal-highlight", "");
      const highlightTimer = setTimeout(() => entry?.removeAttribute("data-reveal-highlight"), REVEAL_HIGHLIGHT_MS);
      completed = true;
      finish(id, "done");
      // Cards keep showing the hit until the user scrolls away or 30 s pass.
      const scroller = scrollRef.current;
      const userScroll = () => endLinger();
      const lingerTimer = setTimeout(endLinger, REVEAL_LINGER_MS);
      scroller?.addEventListener("wheel", userScroll, { passive: true });
      scroller?.addEventListener("touchmove", userScroll, { passive: true });
      scroller?.addEventListener("keydown", userScroll);
      lingerCleanupRef.current = () => {
        clearTimeout(lingerTimer);
        clearTimeout(highlightTimer);
        entry?.removeAttribute("data-reveal-highlight");
        highlights?.registry.delete(REVEAL_TEXT_HIGHLIGHT);
        scroller?.removeEventListener("wheel", userScroll);
        scroller?.removeEventListener("touchmove", userScroll);
        scroller?.removeEventListener("keydown", userScroll);
        latest.current.onActiveChange(null);
      };
    })();
  }, [request, requestedSessionId, ready, loadedSessionId, contentRef, scrollRef, finish, endLinger]);

  // Leaving the session ends the linger as well.
  useEffect(() => {
    if (lingerCleanupRef.current) endLinger();
  }, [loadedSessionId, endLinger]);

  // Unmount (or StrictMode's simulated one) drops the run but not the
  // request: a remount on the way to the target picks it up afresh, and the
  // request's own deadline still bounds it.
  useEffect(() => () => {
    runRef.current?.abort.abort();
    runRef.current = null;
    endLinger();
  }, [endLinger]);

  if (!request) return null;
  const cancel = () => {
    const run = runRef.current;
    if (run) finish(run.id, "cancelled");
    else clearReveal(request.id);
  };
  return (
    <div
      data-reveal-overlay=""
      className="absolute inset-0 z-30 flex items-center justify-center bg-background/70 backdrop-blur-[1px]"
    >
      <div className="flex items-center gap-3 rounded-lg border bg-popover px-4 py-3 text-sm shadow-md">
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        <span>Jumping to message…</span>
        <Button type="button" variant="ghost" size="sm" onClick={cancel}>Cancel</Button>
      </div>
    </div>
  );
}

/**
 * A card's `<details>`, opened while it holds the reveal target's hit in
 * `text`; otherwise exactly the card's own `<details>` (default `open` kept).
 */
export function RevealDetails({
  text,
  open,
  className,
  children,
}: {
  text: string | null | undefined;
  open?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const reveal = useRevealOpen(text);
  return <details className={className} open={reveal ?? open}>{children}</details>;
}
