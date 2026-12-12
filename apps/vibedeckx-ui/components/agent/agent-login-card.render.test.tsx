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
const submitAgentAuthInput = vi.fn();
vi.mock("@/lib/api", async (orig) => {
  const actual = await orig<typeof import("@/lib/api")>();
  return {
    ...actual,
    getAgentAuthMethods: vi.fn(async () => ({ methods: [{ id: "codex.device", label: "ChatGPT (device code)", available: true }], manualCommand: "codex login" })),
    startAgentAuthFlow: (...a: unknown[]) => startAgentAuthFlow(...a),
    submitAgentAuthInput: (...a: unknown[]) => submitAgentAuthInput(...a),
    cancelAgentAuthFlow: vi.fn(async () => {}),
    getFreshToken: vi.fn(async () => null),
    getWebSocketUrl: (p: string) => `ws://test${p}`,
  };
});

// The install card has its own tests; here only that it is what a missing CLI shows.
vi.mock("./agent-install-card", () => ({
  AgentInstallCard: ({ install, detail }: { install: { agentType: string }; detail?: string }) =>
    <div data-testid="install-card">install {install.agentType} {detail}</div>,
}));

import { AgentLoginCard, flowView } from "./agent-login-card";
import { formatRemaining } from "./agent-login-open-url";
import { AgentAuthStartError, cancelAgentAuthFlow, getAgentAuthMethods } from "@/lib/api";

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
  submitAgentAuthInput.mockReset();
});

