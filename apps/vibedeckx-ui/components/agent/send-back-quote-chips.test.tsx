// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SendBackQuoteChips } from "./send-back-quote-chips";
import type { SendBackQuote } from "@/lib/send-back-quote";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
});

const q: SendBackQuote = {
  key: "child:3", targetSessionId: "parent", agentName: "Codex",
  original: "First line\nsecond", text: "First line\nsecond", createdAt: 0,
};

const parentKeyDown = vi.fn();
function render(quotes: SendBackQuote[], handlers = { onChange: vi.fn(), onRemove: vi.fn(), onUnwrap: vi.fn() }) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  // The composer's own key handling is React's: a parent onKeyDown stands in for it.
  act(() => root!.render(<div onKeyDown={parentKeyDown}><SendBackQuoteChips quotes={quotes} {...handlers} /></div>));
  return handlers;
}
const btn = (label: string) => document.body.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

const inDoc = (sel: string) => document.body.querySelector<HTMLElement>(sel);
const byText = (text: string) =>
  [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text)!;

describe("SendBackQuoteChips", () => {
  it("renders nothing without quotes", () => {
    render([]);
    expect(container!.querySelector("[data-send-back-quote]")).toBeNull();
  });

  it("is a compact pill — source only, no inline preview or editor", () => {
    render([q]);
    const pill = container!.querySelector("[data-send-back-quote]")!;
    expect(pill.textContent).toContain("Codex answer");
    expect(pill.textContent).not.toContain("First line");
    expect(inDoc("textarea")).toBeNull();
  });

  it("click opens the editor in a popover; Esc closes without bubbling to the composer", () => {
    const h = render([q]);
    act(() => btn("Edit quote").click());
    const ta = inDoc('textarea[aria-label="Quoted answer text"]') as HTMLTextAreaElement;
    expect(ta.value).toBe("First line\nsecond");
    // Portalled out of the composer box.
    expect(container!.contains(ta)).toBe(false);
    parentKeyDown.mockClear();
    act(() => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(inDoc("textarea")).toBeNull();
    expect(parentKeyDown).not.toHaveBeenCalled();
    expect(h.onChange).not.toHaveBeenCalled();
  });

  it("Reset to original is only enabled once edited, and restores the original", () => {
    const h = render([{ ...q, text: "First line" }]);
    expect(container!.textContent).toContain("· edited");
    act(() => btn("Edit quote").click());
    act(() => byText("Reset to original").click());
    expect(h.onChange).toHaveBeenCalledWith("child:3", "First line\nsecond");
  });

  it("Reset is disabled for an untouched quote", () => {
    render([q]);
    act(() => btn("Edit quote").click());
    expect(byText("Reset to original").disabled).toBe(true);
  });

  it("wires remove and convert-to-text", () => {
    const h = render([q]);
    act(() => btn("Remove quote").click());
    expect(h.onRemove).toHaveBeenCalledWith("child:3");
    act(() => btn("Edit quote").click());
    act(() => byText("Convert to text").click());
    expect(h.onUnwrap).toHaveBeenCalledWith("child:3");
    expect(inDoc("textarea")).toBeNull();
  });
});
