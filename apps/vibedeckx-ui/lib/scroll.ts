/**
 * Walks up the DOM from `el` and returns the nearest ancestor whose computed
 * overflow-y allows scrolling (`auto` or `scroll`), or null if none exists.
 */
export function findScrollParent(el: HTMLElement): HTMLElement | null {
  let parent = el.parentElement;
  while (parent) {
    const { overflowY } = getComputedStyle(parent);
    if (overflowY === "auto" || overflowY === "scroll") {
      return parent;
    }
    parent = parent.parentElement;
  }
  return null;
}

// How much of the oldest message must stay on screen when a jump lands on the
// button above it instead — enough to read its first line.
const MIN_VISIBLE_MESSAGE_PX = 48;

/**
 * Whether the "Load earlier turns" button and the oldest loaded user message
 * (`oldest`) fit on screen together. A history page can open with an assistant
 * reply longer than the viewport, pushing the two more than a screen apart.
 */
export function loadButtonFitsWithOldest(button: HTMLElement, oldest: HTMLElement, viewportHeight: number): boolean {
  const gap = oldest.getBoundingClientRect().top - button.getBoundingClientRect().top;
  return gap <= viewportHeight - MIN_VISIBLE_MESSAGE_PX;
}

/**
 * Where a jump to a user-message marker should land. The oldest loaded user
 * message usually sits right under the "Load earlier turns" button; landing
 * exactly on it would hide the button and make a paged conversation look
 * complete, so the jump lands on the button instead — but only while the
 * message itself still shows below it. Otherwise the jump lands on the message
 * and the floating stand-in (EarlierTurnsPill) offers the load.
 */
export function markerScrollTarget(contentEl: HTMLElement, el: HTMLElement, viewportHeight: number): HTMLElement {
  if (contentEl.querySelector("[data-user-msg-idx]") !== el) return el;
  const button = contentEl.querySelector<HTMLElement>("[data-load-earlier-turns]");
  if (!button) return el;
  return loadButtonFitsWithOldest(button, el, viewportHeight) ? button : el;
}