/** Set a controlled input's value the way React notices. */
function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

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

  it("no CLI on the machine: becomes the install card", async () => {
    startAgentAuthFlow.mockRejectedValueOnce(new AgentAuthStartError("The codex CLI is not installed on this machine.", "cli_missing"));
    act(() => root.render(<AgentLoginCard auth={{ agentType: "codex" }} detail="Not logged in" messageIndex={1} fallback={<p>fallback</p>} />));
    await flush();
    await act(async () => button("Sign in")!.click());
    await flush();
    expect(container.querySelector('[data-testid="install-card"]')!.textContent).toBe("install codex Not logged in");
    expect(container.querySelector('[data-testid="agent-login-card"]')).toBeNull();
    expect(container.textContent).not.toContain("not installed on this machine");
  });

  it("no CLI, inside an install card: hands it back instead of nesting another", async () => {
    const onCliMissing = vi.fn();
    startAgentAuthFlow.mockRejectedValueOnce(new AgentAuthStartError("missing", "cli_missing"));
    act(() => root.render(<AgentLoginCard auth={{ agentType: "codex" }} messageIndex={1} fallback={null} onCliMissing={onCliMissing} />));
    await flush();
    await act(async () => button("Sign in")!.click());
    await flush();
    expect(onCliMissing).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-testid="install-card"]')).toBeNull();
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

  describe("device code (open_url)", () => {
    async function startFlow(agentType: "codex" | "fx" = "codex", suggestedMethodId?: string) {
      startAgentAuthFlow.mockResolvedValueOnce({ flowId: "flow-dev" });
      act(() => root.render(<AgentLoginCard auth={{ agentType, suggestedMethodId }} messageIndex={1} fallback={null} />));
      await flush();
      await act(async () => button("Sign in")!.click());
      await flush();
      return FakeWs.last!;
    }

    it("shows the link, the code, a countdown and a waiting state; turns to success on approval", async () => {
      const ws = await startFlow();
      act(() => ws.emit({ type: "steps", steps: [] }));
      expect(container.textContent).toContain("Waiting for Codex to print the sign-in link");
      expect(container.querySelector('[data-testid="terminal"]')).toBeNull();

      act(() => ws.emit({ type: "steps", steps: [{
        kind: "open_url", id: "open_url", url: "https://auth.openai.com/codex/device", code: "ABCD-12345", expiresAt: Date.now() + 15 * 60_000,
      }] }));
      const link = container.querySelector<HTMLAnchorElement>('a[href="https://auth.openai.com/codex/device"]')!;
      expect(link.target).toBe("_blank");
      expect(link.rel).toContain("noopener");
      expect(link.textContent).toContain("Open sign-in page");
      expect(container.querySelector('[data-testid="agent-login-code"]')!.textContent).toBe("ABCD-12345");
      expect(container.textContent).toMatch(/Expires in 1[45]:\d\d/);
      expect(container.textContent).toContain("Waiting for you to approve in the browser");
      expect(button("Cancel")).toBeDefined();
      expect(container.querySelector('[data-testid="terminal"]')).toBeNull();

      act(() => ws.emit({ type: "done", result: "succeeded", status: { state: "ok" } }));
      expect(container.textContent).toContain('Codex is signed in on "box"');
      expect(container.querySelector('[data-testid="agent-login-open-url"]')).toBeNull();
      expect(button("Resend")).toBeDefined();
    });

    it("copies the code", async () => {
      const writeText = vi.fn(async () => {});
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      const ws = await startFlow();
      act(() => ws.emit({ type: "steps", steps: [{ kind: "open_url", id: "open_url", url: "https://x.example/device", code: "WXYZ-0000" }] }));
      await act(async () => button("Copy")!.click());
      expect(writeText).toHaveBeenCalledWith("WXYZ-0000");
      expect(button("Copied")).toBeDefined();
    });

    it("'Use terminal instead' shows the terminal, and can go back", async () => {
      const ws = await startFlow();
      act(() => ws.emit({ type: "steps", steps: [{ kind: "open_url", id: "open_url", url: "https://x.example/device", code: "C-1" }] }));
      await act(async () => button("Use terminal instead")!.click());
      expect(container.querySelector('[data-testid="terminal"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="agent-login-open-url"]')).toBeNull();
      await act(async () => button("Show link and code")!.click());
      expect(container.querySelector('[data-testid="agent-login-open-url"]')).not.toBeNull();
    });

    it("falls back to the terminal when the worker sends raw_terminal or a step kind this UI does not know", async () => {
      const ws = await startFlow();
      act(() => ws.emit({ type: "steps", steps: [{ kind: "raw_terminal", id: "terminal" }] }));
      expect(container.querySelector('[data-testid="terminal"]')).not.toBeNull();
      act(() => ws.emit({ type: "steps", steps: [{ kind: "future_kind", id: "x" }] }));
      expect(container.querySelector('[data-testid="terminal"]')).not.toBeNull();
    });

    it("switching method mid-flow cancels the running one, then starts the picked one", async () => {
      vi.mocked(getAgentAuthMethods).mockResolvedValueOnce({ methods: [
        { id: "fx.vercel-device", label: "Vercel AI Gateway (device code)", available: true },
        { id: "fx.grok", label: "Grok subscription (paste code)", available: true },
      ] });
      const ws = await startFlow("fx", "fx.vercel-device");
      act(() => ws.emit({ type: "steps", steps: [{ kind: "open_url", id: "open_url", url: "https://vercel.com/oauth/device?user_code=A-B", code: "A-B" }] }));
      startAgentAuthFlow.mockResolvedValueOnce({ flowId: "flow-grok" });
      const grok = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent?.startsWith("Grok"))!;
      await act(async () => grok.click());
      await flush();
      expect(vi.mocked(cancelAgentAuthFlow)).toHaveBeenCalledWith("flow-dev");
      expect(startAgentAuthFlow).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("Switching sign-in method");

      act(() => ws.emit({ type: "done", result: "cancelled", status: { state: "missing" }, message: "Sign-in was cancelled." }));
      await flush();
      expect(startAgentAuthFlow).toHaveBeenLastCalledWith(SERVER, "fx", "fx.grok", { skipIfSignedIn: true });
      expect(FakeWs.last!.url).toBe("ws://test/api/agent-auth/flows/flow-grok/stream");
      expect(container.textContent).not.toContain("Sign-in didn't complete");
    });

    it("a sign-in that fails before printing a link still shows what the CLI printed", async () => {
      const ws = await startFlow();
      act(() => {
        ws.emit({ type: "steps", steps: [] });
        ws.emit({ type: "output", data: "Error: network unreachable\r\n" });
        ws.emit({ type: "done", result: "failed", status: { state: "missing" }, message: "Still not signed in." });
      });
      expect(container.textContent).toContain("Sign-in didn't complete");
      expect(container.querySelector('[data-testid="terminal"]')).not.toBeNull();
    });

    it.each(["cancelled", "timeout"] as const)("no terminal after %s, even from the terminal view", async (result) => {
      const ws = await startFlow();
      act(() => {
        ws.emit({ type: "steps", steps: [{ kind: "open_url", id: "open_url", url: "https://x.example/device", code: "C-1" }] });
        ws.emit({ type: "output", data: "2. Enter this one-time code\r\n   C-1\r\n" });
      });
      await act(async () => button("Use terminal instead")!.click());
      expect(container.querySelector('[data-testid="terminal"]')).not.toBeNull();
      act(() => ws.emit({ type: "done", result, status: { state: "missing" } }));
      expect(container.querySelector('[data-testid="terminal"]')).toBeNull();
      expect(button("Try again")).toBeDefined();
    });

    it("a failure after the code was shown also shows the terminal output", async () => {
      const ws = await startFlow();
      act(() => {
        ws.emit({ type: "steps", steps: [{ kind: "open_url", id: "open_url", url: "https://x.example/device", code: "C-1" }] });
        ws.emit({ type: "output", data: "Error: device code rejected\r\n" });
        ws.emit({ type: "done", result: "failed", status: { state: "missing" } });
      });
      expect(container.querySelector('[data-testid="terminal"]')).not.toBeNull();
    });

    it("a switch whose cancel fails is undone: the running flow stays usable", async () => {
      vi.mocked(getAgentAuthMethods).mockResolvedValueOnce({ methods: [
        { id: "fx.vercel-device", label: "Vercel AI Gateway (device code)", available: true },
        { id: "fx.grok", label: "Grok subscription (paste code)", available: true },
      ] });
      const ws = await startFlow("fx", "fx.vercel-device");
      act(() => ws.emit({ type: "steps", steps: [{ kind: "open_url", id: "open_url", url: "https://vercel.com/oauth/device?user_code=A-B", code: "A-B" }] }));
      vi.mocked(cancelAgentAuthFlow).mockRejectedValueOnce(new Error("machine offline"));
      const grok = () => [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent?.startsWith("Grok"))!;
      await act(async () => grok().click());
      await flush();
      expect(container.querySelector('[data-testid="agent-login-code"]')!.textContent).toBe("A-B");
      expect(button("Cancel")!.disabled).toBe(false);
      expect(button("Use another method")!.disabled).toBe(false);
      expect(container.textContent).toContain("Couldn't switch: machine offline");
      // Retry works.
      startAgentAuthFlow.mockResolvedValueOnce({ flowId: "flow-grok" });
      await act(async () => grok().click());
      await flush();
      act(() => ws.emit({ type: "done", result: "cancelled", status: { state: "missing" } }));
      await flush();
      expect(startAgentAuthFlow).toHaveBeenLastCalledWith(SERVER, "fx", "fx.grok", { skipIfSignedIn: true });
    });

    it("a cancel that fails after its flow already ended does not undo a later switch", async () => {
      vi.mocked(getAgentAuthMethods).mockResolvedValueOnce({ methods: [
        { id: "fx.vercel-device", label: "Vercel AI Gateway (device code)", available: true },
        { id: "fx.grok", label: "Grok subscription (paste code)", available: true },
      ] });
      const ws = await startFlow("fx", "fx.vercel-device");
      act(() => ws.emit({ type: "steps", steps: [{ kind: "open_url", id: "open_url", url: "https://vercel.com/oauth/device?user_code=A-B", code: "A-B" }] }));
      const item = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent?.startsWith(label))!;

      // Switch to Grok: the cancel request hangs, then fails late.
      let failFirstCancel!: (e: Error) => void;
      vi.mocked(cancelAgentAuthFlow).mockImplementationOnce(() => new Promise((_, reject) => { failFirstCancel = reject; }));
      startAgentAuthFlow.mockResolvedValueOnce({ flowId: "flow-grok" });
      await act(async () => item("Grok").click());
      await flush();
      // …but the Vercel flow did end, and Grok started.
      act(() => ws.emit({ type: "done", result: "cancelled", status: { state: "missing" } }));
      await flush();
      const grokWs = FakeWs.last!;
      expect(grokWs.url).toBe("ws://test/api/agent-auth/flows/flow-grok/stream");
      act(() => grokWs.emit({ type: "steps", steps: [{ kind: "raw_terminal", id: "terminal" }] }));

      // Back to Vercel; that cancel succeeds. Then the first one fails.
      startAgentAuthFlow.mockResolvedValueOnce({ flowId: "flow-vercel-2" });
      await act(async () => item("Vercel").click());
      await flush();
      await act(async () => failFirstCancel(new Error("timeout")));
      await flush();
      expect(container.textContent).not.toContain("Couldn't switch");
      act(() => grokWs.emit({ type: "done", result: "cancelled", status: { state: "missing" } }));
      await flush();
      expect(startAgentAuthFlow).toHaveBeenLastCalledWith(SERVER, "fx", "fx.vercel-device", { skipIfSignedIn: true });
      expect(FakeWs.last!.url).toBe("ws://test/api/agent-auth/flows/flow-vercel-2/stream");
      expect(button("Try again")).toBeUndefined();
    });

    it("a cancel error right behind the flow's done (same tick) does not undo the switch", async () => {
      vi.mocked(getAgentAuthMethods).mockResolvedValueOnce({ methods: [
        { id: "fx.vercel-device", label: "Vercel AI Gateway (device code)", available: true },
        { id: "fx.grok", label: "Grok subscription (paste code)", available: true },
      ] });
      const ws = await startFlow("fx", "fx.vercel-device");
      act(() => ws.emit({ type: "steps", steps: [{ kind: "open_url", id: "open_url", url: "https://vercel.com/oauth/device?user_code=A-B", code: "A-B" }] }));
      let failCancel!: (e: Error) => void;
      vi.mocked(cancelAgentAuthFlow).mockImplementationOnce(() => new Promise((_, reject) => { failCancel = reject; }));
      startAgentAuthFlow.mockResolvedValueOnce({ flowId: "flow-grok" });
      const grok = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent?.startsWith("Grok"))!;
      await act(async () => grok.click());
      // Both callbacks before React re-renders.
      await act(async () => {
        ws.emit({ type: "done", result: "cancelled", status: { state: "missing" } });
        failCancel(new Error("timeout"));
        await Promise.resolve();
      });
      await flush();
      expect(startAgentAuthFlow).toHaveBeenLastCalledWith(SERVER, "fx", "fx.grok", { skipIfSignedIn: true });
      expect(container.textContent).not.toContain("Couldn't switch");
      expect(button("Try again")).toBeUndefined();
    });

    it("after re-attaching to a flow started elsewhere, every method can be picked to switch", async () => {
      vi.mocked(getAgentAuthMethods).mockResolvedValueOnce({ methods: [
        { id: "fx.vercel-device", label: "Vercel AI Gateway (device code)", available: true },
        { id: "fx.grok", label: "Grok subscription (paste code)", available: true },
      ] });
      act(() => root.render(<AgentLoginCard auth={{ agentType: "fx", suggestedMethodId: "fx.vercel-device" }} messageIndex={1} fallback={null} />));
      await flush();
      // Another tab already runs the Vercel sign-in; picking Grok re-attaches to it.
      startAgentAuthFlow.mockRejectedValueOnce(new AgentAuthStartError("busy", "flow_in_progress", "flow-vercel"));
      const grok = () => [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent?.startsWith("Grok"))!;
      await act(async () => grok().click());
      await flush();
      const ws = FakeWs.last!;
      expect(ws.url).toBe("ws://test/api/agent-auth/flows/flow-vercel/stream");
      act(() => ws.emit({ type: "steps", steps: [{ kind: "open_url", id: "open_url", url: "https://vercel.com/oauth/device?user_code=A-B", code: "A-B" }] }));
      vi.mocked(cancelAgentAuthFlow).mockClear();
      await act(async () => grok().click());
      await flush();
      expect(vi.mocked(cancelAgentAuthFlow)).toHaveBeenCalledWith("flow-vercel");
    });
  });
});

