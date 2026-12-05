// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { markerScrollTarget } from "./scroll";

const VIEWPORT = 600;

/** Button at y=0, oldest user message at `firstTop`, the next one 400px lower. */
function build(withButton: boolean, firstTop = 44) {
  const content = document.createElement("div");
  content.innerHTML = `${withButton ? '<div data-load-earlier-turns></div>' : ""}
    <div data-assistant></div><div data-user-msg-idx="1"></div><div data-user-msg-idx="3"></div>`;
  const button = content.querySelector<HTMLElement>("[data-load-earlier-turns]");
  const [first, second] = content.querySelectorAll<HTMLElement>("[data-user-msg-idx]");
  const at = (el: HTMLElement | null, top: number) => {
    if (el) el.getBoundingClientRect = () => ({ top } as DOMRect);
  };
  at(button, 0);
  at(first, firstTop);
  at(second, firstTop + 400);
  return { content, button, first, second };
}

describe("markerScrollTarget", () => {
  it("lands on the Load earlier turns button when the oldest message still shows below it", () => {
    const { content, button, first } = build(true);
    expect(markerScrollTarget(content, first, VIEWPORT)).toBe(button);
  });

  it("lands on the oldest message when a reply longer than the viewport separates it from the button", () => {
    const { content, first } = build(true, 2000);
    expect(markerScrollTarget(content, first, VIEWPORT)).toBe(first);
  });

  it("lands on the message itself for later messages", () => {
    const { content, second } = build(true);
    expect(markerScrollTarget(content, second, VIEWPORT)).toBe(second);
  });

  it("lands on the message when there is no earlier history", () => {
    const { content, first } = build(false);
    expect(markerScrollTarget(content, first, VIEWPORT)).toBe(first);
  });
});
