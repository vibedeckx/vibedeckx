// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { markerScrollTarget } from "@/lib/scroll";
import { shouldShowEarlierTurnsPill } from "./earlier-turns-pill";

const VIEWPORT = 600;
const SCROLL_MARGIN = 8; // scroll-mt-2 on message wrappers

/**
 * In-list button (32px) at offset 0, then an assistant reply and turn divider,
 * then the oldest user message at `firstTop` and the next one 400px lower.
 * Rects are content offsets shifted by the scroller's scrollTop.
 */
function layout(firstTop: number) {
  const scroller = document.createElement("div");
  let scrollTop = 0;
  Object.defineProperty(scroller, "clientHeight", { value: VIEWPORT });
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: VIEWPORT } as DOMRect);
  const content = document.createElement("div");
  content.innerHTML = `<div data-load-earlier-turns></div><div></div><div></div>
    <div data-user-msg-idx="3"></div><div data-user-msg-idx="5"></div>`;
  const button = content.querySelector<HTMLElement>("[data-load-earlier-turns]")!;
  const [first, second] = content.querySelectorAll<HTMLElement>("[data-user-msg-idx]");
  const place = (el: HTMLElement, offset: number, height: number) => {
    el.getBoundingClientRect = () => ({ top: offset - scrollTop, bottom: offset + height - scrollTop } as DOMRect);
  };
  place(button, 0, 32);
  place(first, firstTop, 80);
  place(second, firstTop + 400, 80);
  /** Emulates scrollIntoView({ block: "start" }) honouring the scroll margin. */
  const jumpTo = (el: HTMLElement) => {
    scrollTop = Math.max(0, el.getBoundingClientRect().top + scrollTop - SCROLL_MARGIN);
  };
  const visible = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.top < VIEWPORT;
  };
  const scrollTo = (top: number) => { scrollTop = top; };
  const pill = () => shouldShowEarlierTurnsPill(content, scroller);
  return { scroller, content, button, first, second, jumpTo, scrollTo, visible, pill };
}

describe("jump to the topmost marker", () => {
  it("short reply above: lands on the in-list button with the message below it, no floating button", () => {
    const l = layout(200);
    l.jumpTo(markerScrollTarget(l.content, l.first, VIEWPORT));
    expect(l.visible(l.first)).toBe(true);
    expect(l.visible(l.button)).toBe(true);
    expect(shouldShowEarlierTurnsPill(l.content, l.scroller)).toBe(false);
  });

  it("reply longer than the viewport above: lands on the message and shows the floating button", () => {
    const l = layout(2000);
    l.jumpTo(markerScrollTarget(l.content, l.first, VIEWPORT));
    expect(l.visible(l.first)).toBe(true);
    expect(l.visible(l.button)).toBe(false);
    expect(shouldShowEarlierTurnsPill(l.content, l.scroller)).toBe(true);
  });

  it("no floating button once the oldest message has scrolled away", () => {
    const l = layout(2000);
    l.jumpTo(l.second);
    expect(l.visible(l.first)).toBe(false);
    expect(shouldShowEarlierTurnsPill(l.content, l.scroller)).toBe(false);
  });

  it("no floating button without earlier history", () => {
    const l = layout(2000);
    l.button.remove();
    l.jumpTo(l.first);
    expect(shouldShowEarlierTurnsPill(l.content, l.scroller)).toBe(false);
  });
});

describe("no floating button when the real button fits on screen with the oldest message", () => {
  it("scrolling down slightly from the top (real button just off screen) shows no floating button", () => {
    const l = layout(200);
    l.scrollTo(100);
    expect(l.visible(l.button)).toBe(false);
    expect(l.visible(l.first)).toBe(true);
    expect(l.pill()).toBe(false);
  });

  it("no frame of a smooth scroll from far down to the top shows the floating button", () => {
    const l = layout(200);
    for (let top = 3000; top >= 0; top -= 10) {
      l.scrollTo(top);
      expect(l.pill()).toBe(false);
    }
  });
});
