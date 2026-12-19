"use client";

import { useCallback, useEffect, useRef } from "react";
import { cn } from "@/lib/utils";

// Smallest thumb we draw, so a very long list still leaves something to grab.
const MIN_THUMB_PX = 24;

/**
 * A scroll container whose scrollbar is a hairline that widens on hover, in
 * the manner of Vercel's dashboard sidebar. The native scrollbar is hidden
 * (`.thin-scroll-viewport`); a 12px transparent track sits over the right edge
 * to catch the pointer, and inside it a 3px thumb grows to 6px while the
 * pointer is over the track or the thumb is being dragged. The thumb is drawn
 * from scroll metrics, so it looks the same in every browser and OS.
 *
 * With `fade`, the top and bottom edges of the content fade out while there is
 * more to scroll in that direction (`.thin-scroll-fade`).
 *
 * `viewportRef` and `viewportClassName` go to the element that scrolls — the
 * direct parent of the content, so callers that measure its children (e.g.
 * `useMaxVisibleRows`) keep working. `className` goes to the outer wrapper,
 * which carries the layout classes (flex-1, margins…).
 *
 * The custom track only appears for fine pointers; on touch devices the list
 * simply scrolls with no visible bar, as the OS would do anyway.
 */
export function ThinScrollArea({
  children,
  className,
  viewportClassName,
  viewportRef,
  fade = true,
}: {
  children: React.ReactNode;
  className?: string;
  viewportClassName?: string;
  viewportRef?: (el: HTMLDivElement | null) => void;
  fade?: boolean;
}) {
  const viewportEl = useRef<HTMLDivElement | null>(null);
  const trackEl = useRef<HTMLDivElement | null>(null);
  const thumbEl = useRef<HTMLDivElement | null>(null);

  const setViewport = useCallback(
    (el: HTMLDivElement | null) => {
      viewportEl.current = el;
      viewportRef?.(el);
    },
    [viewportRef],
  );

  // Writes thumb size/position and fade flags straight to the DOM: this runs
  // on every scroll frame, so it must not go through React state.
  const update = useCallback(() => {
    const viewport = viewportEl.current;
    const track = trackEl.current;
    const thumb = thumbEl.current;
    if (!viewport || !track || !thumb) return;

    const { scrollTop, scrollHeight, clientHeight } = viewport;
    const maxScroll = scrollHeight - clientHeight;
    const overflowing = maxScroll > 1;

    track.style.visibility = overflowing ? "" : "hidden";
    viewport.dataset.fadeTop = String(overflowing && scrollTop > 1);
    viewport.dataset.fadeBottom = String(overflowing && scrollTop < maxScroll - 1);
    if (!overflowing) return;

    const trackHeight = track.clientHeight;
    const thumbHeight = Math.min(
      trackHeight,
      Math.max(MIN_THUMB_PX, (clientHeight / scrollHeight) * trackHeight),
    );
    const offset = (scrollTop / maxScroll) * (trackHeight - thumbHeight);
    thumb.style.height = `${thumbHeight}px`;
    thumb.style.transform = `translateY(${offset}px)`;
  }, []);

  useEffect(() => {
    const viewport = viewportEl.current;
    if (!viewport) return;

    update();
    viewport.addEventListener("scroll", update, { passive: true });

    // scrollHeight changes when rows are added/removed or resize, and
    // clientHeight when the container itself resizes (e.g. a max-height set
    // by useMaxVisibleRows). Absent in jsdom: fall back to scroll-only.
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    const observe = () => {
      if (!ro) return;
      ro.disconnect();
      ro.observe(viewport);
      for (const child of Array.from(viewport.children)) ro.observe(child);
    };
    const mo = new MutationObserver(() => {
      observe();
      update();
    });
    observe();
    mo.observe(viewport, { childList: true });

    return () => {
      viewport.removeEventListener("scroll", update);
      ro?.disconnect();
      mo.disconnect();
    };
  }, [update]);

  // Dragging the thumb maps pointer travel along the free track onto the
  // scroll range.
  const onThumbPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const viewport = viewportEl.current;
    const track = trackEl.current;
    const thumb = thumbEl.current;
    if (!viewport || !track || !thumb || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();

    const startY = e.clientY;
    const startScroll = viewport.scrollTop;
    const free = track.clientHeight - thumb.offsetHeight;
    const ratio = free > 0 ? (viewport.scrollHeight - viewport.clientHeight) / free : 0;

    thumb.setPointerCapture(e.pointerId);
    track.dataset.dragging = "true";

    const onMove = (ev: PointerEvent) => {
      viewport.scrollTop = startScroll + (ev.clientY - startY) * ratio;
    };
    const onUp = (ev: PointerEvent) => {
      thumb.releasePointerCapture(ev.pointerId);
      delete track.dataset.dragging;
      thumb.removeEventListener("pointermove", onMove);
      thumb.removeEventListener("pointerup", onUp);
      thumb.removeEventListener("pointercancel", onUp);
    };
    thumb.addEventListener("pointermove", onMove);
    thumb.addEventListener("pointerup", onUp);
    thumb.addEventListener("pointercancel", onUp);
  }, []);

  // Clicking the bare track jumps so the thumb centres on the click.
  const onTrackPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const viewport = viewportEl.current;
    const track = trackEl.current;
    const thumb = thumbEl.current;
    if (!viewport || !track || !thumb || e.button !== 0) return;
    e.preventDefault();

    const rect = track.getBoundingClientRect();
    const free = track.clientHeight - thumb.offsetHeight;
    if (free <= 0) return;
    const target = e.clientY - rect.top - thumb.offsetHeight / 2;
    const fraction = Math.min(1, Math.max(0, target / free));
    viewport.scrollTop = fraction * (viewport.scrollHeight - viewport.clientHeight);
  }, []);

  return (
    <div className={cn("relative min-h-0", className)}>
      <div
        ref={setViewport}
        className={cn("thin-scroll-viewport overflow-y-auto", fade && "thin-scroll-fade", viewportClassName)}
      >
        {children}
      </div>
      <div
        ref={trackEl}
        aria-hidden
        onPointerDown={onTrackPointerDown}
        className="thin-scroll-track group/track absolute right-0 top-1 bottom-1 w-3"
        style={{ visibility: "hidden" }}
      >
        <div
          ref={thumbEl}
          onPointerDown={onThumbPointerDown}
          className={cn(
            "absolute right-0.5 top-0 w-[3px] rounded-full bg-muted-foreground/35",
            "transition-[width,background-color] duration-150 ease-out",
            "group-hover/track:w-1.5 group-hover/track:bg-muted-foreground/60",
            "group-data-[dragging=true]/track:w-1.5 group-data-[dragging=true]/track:bg-muted-foreground/60",
          )}
        />
      </div>
    </div>
  );
}
