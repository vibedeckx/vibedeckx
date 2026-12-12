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
// Radix menus do not open in jsdom; render them flat so items are clickable.
vi.mock("@/components/ui/dropdown-menu", () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  return {
    DropdownMenu: Pass, DropdownMenuTrigger: Pass,
    DropdownMenuContent: ({ children }: { children?: React.ReactNode }) => <div data-testid="method-menu">{children}</div>,
    DropdownMenuItem: ({ children, onSelect, disabled }: { children?: React.ReactNode; onSelect: () => void; disabled?: boolean }) =>
      <button role="menuitem" disabled={disabled} onClick={onSelect}>{children}</button>,
  };
});

const startAgentAuthFlow = vi.fn();
vi.mock("@/lib/api", async (orig) => {
  const actual = await orig<typeof import("@/lib/api")>();
  return {
    ...actual,
    getAgentAuthMethods: vi.fn(async () => ({ methods: [{ id: "codex.device", label: "ChatGPT (device code)", available: true }], manualCommand: "codex login" })),
    startAgentAuthFlow: (...a: unknown[]) => startAgentAuthFlow(...a),
    cancelAgentAuthFlow: vi.fn(async () => {}),
    getFreshToken: vi.fn(async () => null),
    getWebSocketUrl: (p: string) => `ws://test${p}`,
  };
});

import { AgentLoginCard } from "./agent-login-card";
import { AgentAuthStartError, getAgentAuthMethods } from "@/lib/api";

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
  act(() => root.render(<AgentLoginCard auth={{ agentType: "codex" }} messageIndex={1} fallback={<p>fallback</p>} />));
  await flush(); // methods load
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
    expect(container.textContent).toContain('Codex is signed in on "box"');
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
    act(() => root.render(<AgentLoginCard auth={{ agentType: "codex" }} messageIndex={1} fallback={<p>fallback</p>} />));
    sendMessage.mockResolvedValueOnce(true);
    await act(async () => button("Resend")!.click());
    await flush();
    expect(sendMessage).toHaveBeenCalledWith("fix the bug");
    expect(startAgentAuthFlow).not.toHaveBeenCalled();
    expect(button("Sent")!.disabled).toBe(true);
  });

  it("skips the login when the machine is already signed in, and can still force it", async () => {
    startAgentAuthFlow.mockResolvedValueOnce({ alreadySignedIn: true, status: { state: "ok", account: "me@example.com" } });
    act(() => root.render(<AgentLoginCard auth={{ agentType: "codex" }} messageIndex={1} fallback={<p>fallback</p>} />));
    await flush();
    // One click: the card is already open, Sign in starts right away.
    await act(async () => button("Sign in")!.click());
    await flush();
    expect(startAgentAuthFlow).toHaveBeenLastCalledWith(SERVER, "codex", "codex.device", { skipIfSignedIn: true });
    expect(container.textContent).toContain('Codex is already signed in on "box"');
    expect(container.textContent).toContain("Signed in as me@example.com.");
    expect(FakeWs.last).toBeNull();
    expect(button("Resend")).toBeDefined();

    startAgentAuthFlow.mockResolvedValueOnce({ flowId: "flow-2" });
    await act(async () => button("Sign in again")!.click());
    await flush();
    expect(startAgentAuthFlow).toHaveBeenLastCalledWith(SERVER, "codex", "codex.device", { skipIfSignedIn: false });
    expect(FakeWs.last!.url).toBe("ws://test/api/agent-auth/flows/flow-2/stream");
  });

  it("shows a sign-in card, not an error: title, one-click Sign in, Resend, folded Details", async () => {
    act(() => root.render(
      <AgentLoginCard auth={{ agentType: "codex" }} detail="unexpected status 401 Unauthorized" messageIndex={1} fallback={<p>fallback</p>} />,
    ));
    await flush();
    expect(container.textContent).toContain('Codex isn\'t signed in on "box"');
    expect(container.textContent).toContain("Sign in to continue. This signs in Codex for every session on that machine.");
    expect(container.textContent).not.toContain("fallback");
    expect(button("Sign in")!.disabled).toBe(false);
    expect(button("Resend")).toBeDefined();
    const details = container.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain("Two ways to sign in");
    expect(details.textContent).toContain('Or open a terminal on "box" as the user running the worker and run codex login.');
    expect(details.textContent).toContain("Original error");
    expect(details.textContent).toContain("401 Unauthorized");
  });

  it("known source: plain Sign in, and 'Use another method' opens a menu that starts right away", async () => {
    vi.mocked(getAgentAuthMethods).mockResolvedValueOnce({ methods: [
      { id: "fx.vercel-device", label: "Vercel AI Gateway (device code)", available: true },
      { id: "fx.grok", label: "Grok subscription (paste code)", available: true },
      { id: "fx.codex", label: "ChatGPT subscription", available: false },
    ] });
    startAgentAuthFlow.mockResolvedValueOnce({ flowId: "flow-grok" });
    act(() => root.render(<AgentLoginCard auth={{ agentType: "fx", suggestedMethodId: "fx.vercel-device" }} messageIndex={1} fallback={null} />));
    await flush();
    expect(container.querySelector("select")).toBeNull();
    expect(button("Sign in")!.textContent).toBe("Sign in");
    expect(button("Use another method")).toBeDefined();
    const items = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    expect(items.find((b) => b.textContent?.startsWith("ChatGPT"))!.disabled).toBe(true);
    await act(async () => items.find((b) => b.textContent?.startsWith("Grok"))!.click());
    await flush();
    expect(startAgentAuthFlow).toHaveBeenLastCalledWith(SERVER, "fx", "fx.grok", { skipIfSignedIn: true });
  });

  it("with an unknown source the button itself opens the menu", async () => {
    vi.mocked(getAgentAuthMethods).mockResolvedValueOnce({ methods: [
      { id: "fx.vercel-device", label: "Vercel AI Gateway (device code)", available: true },
      { id: "fx.grok", label: "Grok subscription (paste code)", available: true },
    ] });
    act(() => root.render(<AgentLoginCard auth={{ agentType: "fx" }} messageIndex={1} fallback={null} />));
    await flush();
    expect(button("Use another method")).toBeUndefined();
    expect(container.querySelectorAll('[role="menuitem"]')).toHaveLength(2);
  });

  it("a single method is a plain Sign in with no menu", async () => {
    act(() => root.render(<AgentLoginCard auth={{ agentType: "codex" }} messageIndex={1} fallback={null} />));
    await flush();
    expect(button("Sign in")!.textContent).toBe("Sign in");
    expect(container.querySelector('[data-testid="method-menu"]')).toBeNull();
  });
});
