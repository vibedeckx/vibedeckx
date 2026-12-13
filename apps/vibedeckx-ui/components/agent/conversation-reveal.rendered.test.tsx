// @vitest-environment jsdom
//
// In-place reveal highlighting against the real message renderer: UI labels
// embedded in a user message body (paste chips, file cards, the branch-answer
// card header) are never the highlighted text.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("./agent-conversation", () => ({
  useOptionalAgentConversation: () => null,
  useAgentConversation: () => null,
}));
vi.mock("@/hooks/global-event-stream", () => ({ useGlobalEventStream: () => {} }));

import { AgentMessageItem } from "./agent-message";
import { findTextHit } from "./conversation-reveal";
import type { AgentMessage } from "@/hooks/use-agent-session";
import { prependSendBackQuotes } from "@/lib/send-back-quote";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
});

async function renderUser(content: string): Promise<HTMLElement> {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  const message = { type: "user", content, timestamp: Date.now() } as AgentMessage;
  await act(async () => root!.render(<AgentMessageItem message={message} messageIndex={0} />));
  return container;
}

describe("findTextHit on rendered user messages", () => {
  it("skips the 'Pasted text' chip and highlights the sentence", async () => {
    const entry = await renderUser('<vpaste path="/tmp/p.txt" size="120" /> Please check text encoding');
    expect(entry.textContent).toContain("Pasted text");
    const range = findTextHit(entry, "text");
    expect(range?.toString()).toBe("text");
    expect(range!.startContainer.parentElement?.closest("[data-reveal-ignore]")).toBeNull();
    expect(range!.startContainer.nodeValue).toContain("Please check text encoding");
  });

  it("skips the file card's name and type label", async () => {
    const entry = await renderUser('<vfile path="/tmp/notes.txt" name="notes.txt" size="9" />\nread the notes please');
    const range = findTextHit(entry, "notes");
    expect(range?.startContainer.nodeValue).toContain("read the notes please");
  });

  it("skips the branch card's 'answer from the branch session' label, keeps its quoted text", async () => {
    const content = prependSendBackQuotes("Which session should own the lock?", [{
      key: "s:1", targetSessionId: "p", agentName: "Codex", createdAt: 0,
      original: "The parent holds it.", text: "The parent holds it.",
    }]);
    const entry = await renderUser(content as string);
    expect(entry.textContent).toContain("answer from the branch session");
    const session = findTextHit(entry, "session");
    expect(session?.startContainer.nodeValue).toContain("Which session should own the lock?");
    // The quoted answer is message content and stays searchable.
    expect(findTextHit(entry, "parent holds")?.toString()).toBe("parent holds");
  });

  it("never matches across a skipped chip", async () => {
    const entry = await renderUser('check <vpaste path="/tmp/p.txt" size="1024" />for errors. Then check for leaks.');
    const range = findTextHit(entry, "check for");
    expect(range?.toString()).toBe("check for");
    expect(range!.startContainer.nodeValue).toContain("Then check for leaks.");
  });

  it("skips an overflowing branch quote's Show more toggle", async () => {
    // jsdom has no layout: report every element as taller than the clamp so
    // the card renders its toggle, as a long quote does in the browser.
    const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(5000);
    try {
      const long = Array.from({ length: 40 }, (_, i) => `Step ${i}: do the thing.`).join("\n\n");
      const content = prependSendBackQuotes("Show me how to test it.", [{
        key: "s:1", targetSessionId: "p", agentName: "Codex", createdAt: 0, original: long, text: long,
      }]);
      const entry = await renderUser(content as string);
      expect(entry.textContent).toContain("Show more");
      const range = findTextHit(entry, "show");
      expect(range?.startContainer.parentElement?.closest("button")).toBeNull();
      expect(range!.startContainer.nodeValue).toContain("Show me how to test it.");
    } finally {
      height.mockRestore();
    }
  });
});

