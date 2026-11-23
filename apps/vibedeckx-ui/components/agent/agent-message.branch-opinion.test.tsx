// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("./agent-conversation", () => ({
  useOptionalAgentConversation: () => null,
  useAgentConversation: () => null,
}));
vi.mock("@/hooks/global-event-stream", () => ({ useGlobalEventStream: () => {} }));

import { AgentMessageItem } from "./agent-message";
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

describe("user message with a branch opinion", () => {
  it("renders the opinion as a markdown card and hides the preamble and tags", async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const content = prependSendBackQuotes("Focus on the locking part", [{
      key: "s:1", targetSessionId: "p", agentName: "Codex", createdAt: 0,
      original: "Use a **mutex**.", text: "Use a **mutex**.",
    }]);
    const message = { type: "user", content, timestamp: Date.now() } as AgentMessage;
    await act(async () => root!.render(<AgentMessageItem message={message} messageIndex={0} />));

    const card = container.querySelector("[data-branch-opinion]");
    expect(card).not.toBeNull();
    expect(card!.textContent).toContain("Codex");
    expect(card!.querySelector("[data-streamdown=strong]")?.textContent).toBe("mutex");
    expect(container.textContent).toContain("Focus on the locking part");
    expect(container.textContent).not.toContain("branch-opinion");
    expect(container.textContent).not.toContain("not the user's own view");
  });
});
