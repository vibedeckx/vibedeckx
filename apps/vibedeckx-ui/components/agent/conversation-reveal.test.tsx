// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useEffect, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { StickToBottom, useStickToBottomContext } from "use-stick-to-bottom";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

import { toast } from "sonner";
import {
  ConversationRevealController,
  RevealContext,
  RevealEntryScope,
  RevealFallbackPanel,
  RevealableText,
  REVEAL_QUIET_MS,
  REVEAL_TEXT_HIGHLIGHT,
  findTextHit,
  scrollRangeIntoView,
  type ActiveReveal,
} from "./conversation-reveal";
import { BashToolResultUI } from "./bash-tools";
import { getRevealRequest, requestReveal, resetRevealStore, useRevealRequest } from "@/lib/session-reveal";
import type { AgentMessage } from "@/hooks/use-agent-session";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const resizeCallbacks = new Set<() => void>();
class FakeResizeObserver {
  constructor(private readonly callback: () => void) {}
  observe() { resizeCallbacks.add(this.callback); }
  unobserve() {}
  disconnect() { resizeCallbacks.delete(this.callback); }
}

const scrolled: Element[] = [];
let root: Root | null = null;
let container: HTMLElement;
const probe: { stick: ReturnType<typeof useStickToBottomContext> | null } = { stick: null };

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  resizeCallbacks.clear();
  scrolled.length = 0;
  Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { scrolled.push(this); };
  resetRevealStore();
  vi.mocked(toast.error).mockClear();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  container.remove();
  vi.unstubAllGlobals();
});

// Real time outside act(): act() would hold every render the controller's
// async sequence triggers until its callback returns, which is not how a
// browser behaves and hides the frame-by-frame commits the sequence waits on.
const wait = async (ms: number) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  try {
    await new Promise((resolve) => setTimeout(resolve, ms));
  } finally {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  }
};

const longOutput = `${"x".repeat(3000)} NEEDLE_42 ${"y".repeat(2000)}`;
const MESSAGES: Array<{ entryIndex: number; message: AgentMessage }> = [
  { entryIndex: 3, message: { type: "tool_result", tool: "Bash", output: longOutput, timestamp: 1 } },
  { entryIndex: 4, message: { type: "assistant", content: "the NEEDLE_42 fix landed", timestamp: 1 } },
  { entryIndex: 5, message: { type: "assistant", content: "unrelated", timestamp: 1 } },
];

function Message({ message }: { message: AgentMessage }) {
  if (message.type === "tool_result") return <BashToolResultUI output={message.output} />;
  if (message.type !== "assistant") return <p />;
  // Same shape as the real chat message: chrome label + marked text body.
  return <div><p>Agent</p><p data-reveal-text="">{message.content}</p></div>;
}

function StickProbe() {
  const context = useStickToBottomContext();
  useEffect(() => { probe.stick = context; });
  return null;
}

function Harness({
  requestedSessionId = "s1",
  revealEntry = async () => "ok" as const,
  entries = MESSAGES,
}: {
  requestedSessionId?: string | null;
  revealEntry?: (entryIndex: number, opts: { signal?: AbortSignal }) => Promise<"ok" | "missing" | "cancelled">;
  entries?: typeof MESSAGES;
}) {
  const request = useRevealRequest();
  const [active, setActive] = useState<ActiveReveal | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  return (
    <StickToBottom>
      <StickToBottom.Content>
        <RevealContext.Provider value={active}>
          <div ref={contentRef}>
            {entries.map(({ entryIndex, message }) => (
              <div key={entryIndex} data-entry-index={entryIndex}>
                <RevealEntryScope entryIndex={entryIndex}>
                  {active?.fallback && active.entryIndex === entryIndex && (
                    <RevealFallbackPanel message={message} query={active.query} />
                  )}
                  <Message message={message} />
                </RevealEntryScope>
              </div>
            ))}
          </div>
        </RevealContext.Provider>
      </StickToBottom.Content>
      <StickProbe />
      <ConversationRevealController
        request={request}
        requestedSessionId={requestedSessionId}
        loadedSessionId="s1"
        ready
        entryIndices={entries.map((entry) => entry.entryIndex)}
        revealEntry={revealEntry}
        contentRef={contentRef}
        onActiveChange={setActive}
      />
    </StickToBottom>
  );
}

