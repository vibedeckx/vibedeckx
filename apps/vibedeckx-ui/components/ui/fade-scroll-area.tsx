"use client";

import { useCallback, useEffect, useRef } from "react";
import { cn } from "@/lib/utils";

/**
 * A vertical scroll container whose top and bottom edges fade out while there
 * is more content to scroll that way (`.fade-scroll` in globals.css). The
 * scrollbar is the normal app-wide one. The fade leaves the scrollbar gutter
 * unmasked, so the thumb is never faded.
 *
 * `ref` takes a callback ref (e.g. from `useMaxVisibleRows`). The element is
 * the direct parent of `children`, so callers that measure its rows keep
 * working.
 */
export function FadeScrollArea({
  children,
  className,
  ref,
}: {
  children: React.ReactNode;
  className?: string;
  ref?: (el: HTMLDivElement | null) => void;
}) {
  const el = useRef<HTMLDivElement | null>(null);

  const setEl = useCallback(
    (node: HTMLDivElement | null) => {
      el.current = node;
      ref?.(node);
    },
    [ref],
  );

  // Fade flags are written straight to the DOM: this runs on every scroll
  // frame, so it must not go through React state.
  const update = useCallback(() => {
    const node = el.current;
    if (!node) return;
    const { scrollTop, scrollHeight, clientHeight } = node;
    const maxScroll = scrollHeight - clientHeight;
    const overflowing = maxScroll > 1;
    node.dataset.fadeTop = String(overflowing && scrollTop > 1);
    node.dataset.fadeBottom = String(overflowing && scrollTop < maxScroll - 1);
  }, []);

  useEffect(() => {
    const node = el.current;
    if (!node) return;

    update();
    node.addEventListener("scroll", update, { passive: true });

    // Overflow changes when rows are added, removed or resized, or when the
    // container itself resizes (e.g. a max-height set by useMaxVisibleRows).
    // ResizeObserver is absent in jsdom; scroll alone still works there.
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    const observe = () => {
      if (!ro) return;
      ro.disconnect();
      ro.observe(node);
      for (const child of Array.from(node.children)) ro.observe(child);
    };
    const mo = new MutationObserver(() => {
      observe();
      update();
    });
    observe();
    mo.observe(node, { childList: true });

    return () => {
      node.removeEventListener("scroll", update);
      ro?.disconnect();
      mo.disconnect();
    };
  }, [update]);

  return (
    <div ref={setEl} className={cn("fade-scroll overflow-y-auto", className)}>
      {children}
    </div>
  );
}
