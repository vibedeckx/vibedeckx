// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("./agent-conversation", () => ({
  useOptionalAgentConversation: () => null,
  useAgentConversation: () => null,
}));
vi.mock("@/hooks/global-event-stream", () => ({ useGlobalEventStream: () => {} }));

import { AgentMessageItem } from "./agent-message";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
afterEach(() => { act(() => root.unmount()); container.remove(); });

function render(node: React.ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(node));
}

it("shows the CLI's original text collapsed under a login error", () => {
  render(<AgentMessageItem messageIndex={0} message={{
    type: "error", timestamp: 0,
    message: "Codex isn't signed in on this machine. Sign in below, or run `codex login` …",
    detail: "unexpected status 401 Unauthorized: Missing bearer",
    auth: { agentType: "codex" },
  }} />);
  const details = container.querySelector("details");
  expect(details).not.toBeNull();
  expect(details!.open).toBe(false);
  expect(details!.querySelector("summary")!.textContent).toBe("Details");
  expect(details!.textContent).toContain("401 Unauthorized");
});

it("an ordinary error has no details", () => {
  render(<AgentMessageItem messageIndex={0} message={{ type: "error", timestamp: 0, message: "API Error: 529" }} />);
  expect(container.querySelector("details")).toBeNull();
  expect(container.textContent).toContain("API Error: 529");
});