async function mount(props: Parameters<typeof Harness>[0] = {}) {
  await act(async () => { root!.render(<Harness {...props} />); });
}

const overlay = () => container.querySelector("[data-reveal-overlay]");

describe("RevealableText", () => {
  it("is the plain head truncation outside a reveal", async () => {
    await act(async () => { root!.render(<RevealableText text={longOutput} limit={1000} />); });
    expect(container.textContent).toBe(`${"x".repeat(1000)}...`);
    expect(container.querySelector("[data-reveal-hit]")).toBeNull();
  });

  it("shows the window around a hit 3000 characters in, with the hit marked", async () => {
    await act(async () => {
      root!.render(
        <RevealContext.Provider value={{ entryIndex: 1, query: "needle_42", fallback: false }}>
          <RevealEntryScope entryIndex={1}>
            <RevealableText text={longOutput} limit={1000} />
          </RevealEntryScope>
        </RevealContext.Provider>,
      );
    });
    const mark = container.querySelector("[data-reveal-hit]");
    expect(mark?.textContent).toBe("NEEDLE_42");
    expect(container.textContent!.startsWith("…")).toBe(true);
    expect(container.textContent!.length).toBeLessThanOrEqual(1002);
  });
});

describe("ConversationRevealController", () => {
  it("opens the collapsed output, scrolls the hit itself into view, and lets go of the bottom", async () => {
    requestReveal({ sessionId: "s1", entryIndex: 3, query: "NEEDLE_42" });
    await mount();
    expect(overlay()).not.toBeNull();
    await wait(50);
    const details = container.querySelector("[data-entry-index='3'] details") as HTMLDetailsElement;
    expect(details.open).toBe(true);
    const mark = container.querySelector("[data-entry-index='3'] [data-reveal-hit]");
    expect(mark?.textContent).toBe("NEEDLE_42");
    expect(scrolled.at(-1)).toBe(mark);
    // Same signal as a user scrolling up: stick-to-bottom will not pull back.
    expect(probe.stick!.state.escapedFromLock).toBe(true);

    // Layout churn after the merge (markdown phases, the anchor hold pinning
    // to the bottom) is answered by re-aiming at the hit, not followed.
    scrolled.length = 0;
    await act(async () => {
      for (const callback of resizeCallbacks) {
        try { callback(); } catch { /* the library's own observer wants real entries */ }
      }
    });
    expect(scrolled.at(-1)).toBe(mark);
    expect(overlay()).not.toBeNull();

    await wait(REVEAL_QUIET_MS + 100);
    expect(overlay()).toBeNull();
    expect(scrolled.at(-1)).toBe(mark);
    expect(probe.stick!.state.escapedFromLock).toBe(true);
    // Only the words are highlighted, never the whole message.
    expect(container.querySelector("[data-entry-index='3']")?.hasAttribute("data-reveal-highlight")).toBe(false);
    expect(getRevealRequest()).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("highlights the matched words in a chat message's own text, with no panel", async () => {
    const highlights = new Map<string, { ranges: Range[] }>();
    vi.stubGlobal("CSS", { highlights });
    vi.stubGlobal("Highlight", class { ranges: Range[]; constructor(...ranges: Range[]) { this.ranges = ranges; } });
    requestReveal({ sessionId: "s1", entryIndex: 4, query: "needle_42" });
    await mount();
    await wait(REVEAL_QUIET_MS + 200);
    expect(container.querySelector("[data-reveal-fallback]")).toBeNull();
    const highlight = highlights.get(REVEAL_TEXT_HIGHLIGHT);
    expect(highlight?.ranges[0].toString()).toBe("NEEDLE_42");
    // The ::highlight() colours are injected once at runtime (the build's
    // CSS parser rejects them in globals.css).
    expect(document.querySelectorAll("#vdx-reveal-hit-style")).toHaveLength(1);
    expect(document.getElementById("vdx-reveal-hit-style")?.textContent).toContain("::highlight(vdx-reveal-hit)");
    const paragraph = container.querySelector("[data-entry-index='4'] [data-reveal-text]");
    expect(scrolled.at(-1)).toBe(paragraph);
    expect(overlay()).toBeNull();
  });

  it("finds a hit that spans inline markup, only in the message text", async () => {
    const entry = document.createElement("div");
    entry.innerHTML = '<div data-reveal-text=""><p>see <code>Get</code> daylight <em>early</em> today</p></div>';
    container.appendChild(entry);
    expect(findTextHit(entry, "get daylight early")?.toString()).toBe("Get daylight early");
    entry.innerHTML = '<div data-reveal-text=""><details><summary>Output</summary><pre>Get daylight early</pre></details><p>x</p></div>';
    expect(findTextHit(entry, "Get daylight early")).toBeNull();
    // The sender label is chrome, not message text.
    entry.innerHTML = '<p><span>You</span></p><div data-reveal-text="">thank you</div>';
    const you = findTextHit(entry, "you");
    expect(you?.toString()).toBe("you");
    expect(you?.startContainer.parentElement?.hasAttribute("data-reveal-text")).toBe(true);
    // No marked text at all: nothing to highlight in place.
    entry.innerHTML = "<p>You said thank you</p>";
    expect(findTextHit(entry, "you")).toBeNull();
    entry.remove();
  });

  it("skips copies of the query inside image payloads", async () => {
    const entry = document.createElement("div");
    const payload = `AAAA3369${"B".repeat(40)}`;
    entry.innerHTML = `<div data-reveal-text="">{"imageBase64":"${payload}"} later bbox=[1334.0,3369.0]</div>`;
    container.appendChild(entry);
    const range = findTextHit(entry, "3369");
    expect(range?.toString()).toBe("3369");
    expect(range!.startOffset).toBe(entry.textContent!.indexOf("1334.0,3369") + "1334.0,".length);
    entry.remove();
  });

  it("centres the match itself, not its (tall) parent element", async () => {
    const outer = document.createElement("div");
    const span = document.createElement("span");
    span.textContent = "x".repeat(50) + "HIT";
    outer.appendChild(span);
    container.appendChild(outer);
    Object.defineProperty(outer, "clientHeight", { value: 400 });
    outer.getBoundingClientRect = () => ({ top: 100 } as DOMRect);
    outer.scrollTop = 0;
    const range = document.createRange();
    range.setStart(span.firstChild!, 50);
    range.setEnd(span.firstChild!, 53);
    range.getBoundingClientRect = () => ({ top: 2100, height: 20 } as DOMRect);
    scrollRangeIntoView(range, outer);
    // 2100 + 10 - (100 + 200)
    expect(outer.scrollTop).toBe(1810);
    outer.remove();
  });

  it("scrolls a long code line sideways when the match is outside its visible width", async () => {
    const pre = document.createElement("pre");
    const span = document.createElement("span");
    span.textContent = "y".repeat(200) + "HIT";
    pre.appendChild(span);
    container.appendChild(pre);
    pre.style.overflowX = "auto";
    Object.defineProperty(pre, "clientWidth", { value: 360 });
    Object.defineProperty(pre, "scrollWidth", { value: 2000 });
    pre.getBoundingClientRect = () => ({ top: 0, left: 100 } as DOMRect);
    pre.scrollLeft = 0;
    const range = document.createRange();
    range.setStart(span.firstChild!, 200);
    range.setEnd(span.firstChild!, 203);
    range.getBoundingClientRect = () => ({ top: 0, height: 10, left: 1400, right: 1430, width: 30 } as DOMRect);
    scrollRangeIntoView(range, null);
    // 1400 + 15 - (100 + 180)
    expect(pre.scrollLeft).toBe(1135);
    // Already visible horizontally: left alone.
    pre.scrollLeft = 0;
    range.getBoundingClientRect = () => ({ top: 0, height: 10, left: 200, right: 230, width: 30 } as DOMRect);
    scrollRangeIntoView(range, null);
    expect(pre.scrollLeft).toBe(0);
    pre.remove();
  });

  it("finds a match after many copies inside one image payload", async () => {
    const entry = document.createElement("div");
    const payload = "AAAA3369".repeat(80);
    entry.innerHTML = `<div data-reveal-text="">data:image/png;base64,${payload} then x=3369</div>`;
    container.appendChild(entry);
    const range = findTextHit(entry, "3369");
    expect(range?.toString()).toBe("3369");
    expect(range!.startOffset).toBe(entry.textContent!.lastIndexOf("3369"));
    entry.remove();
  });

  it("cancelling during settlement removes the in-place highlight", async () => {
    const highlights = new Map<string, unknown>();
    vi.stubGlobal("CSS", { highlights });
    vi.stubGlobal("Highlight", class { constructor(..._ranges: Range[]) {} });
    requestReveal({ sessionId: "s1", entryIndex: 4, query: "needle_42" });
    await mount();
    await wait(60);
    expect(highlights.has(REVEAL_TEXT_HIGHLIGHT)).toBe(true);
    expect(overlay()).not.toBeNull();
    const cancel = [...container.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!;
    await act(async () => { cancel.click(); });
    expect(overlay()).toBeNull();
    expect(highlights.has(REVEAL_TEXT_HIGHLIGHT)).toBe(false);
  });

  it("without the Highlight API, falls back to the panel's mark", async () => {
    requestReveal({ sessionId: "s1", entryIndex: 4, query: "needle_42" });
    await mount();
    await wait(REVEAL_QUIET_MS + 200);
    const mark = container.querySelector("[data-entry-index='4'] [data-reveal-fallback] [data-reveal-hit]");
    expect(mark?.textContent).toBe("NEEDLE_42");
    expect(scrolled.at(-1)).toBe(mark);
  });

  it("shows a file-change approval's matched diff text in the fallback panel", async () => {
    const approval: AgentMessage = {
      type: "approval_request", requestType: "fileChange", requestId: "r",
      changes: [{ path: "b.ts", kind: "update", diff: "+DEF_UNIQUE" }], timestamp: 1,
    };
    requestReveal({ sessionId: "s1", entryIndex: 9, query: "DEF_UNIQUE" });
    await mount({ entries: [{ entryIndex: 9, message: approval }] });
    await wait(REVEAL_QUIET_MS + 200);
    const mark = container.querySelector("[data-entry-index='9'] [data-reveal-fallback] [data-reveal-hit]");
    expect(mark?.textContent).toBe("DEF_UNIQUE");
    expect(scrolled.at(-1)).toBe(mark);
  });

  it("marks a hit that only a tool input's key name holds (file_path) and scrolls to it", async () => {
    const read: AgentMessage = { type: "tool_use", tool: "Read", input: { file_path: "src/a.ts" }, timestamp: 1 };
    requestReveal({ sessionId: "s1", entryIndex: 11, query: "file_path" });
    await mount({ entries: [{ entryIndex: 11, message: read }] });
    await wait(REVEAL_QUIET_MS + 200);
    const mark = container.querySelector("[data-entry-index='11'] [data-reveal-fallback] [data-reveal-hit]");
    expect(mark?.textContent).toBe("file_path");
    expect(scrolled.at(-1)).toBe(mark);
  });

  it("highlights the hit in the text, not an earlier copy inside an image payload", async () => {
    const payload = `iVBORw0KGgo${"AAAA3369BBBB".repeat(400)}`;
    const output = `<img src="data:image/png;base64,${payload}">\n${"log line\n".repeat(200)}bbox=[1334.0,3369.0,1340.0]`;
    const bash: AgentMessage = { type: "tool_result", tool: "Bash", output, timestamp: 1 };
    requestReveal({ sessionId: "s1", entryIndex: 12, query: "3369" });
    await mount({ entries: [{ entryIndex: 12, message: bash }] });
    await wait(80);
    const mark = container.querySelector("[data-entry-index='12'] [data-reveal-hit]");
    expect(mark?.textContent).toBe("3369");
    expect(scrolled.at(-1)).toBe(mark);
    const shown = mark!.closest("pre")!.textContent!;
    expect(shown).toContain("1334.0,3369.0,1340.0");
    expect(shown).not.toContain("AAAA3369BBBB");
  });

  it("asks the hook to load the target when it is not on screen, once", async () => {
    const revealEntry = vi.fn<(entryIndex: number, opts: { signal?: AbortSignal }) => Promise<"ok">>(async () => "ok");
    requestReveal({ sessionId: "s1", entryIndex: 3, query: "NEEDLE_42" });
    await mount({ revealEntry, entries: MESSAGES });
    expect(revealEntry).not.toHaveBeenCalled();

    resetRevealStore();
    requestReveal({ sessionId: "s1", entryIndex: 1, query: "NEEDLE_42" });
    await mount({ revealEntry, entries: MESSAGES });
    await wait(20);
    expect(revealEntry).toHaveBeenCalledTimes(1);
    expect(revealEntry.mock.calls[0][0]).toBe(1);
  });

  it("reports a missing target, merges nothing and drops the overlay", async () => {
    requestReveal({ sessionId: "s1", entryIndex: 1, query: "q" });
    await mount({ revealEntry: async () => "missing" });
    await wait(20);
    expect(overlay()).toBeNull();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(getRevealRequest()).toBeNull();
  });

  it("cancel drops the overlay quietly and stays put", async () => {
    let release!: (outcome: "ok") => void;
    const revealEntry = vi.fn((_: number, opts: { signal?: AbortSignal }) => new Promise<"ok" | "cancelled">((resolve) => {
      release = resolve;
      opts.signal?.addEventListener("abort", () => resolve("cancelled"));
    }));
    requestReveal({ sessionId: "s1", entryIndex: 1, query: "q" });
    await mount({ revealEntry });
    await wait(10);
    const cancel = [...container.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!;
    await act(async () => { cancel.click(); });
    expect(overlay()).toBeNull();
    expect(revealEntry.mock.calls[0][1].signal?.aborted).toBe(true);
    await act(async () => { release("ok"); });
    expect(scrolled).toEqual([]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("switching to another session mid-reveal cancels without dragging the view back", async () => {
    const signals: AbortSignal[] = [];
    const revealEntry = vi.fn((_: number, opts: { signal?: AbortSignal }) => {
      if (opts.signal) signals.push(opts.signal);
      return new Promise<"ok" | "cancelled">(() => {});
    });
    requestReveal({ sessionId: "s1", entryIndex: 1, query: "q" });
    await mount({ revealEntry });
    await wait(10);
    await mount({ revealEntry, requestedSessionId: "s9" });
    expect(signals[0].aborted).toBe(true);
    expect(overlay()).toBeNull();
    expect(scrolled).toEqual([]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("waits while the navigation has not reached the session yet", async () => {
    requestReveal({ sessionId: "s1", entryIndex: 3, query: "NEEDLE_42" });
    await mount({ requestedSessionId: "s0" });
    await wait(20);
    expect(overlay()).not.toBeNull();
    expect(scrolled).toEqual([]);
    await mount({ requestedSessionId: "s1" });
    await wait(50);
    expect(scrolled.at(-1)?.textContent).toBe("NEEDLE_42");
  });
});
