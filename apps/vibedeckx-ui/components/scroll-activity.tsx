"use client";

import { useEffect } from "react";

const SCROLLABLE = /(auto|scroll)/;

/**
 * Drives the scrollbar's state classes, which globals.css turns into thumb
 * colours. Renders nothing.
 *
 * - `scrolling`: on the element that is actively scrolling, removed shortly
 *   after it stops. Only that container's thumb deepens, not every scrollbar
 *   on the page.
 * - `scroll-hover`: on every scroll container under the pointer. A CSS
 *   `:hover::-webkit-scrollbar-thumb` rule would be the obvious way, but
 *   Chromium does not repaint the scrollbar when the hover state changes. The
 *   new colour only shows after the next scroll. A class change does repaint
 *   it.
 */
export function ScrollActivity() {
  useEffect(() => {
    // Per-element timers so each container fades independently. WeakMap lets
    // detached elements be garbage-collected.
    const timers = new WeakMap<Element, ReturnType<typeof setTimeout>>();

    const handleScroll = (e: Event) => {
      const el = e.target;
      if (!(el instanceof Element)) return; // ignore document/window scrolls

      el.classList.add("scrolling");
      const prev = timers.get(el);
      if (prev) clearTimeout(prev);
      timers.set(
        el,
        setTimeout(() => el.classList.remove("scrolling"), 600)
      );
    };

    // Scroll containers currently marked `scroll-hover`.
    let hovered = new Set<Element>();

    const setHovered = (next: Set<Element>) => {
      for (const el of hovered) if (!next.has(el)) el.classList.remove("scroll-hover");
      for (const el of next) if (!hovered.has(el)) el.classList.add("scroll-hover");
      hovered = next;
    };

    // pointerover fires each time the pointer crosses into a new element, so
    // walk up from it and collect the scroll containers that enclose it.
    const handlePointerOver = (e: PointerEvent) => {
      const next = new Set<Element>();
      for (let el = e.target instanceof Element ? e.target : null; el; el = el.parentElement) {
        if (el === document.documentElement || el === document.body) break;
        const cs = getComputedStyle(el);
        if (SCROLLABLE.test(cs.overflowY) || SCROLLABLE.test(cs.overflowX)) next.add(el);
      }
      setHovered(next);
    };

    // Pointer left the window (relatedTarget is null outside the document).
    const handlePointerOut = (e: PointerEvent) => {
      if (e.relatedTarget === null) setHovered(new Set());
    };

    // Capture phase so scrolls inside any nested container are caught (scroll
    // events don't bubble).
    const options: AddEventListenerOptions = { capture: true, passive: true };
    window.addEventListener("scroll", handleScroll, options);
    document.addEventListener("pointerover", handlePointerOver, options);
    document.addEventListener("pointerout", handlePointerOut, options);
    return () => {
      window.removeEventListener("scroll", handleScroll, options);
      document.removeEventListener("pointerover", handlePointerOver, options);
      document.removeEventListener("pointerout", handlePointerOut, options);
      setHovered(new Set());
    };
  }, []);

  return null;
}
