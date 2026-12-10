// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AgentMessage } from "@/hooks/use-agent-session";

const SERVER = "11111111-2222-3333-4444-555555555555";
const PROJECT = "66666666-7777-8888-9999-000000000000";
const messages: AgentMessage[] = [
  { type: "user", content: "fix the bug", timestamp: 0 },
  { type: "error", message: "Not logged in", timestamp: 0, auth: { agentType: "codex" } },
];
const sendMessage = vi.fn();

vi.mock("./agent-conversation", () => ({
  useOptionalAgentConversation: () => ({
    sessionId: `remote-${SERVER}-${PROJECT}-abc`, targetLabel: "box", providers: [], messages, sendMessage,
  }),
}));
vi.mock("next/dynamic", () => ({ default: () => () => <div data-testid="terminal" /> }));

const startAgentAuthFlow = vi.fn();
vi.mock("@/lib/api", async (orig) => {
  const actual = await orig<typeof import("@/lib/api")>();
  return {
    ...actual,
    getAgentAuthMethods: vi.fn(async () => [{ id: "codex.device", label: "ChatGPT (device code)", available: true }]),
    startAgentAuthFlow: (...a: unknown[]) => startAgentAuthFlow(...a),
    cancelAgentAuthFlow: vi.fn(async () => {}),
    getFreshToken: vi.fn(async () => null),
    getWebSocketUrl: (p: string) => `ws://test${p}`,
  };
});

import { AgentLoginCard } from "./agent-login-card";
import { AgentAuthStartError } from "@/lib/api";

class FakeWs {
  static last: FakeWs | null = null;
  static OPEN = 1;
  readyState = 1;
  url: string;
  onmessage: ((m: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(url: string) { this.url = url; FakeWs.last = this; }
  send() {}
  close() { this.onclose?.(); }
  emit(event: unknown) { this.onmessage?.({ data: JSON.stringify(event) }); }
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
const button = (text: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text));

beforeEach(() => {
  FakeWs.last = null;
  vi.stubGlobal("WebSocket", FakeWs);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  sendMessage.mockReset();
  startAgentAuthFlow.mockReset();
});

async function signInAndSucceed() {
  act(() => root.render(<AgentLoginCard auth={{ agentType: "codex" }} messageIndex={1} />));
  await act(async () => button("Sign in")!.click());
  await flush();
  await act(async () => button("Sign in")!.click());
  await flush();
  const ws = FakeWs.last!;
  act(() => {
    ws.emit({ type: "steps", steps: [{ kind: "raw_terminal", id: "terminal" }] });
    ws.emit({ type: "done", result: "succeeded", status: { state: "ok" } });
  });
  return ws;
}

describe("AgentLoginCard", () => {
  it("re-attaches to a sign-in already running on the machine (card remounted)", async () => {
    startAgentAuthFlow.mockRejectedValueOnce(new AgentAuthStartError("busy", "flow_in_progress", "flow-running"));
    const ws = await signInAndSucceed();
    expect(ws.url).toBe("ws://test/api/agent-auth/flows/flow-running/stream");
    expect(container.textContent).toContain("Signed in.");
  });

  it("keeps Retry available when the send fails, and resends the failed turn's message", async () => {
    startAgentAuthFlow.mockResolvedValueOnce({ flowId: "flow-1" });
    await signInAndSucceed();
    sendMessage.mockResolvedValueOnce(false);
    await act(async () => button("Resend")!.click());
    await flush();
    expect(sendMessage).toHaveBeenLastCalledWith("fix the bug");
    expect(button("Resend")!.disabled).toBe(false);

    sendMessage.mockResolvedValueOnce(true);
    await act(async () => button("Resend")!.click());
    await flush();
    expect(button("Sent")!.disabled).toBe(true);
  });

  it("offers Retry without signing in here (signed in from another session or a terminal)", async () => {
    act(() => root.render(<AgentLoginCard auth={{ agentType: "codex" }} messageIndex={1} />));
    sendMessage.mockResolvedValueOnce(true);
    await act(async () => button("Resend")!.click());
    await flush();
    expect(sendMessage).toHaveBeenCalledWith("fix the bug");
    expect(startAgentAuthFlow).not.toHaveBeenCalled();
    expect(button("Sent")!.disabled).toBe(true);
  });

  it("skips the login when the machine is already signed in, and can still force it", async () => {
    startAgentAuthFlow.mockResolvedValueOnce({ alreadySignedIn: true, status: { state: "ok", account: "me@example.com" } });
    act(() => root.render(<AgentLoginCard auth={{ agentType: "codex" }} messageIndex={1} />));
    await act(async () => button("Sign in")!.click());
    await flush();
    await act(async () => button("Sign in")!.click());
    await flush();
    expect(startAgentAuthFlow).toHaveBeenLastCalledWith(SERVER, "codex", "codex.device", { skipIfSignedIn: true });
    expect(container.textContent).toContain("Already signed in as me@example.com.");
    expect(FakeWs.last).toBeNull();
    expect(button("Resend")).toBeDefined();

    startAgentAuthFlow.mockResolvedValueOnce({ flowId: "flow-2" });
    await act(async () => button("Sign in again")!.click());
    await flush();
    expect(startAgentAuthFlow).toHaveBeenLastCalledWith(SERVER, "codex", "codex.device", { skipIfSignedIn: false });
    expect(FakeWs.last!.url).toBe("ws://test/api/agent-auth/flows/flow-2/stream");
  });
});
