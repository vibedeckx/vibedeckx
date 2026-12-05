"use client";

import { useEffect, useState, type RefObject } from "react";
import { ChevronDown, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { findScrollParent, loadButtonFitsWithOldest } from "@/lib/scroll";

function inView(el: Element, viewport: DOMRect): boolean {
  const r = el.getBoundingClientRect();
  return r.bottom > viewport.top && r.top < viewport.bottom;
}

/**
 * True while the oldest loaded user message is on screen and the in-list
 * "Load earlier turns" button is more than a screen above it (a reply longer
 * than the viewport between them) — there the jump to the topmost marker lands
 * on the message, and without a visible way to load more that turn reads as
 * the start of the conversation. When the two fit on screen together, the
 * jump and plain scrolling both reach the real button, so the stand-in never
 * shows: showing it whenever the button is merely off screen made it flash
 * during the smooth scroll to the top and pop up after a slight scroll down.
 */
export function shouldShowEarlierTurnsPill(contentEl: HTMLElement, scrollEl: HTMLElement): boolean {
  const button = contentEl.querySelector<HTMLElement>("[data-load-earlier-turns]");
  const oldest = contentEl.querySelector<HTMLElement>("[data-user-msg-idx]");
  if (!button || !oldest) return false;
  if (loadButtonFitsWithOldest(button, oldest, scrollEl.clientHeight)) return false;
  const viewport = scrollEl.getBoundingClientRect();
  return inView(oldest, viewport) && !inView(button, viewport);
}

interface EarlierTurnsPillProps {
  contentRef: RefObject<HTMLDivElement | null>;
  /** Re-attaches when the list remounts (session switch, empty → filled). */
  messageCount: number;
  hasEarlierHistory: boolean;
  isLoading: boolean;
  onLoad: () => void;
}

/** Floating stand-in for the in-list "Load earlier turns" button. */
export function EarlierTurnsPill({ contentRef, messageCount, hasEarlierHistory, isLoading, onLoad }: EarlierTurnsPillProps) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const contentEl = contentRef.current;
    const scrollEl = contentEl ? findScrollParent(contentEl) : null;
    if (!hasEarlierHistory || !contentEl || !scrollEl) return;
    const update = () => setVisible(shouldShowEarlierTurnsPill(contentEl, scrollEl));
    update();
    scrollEl.addEventListener("scroll", update, { passive: true });
    const resizeObserver = new ResizeObserver(update);
    resizeObserver.observe(scrollEl);
    resizeObserver.observe(contentEl);
    return () => {
      scrollEl.removeEventListener("scroll", update);
      resizeObserver.disconnect();
      setVisible(false);
    };
  }, [contentRef, messageCount, hasEarlierHistory]);

  if (!visible || !hasEarlierHistory) return null;
  return (
    <div className="absolute top-2 left-1/2 -translate-x-1/2 z-20">
      <Button type="button" variant="secondary" size="sm" className="shadow-md" disabled={isLoading} onClick={onLoad}>
        {isLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ChevronDown className="h-3.5 w-3.5 rotate-180" />}
        Load earlier turns
      </Button>
    </div>
  );
}
