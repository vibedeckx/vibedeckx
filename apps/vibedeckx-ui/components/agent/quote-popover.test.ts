import { describe, expect, it } from "vitest";

import { appendQuote, placeQuoteButton } from "./quote-popover";

describe("appendQuote", () => {
  it("formats a quote in an empty input", () => {
    expect(appendQuote("", "first")).toBe("> first\n\n");
  });

  it("separates a quote from existing input with a blank line", () => {
    expect(appendQuote("draft", "first")).toBe("draft\n\n> first\n\n");
    expect(appendQuote("draft\n", "first")).toBe("draft\n\n> first\n\n");
    expect(appendQuote("draft\n\n", "first")).toBe("draft\n\n> first\n\n");
  });

  it("keeps repeated quotes in selection order", () => {
    const first = appendQuote("", "first");

    expect(appendQuote(first, "second")).toBe("> first\n\n> second\n\n");
  });
});

describe("placeQuoteButton", () => {
  const box = (top: number, bottom: number, left = 200, width = 100) => ({ top, bottom, left, width });
  const host = box(100, 500, 50, 600);

  it("sits centred above the selection", () => {
    expect(placeQuoteButton(box(300, 320), host)).toEqual({ top: 162, left: 200 });
  });

  it("flips below when the selection nears the top edge", () => {
    expect(placeQuoteButton(box(90, 120), host)?.top).toBe(28);
  });

  it("disappears once the selection is scrolled out of the messages area", () => {
    expect(placeQuoteButton(box(60, 95), host)).toBeNull();
    expect(placeQuoteButton(box(505, 520), host)).toBeNull();
  });

  it("stays inside the area for a selection taller than it", () => {
    expect(placeQuoteButton(box(0, 900), host)?.top).toBe(8);
  });

  it("clamps horizontally to the area", () => {
    expect(placeQuoteButton(box(300, 320, 50, 10), host)?.left).toBe(48);
    expect(placeQuoteButton(box(300, 320, 640, 10), host)?.left).toBe(552);
  });
});