describe("paste a code, paste a callback, enter a key", () => {
  async function startFlow(agentType: "claude-code" | "fx", methods: object[], suggestedMethodId?: string) {
    vi.mocked(getAgentAuthMethods).mockResolvedValueOnce({ methods } as never);
    startAgentAuthFlow.mockResolvedValueOnce({ flowId: "flow-p3" });
    act(() => root.render(<AgentLoginCard auth={{ agentType, suggestedMethodId }} messageIndex={1} fallback={null} />));
    await flush();
    await act(async () => button("Sign in")!.click());
    await flush();
    return FakeWs.last!;
  }
  const submit = async (testId: string, value: string) => {
    const form = container.querySelector<HTMLFormElement>(`[data-testid="${testId}"]`)!;
    type(form.querySelector("input")!, value);
    await act(async () => form.requestSubmit());
    await flush();
  };

  it("ask_text: the link and a code box together; the code goes to the machine and the box clears", async () => {
    const ws = await startFlow("claude-code", [{ id: "claude.claudeai", label: "Claude account", available: true }]);
    act(() => ws.emit({ type: "steps", steps: [
      { kind: "open_url", id: "open_url", url: "https://claude.ai/oauth/authorize?x" },
      { kind: "ask_text", id: "ask_text", label: "Authorization code from the sign-in page", secret: false },
    ] }));
    expect(container.querySelector('a[href="https://claude.ai/oauth/authorize?x"]')).not.toBeNull();
    expect(container.textContent).toContain("paste the code it shows");
    // Not "waiting for approval": the user has something to do.
    expect(container.textContent).not.toContain("Waiting for you to approve");
    expect(container.querySelector('[data-testid="terminal"]')).toBeNull();
    submitAgentAuthInput.mockResolvedValueOnce({});
    await submit("agent-login-ask-text", "THE-CODE#1");
    expect(submitAgentAuthInput).toHaveBeenCalledWith("flow-p3", "ask_text", "THE-CODE#1");
    expect(container.querySelector<HTMLInputElement>('[data-testid="agent-login-ask-text"] input')!.value).toBe("");
    expect(container.textContent).toContain("Waiting for Claude Code to finish signing in");
  });

  it("ask_text: a refusal from the machine is shown and the code kept for another try", async () => {
    const ws = await startFlow("claude-code", [{ id: "claude.claudeai", label: "Claude account", available: true }]);
    act(() => ws.emit({ type: "steps", steps: [{ kind: "ask_text", id: "ask_text", label: "Code", secret: true }] }));
    expect(container.querySelector<HTMLInputElement>('[data-testid="agent-login-ask-text"] input')!.type).toBe("password");
    submitAgentAuthInput.mockRejectedValueOnce(new Error("Paste the code as a single line."));
    await submit("agent-login-ask-text", "abc");
    expect(container.textContent).toContain("Paste the code as a single line.");
    expect(container.querySelector<HTMLInputElement>('[data-testid="agent-login-ask-text"] input')!.value).toBe("abc");
  });

  it("loopback_paste: explains the page that won't load; a refused address can be pasted again", async () => {
    const ws = await startFlow("fx", [{ id: "fx.codex", label: "ChatGPT subscription", available: true }]);
    act(() => ws.emit({ type: "steps", steps: [
      { kind: "open_url", id: "open_url", url: "https://auth.openai.com/oauth/authorize?x" },
      { kind: "loopback_paste", id: "loopback", port: 1455 },
    ] }));
    expect(container.textContent).toContain("localhost:1455");
    expect(container.textContent).toContain("paste the address the browser lands on");
    submitAgentAuthInput.mockResolvedValueOnce({ httpStatus: 400 });
    await submit("agent-login-loopback", "http://localhost:1455/auth/callback?code=c&state=s");
    expect(container.textContent).toContain("didn't accept that address (HTTP 400)");
    submitAgentAuthInput.mockRejectedValueOnce(new Error("That address is from a different sign-in attempt."));
    await submit("agent-login-loopback", "http://localhost:1455/auth/callback?code=c&state=zzz");
    expect(container.textContent).toContain("different sign-in attempt");
    submitAgentAuthInput.mockResolvedValueOnce({ httpStatus: 302 });
    await submit("agent-login-loopback", "http://localhost:1455/auth/callback?code=c&state=s");
    expect(container.textContent).toContain("Delivered. Waiting for fx to finish signing in");
  });

  it("an API-key method asks for the key first, then starts with it (never skipped as already signed in)", async () => {
    vi.mocked(getAgentAuthMethods).mockResolvedValueOnce({ methods: [
      { id: "fx.vercel-device", label: "Vercel AI Gateway (device code)", available: true },
      { id: "fx.vercel-key", label: "Vercel AI Gateway API key", available: true, secretInput: { label: "AI Gateway API key" } },
    ] });
    act(() => root.render(<AgentLoginCard auth={{ agentType: "fx", suggestedMethodId: "fx.vercel-device" }} messageIndex={1} fallback={null} />));
    await flush();
    const item = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent?.startsWith("Vercel AI Gateway API key"))!;
    await act(async () => item.click());
    await flush();
    expect(startAgentAuthFlow).not.toHaveBeenCalled();
    const form = container.querySelector<HTMLFormElement>('[data-testid="agent-login-secret"]')!;
    expect(form.querySelector("input")!.type).toBe("password");
    startAgentAuthFlow.mockResolvedValueOnce({ flowId: "flow-key" });
    type(form.querySelector("input")!, "vck_secret");
    await act(async () => form.requestSubmit());
    await flush();
    expect(startAgentAuthFlow).toHaveBeenCalledWith(SERVER, "fx", "fx.vercel-key", { secret: "vck_secret" });
    act(() => FakeWs.last!.emit({ type: "steps", steps: [] }));
    expect(container.textContent).toContain("Waiting for fx to save the key");
    expect(container.textContent).not.toContain("vck_secret");
  });

  it("switching to another key method clears a key typed but not sent", async () => {
    vi.mocked(getAgentAuthMethods).mockResolvedValueOnce({ methods: [
      { id: "fx.vercel-device", label: "Vercel AI Gateway (device code)", available: true },
      { id: "fx.vercel-key", label: "Vercel AI Gateway API key", available: true, secretInput: { label: "AI Gateway API key" } },
      { id: "fx.google-key", label: "Gemini API key", available: true, secretInput: { label: "Gemini API key" } },
    ] });
    act(() => root.render(<AgentLoginCard auth={{ agentType: "fx", suggestedMethodId: "fx.vercel-device" }} messageIndex={1} fallback={null} />));
    await flush();
    const pick = async (label: string) => {
      const item = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent?.startsWith(label))!;
      await act(async () => item.click());
      await flush();
    };
    await pick("Vercel AI Gateway API key");
    type(container.querySelector<HTMLInputElement>('[data-testid="agent-login-secret"] input')!, "vck_typed_not_sent");
    await pick("Gemini API key");
    const form = container.querySelector<HTMLFormElement>('[data-testid="agent-login-secret"]')!;
    expect(form.textContent).toContain("Gemini API key");
    expect(form.querySelector("input")!.value).toBe("");
    expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
    await act(async () => form.requestSubmit());
    expect(startAgentAuthFlow).not.toHaveBeenCalled();
  });
});

