import { useCallback, useRef } from "react";

/**
 * Caps a scrollable list at `rows` visible rows instead of a fixed pixel
 * height, so lists with different row heights all show the same number of
 * items. The height is measured from the rendered rows (the container's
 * direct children) and re-measured when rows are added, removed or resized.
 *
 * Returns a callback ref, so it works for containers that mount later (e.g.
 * a list rendered only once it has items). The container still needs
 * `overflow-y-auto`, and its rows need `shrink-0` if it is a flex column —
 * otherwise the rows squeeze instead of scrolling.
 */
export function useMaxVisibleRows<T extends HTMLElement>(rows: number) {
  const cleanupRef = useRef<(() => void) | null>(null);

  return useCallback(
    (el: T | null) => {
      cleanupRef.current?.();
      cleanupRef.current = null;
      if (!el) return;

      const measure = () => {
        const items = el.children;
        if (items.length <= rows) {
          el.style.maxHeight = "";
          return;
        }
        const first = items[0].getBoundingClientRect();
        const last = items[rows - 1].getBoundingClientRect();
        el.style.maxHeight = `${last.bottom - first.top}px`;
      };

      // Absent in some environments (jsdom): fall back to measuring on
      // row add/remove only.
      const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
      const observeRows = () => {
        if (!ro) return;
        ro.disconnect();
        for (const child of Array.from(el.children)) ro.observe(child);
      };
      const mo = new MutationObserver(() => {
        observeRows();
        measure();
      });

      observeRows();
      mo.observe(el, { childList: true });
      measure();

      cleanupRef.current = () => {
        ro?.disconnect();
        mo.disconnect();
      };
    },
    [rows]
  );
}
