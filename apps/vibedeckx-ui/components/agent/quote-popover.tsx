"use client";

import { useEffect, useRef, useState } from "react";
import { Quote } from "lucide-react";

/**
 * Format a free-form selection as a Markdown blockquote. Each line is
 * prefixed with "> " so multi-line selections render as a single quote
 * block. A trailing blank line is appended so the caret lands on a fresh
 * line below the quote.
 */
export function formatAsQuote(text: string): string {
  return text.replace(/\r?\n/g, "\n").split("\n").map((l) => `> ${l}`).join("\n") + "\n\n";
}

export function appendQuote(input: string, text: string): string {
  const separator = input.length === 0 || input.endsWith("\n\n")
    ? ""
    : input.endsWith("\n")
      ? "\n"
      : "\n\n";
  return input + separator + formatAsQuote(text);
}

interface QuotePopoverProps {
  containerRef: React.RefObject<HTMLElement | null>;
  onQuote: (text: string) => void;
}

interface SelectionState {
  text: string;
  position: { top: number; left: number };
}

type Box = Pick<DOMRect, "top" | "bottom" | "left" | "width">;

const BTN_GAP = 8;
const BTN_HEIGHT = 30;
const BTN_HALF_WIDTH = 40;
const EDGE = 8;

/**
 * Where the button goes for a selection at `sel` inside the messages area
 * `host` (both viewport rects), in the host's coordinates; `left` is the
 * button's centre. Null once the selection is scrolled out of the host.
 * Prefers above the selection, then below it, then pinned to the host's top
 * when a long selection fills the whole area.
 */
export function placeQuoteButton(sel: Box, host: Box): { top: number; left: number } | null {
  if (sel.bottom <= host.top || sel.top >= host.bottom) return null;
  const above = sel.top - host.top - BTN_GAP - BTN_HEIGHT;
  const below = sel.bottom - host.top + BTN_GAP;
  const maxTop = host.bottom - host.top - BTN_HEIGHT - EDGE;
  const top = above >= EDGE ? Math.min(above, maxTop) : below <= maxTop ? below : EDGE;
  const center = sel.left - host.left + sel.width / 2;
  const min = EDGE + BTN_HALF_WIDTH;
  const left = Math.max(min, Math.min(host.width - min, center));
  return { top, left };
}

/**
 * Walk up from `node` until we find an element with `data-message-idx`.
 * Returns the value of the attribute, or null if none is found before
 * reaching `boundary` (or the document root).
 */
function findMessageIdx(node: Node | null, boundary: HTMLElement): string | null {
  let cur: Node | null = node;
  while (cur && cur !== boundary) {
    if (cur.nodeType === Node.ELEMENT_NODE) {
      const idx = (cur as HTMLElement).getAttribute("data-message-idx");
      if (idx !== null) return idx;
    }
    cur = cur.parentNode;
  }
  return null;
}

/**
 * Must be rendered inside the positioned element that frames the messages
 * scroller. Deliberately not portalled to the body: the Agent tab is hidden by
 * CSS while other tabs show, and the button has to be hidden along with it.
 */
export function QuotePopover({ containerRef, onQuote }: QuotePopoverProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [sel, setSel] = useState<SelectionState | null>(null);

  useEffect(() => {
    function recompute() {
      const container = containerRef.current;
      const host = hostRef.current;
      if (!container || !host) {
        setSel(null);
        return;
      }
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
        setSel(null);
        return;
      }
      const text = selection.toString();
      if (!text.trim()) {
        setSel(null);
        return;
      }
      const { anchorNode, focusNode } = selection;
      if (!anchorNode || !focusNode) {
        setSel(null);
        return;
      }
      if (!container.contains(anchorNode) || !container.contains(focusNode)) {
        setSel(null);
        return;
      }
      const anchorIdx = findMessageIdx(anchorNode, container);
      const focusIdx = findMessageIdx(focusNode, container);
      if (anchorIdx === null || focusIdx === null || anchorIdx !== focusIdx) {
        setSel(null);
        return;
      }
      const range = selection.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        setSel(null);
        return;
      }
      const position = placeQuoteButton(rect, host.getBoundingClientRect());
      setSel(position && { text, position });
    }

    // Hide-only handler: collapses the popover the instant the user clears the
    // selection (click elsewhere, etc.) without ever showing it mid-drag.
    function maybeHide() {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || !selection.toString().trim()) {
        setSel(null);
      }
    }

    // Show on selection finalization, not on every selectionchange tick.
    document.addEventListener("mouseup", recompute);
    document.addEventListener("keyup", recompute);
    document.addEventListener("touchend", recompute);
    document.addEventListener("selectionchange", maybeHide);
    window.addEventListener("scroll", recompute, true);
    window.addEventListener("resize", recompute);
    return () => {
      document.removeEventListener("mouseup", recompute);
      document.removeEventListener("keyup", recompute);
      document.removeEventListener("touchend", recompute);
      document.removeEventListener("selectionchange", maybeHide);
      window.removeEventListener("scroll", recompute, true);
      window.removeEventListener("resize", recompute);
    };
  }, [containerRef]);

  return (
    <div ref={hostRef} className="pointer-events-none absolute inset-0 z-20 overflow-hidden">
      {sel && (
        <button
          type="button"
          onMouseDown={(e) => {
            // Prevent the textarea-or-elsewhere focus shift that would clear the
            // browser selection before our handler reads it.
            e.preventDefault();
            onQuote(sel.text);
            window.getSelection()?.removeAllRanges();
            setSel(null);
          }}
          style={{ top: sel.position.top, left: sel.position.left }}
          className="pointer-events-auto absolute inline-flex -translate-x-1/2 select-none items-center gap-1.5 rounded-md border border-border bg-popover px-3 py-1.5 text-xs font-medium text-popover-foreground shadow-2xl hover:bg-accent"
        >
          <Quote className="h-3 w-3" />
          Quote
        </button>
      )}
    </div>
  );
}