describe("flowView", () => {
  it("structured only when every step is one the card renders", () => {
    expect(flowView(null, false)).toBe("starting");
    expect(flowView([], false)).toBe("starting");
    expect(flowView([{ kind: "open_url", id: "o", url: "https://x" }], false)).toBe("structured");
    expect(flowView([{ kind: "open_url", id: "o", url: "https://x" }], true)).toBe("terminal");
    expect(flowView([{ kind: "open_url", id: "o", url: "https://x" }, { kind: "ask_text", id: "a", label: "Code", secret: false }], false)).toBe("structured");
    expect(flowView([{ kind: "open_url", id: "o", url: "https://x" }, { kind: "loopback_paste", id: "l", port: 1455 }], false)).toBe("structured");
    expect(flowView([{ kind: "open_url", id: "o", url: "https://x" }, { kind: "future_kind", id: "f" } as never], false)).toBe("terminal");
    expect(flowView([{ kind: "raw_terminal", id: "t" }], false)).toBe("terminal");
  });

  it("formats the time left on a code", () => {
    expect(formatRemaining(15 * 60_000)).toBe("15:00");
    expect(formatRemaining(65_500)).toBe("1:06");
    expect(formatRemaining(-5)).toBe("0:00");
    expect(formatRemaining(3_600_000 + 5_000)).toBe("1:00:05");
  });
});
