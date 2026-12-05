// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { KeyboardEvent } from "react";
import { useMarkerKeyboardNav } from "./use-marker-keyboard-nav";

// The hook is a bare useCallback; calling it outside a component just needs
// that to hand the handler back.
vi.mock("react", async (orig) => ({ ...(await orig<typeof import("react")>()), useCallback: <T,>(fn: T) => fn }));
const createHandler = useMarkerKeyboardNav;

const VIEWPORT = 600;

/**
 * Scroller (overflow auto, 600px tall) → content: "Load earlier turns" button
 * at y=16 (the list's top padding), an assistant reply, then user messages at `firstTop` and
 * `firstTop + 400`. Positions are content offsets; rects follow scrollTop.
 */
function setup(firstTop: number, scrollTop: number) {
  const scroller = document.createElement("div");
  scroller.style.overflowY = "auto";
  Object.defineProperty(scroller, "clientHeight", { value: VIEWPORT });
  scroller.scrollTop = scrollTop;
  scroller.getBoundingClientRect = () => ({ top: 0 } as DOMRect);
  scroller.scrollTo = vi.fn() as typeof scroller.scrollTo;
  const content = document.createElement("div");
  content.innerHTML = `<div data-load-earlier-turns></div><div></div>
    <div data-user-msg-idx="2"></div><div data-user-msg-idx="4"></div>`;
  scroller.appendChild(content);
  document.body.appendChild(scroller);
  const button = content.querySelector<HTMLElement>("[data-load-earlier-turns]")!;
  const [first, second] = content.querySelectorAll<HTMLElement>("[data-user-msg-idx]");
  const place = (el: HTMLElement, offset: number) => {
    el.getBoundingClientRect = () => ({ top: offset - scroller.scrollTop } as DOMRect);
    el.scrollIntoView = vi.fn();
  };
  place(button, 16);
  place(first, firstTop);
  place(second, firstTop + 400);
  const handler = createHandler({ current: content });
  const press = (key: "ArrowUp" | "ArrowDown") =>
    handler({ key, shiftKey: true, preventDefault: vi.fn() } as unknown as KeyboardEvent<HTMLElement>);
  return { scroller, button, first, second, press };
}

describe("useMarkerKeyboardNav with a Load earlier turns button", () => {
  it("Shift+Up to the oldest message scrolls to the very top; Shift+Down from there moves to the next message", () => {
    const up = setup(60, 460);
    up.press("ArrowUp");
    expect(up.scroller.scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });
    expect(up.first.scrollIntoView).not.toHaveBeenCalled();

    const down = setup(60, 0); // at the top: button below the padding, oldest message under it
    down.press("ArrowDown");
    expect(down.second.scrollIntoView).toHaveBeenCalled();
    expect(down.scroller.scrollTo).not.toHaveBeenCalled();
  });

  it("keeps the oldest message reachable when a reply longer than the viewport sits above it", () => {
    const up = setup(2000, 2400);
    up.press("ArrowUp");
    expect(up.first.scrollIntoView).toHaveBeenCalled();
    expect(up.scroller.scrollTo).not.toHaveBeenCalled();

    const down = setup(2000, 0); // at the top: the reply fills the viewport
    down.press("ArrowDown");
    expect(down.first.scrollIntoView).toHaveBeenCalled();
    expect(down.second.scrollIntoView).not.toHaveBeenCalled();
  });
});
