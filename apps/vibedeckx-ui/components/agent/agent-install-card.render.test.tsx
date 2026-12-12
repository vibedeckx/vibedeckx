// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AgentMessage } from "@/hooks/use-agent-session";
import type { AgentInstallStatus } from "@/lib/api";

const SERVER = "11111111-2222-3333-4444-555555555555";
const PROJECT = "66666666-7777-8888-9999-000000000000";
const messages: AgentMessage[] = [
  { type: "user", content: "fix the bug", timestamp: 0 },
  { type: "error", message: "Codex isn't installed on this machine.", timestamp: 0, install: { agentType: "codex" } },
];
const sendMessage = vi.fn();
let sessionId: string | null = `remote-${SERVER}-${PROJECT}-abc`;

vi.mock("./agent-conversation", () => ({
  useOptionalAgentConversation: () => ({ sessionId, targetLabel: "box", providers: [], messages, sendMessage }),
}));
vi.mock("next/dynamic", () => ({ default: () => () => <div data-testid="terminal" /> }));

const getAgentInstallStatus = vi.fn();
const startAgentInstallFlow = vi.fn();
const cancelAgentInstallFlow = vi.fn();
const setAgentNpxChoice = vi.fn();
vi.mock("@/lib/api", async (orig) => {
  const actual = await orig<typeof import("@/lib/api")>();
  return {
    ...actual,
    getAgentInstallStatus: (...a: unknown[]) => getAgentInstallStatus(...a),
    startAgentInstallFlow: (...a: unknown[]) => startAgentInstallFlow(...a),
    cancelAgentInstallFlow: (...a: unknown[]) => cancelAgentInstallFlow(...a),
    setAgentNpxChoice: (...a: unknown[]) => setAgentNpxChoice(...a),
    getFreshToken: async () => "tok",
    getWebSocketUrl: (path: string) => `ws://hub${path}`,
  };
});
vi.mock("./agent-login-card", async (orig) => {
  const actual = await orig<typeof import("./agent-login-card")>();
  return { ...actual, AgentLoginCard: ({ auth }: { auth: { agentType: string } }) => <div data-testid="login-card">sign in {auth.agentType}</div> };
});

class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 1;
  sent: string[] = [];
  onmessage: ((m: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) { FakeWebSocket.instances.push(this); }
  send(d: string) { this.sent.push(d); }
  close() { this.readyState = 3; this.onclose?.(); }
  emit(event: object) { this.onmessage?.({ data: JSON.stringify(event) }); }
}

import { AgentInstallCard, listMissing } from "./agent-install-card";

const COMMAND = "curl -fsSL https://chatgpt.com/codex/install.sh | sh";
const missing = (over: Partial<AgentInstallStatus> = {}): AgentInstallStatus => ({
  installed: false,
  methods: [{ id: "codex.standalone-sh", label: "Standalone installer", display: COMMAND, available: true, missing: [] }],
  docsUrl: "https://developers.openai.com/codex/cli",
  ...over,
});
const present: AgentInstallStatus = { ...missing(), installed: true, binary: { path: "/root/.local/bin/codex", version: "0.177.3" } };

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
const button = (text: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text));
const render = () => act(() => root.render(
  <AgentInstallCard install={{ agentType: "codex" }} detail="spawn npx ENOENT" messageIndex={1} fallback={<p>fallback</p>} />,
));

beforeEach(() => {
  sessionId = `remote-${SERVER}-${PROJECT}-abc`;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  sendMessage.mockReset();
  getAgentInstallStatus.mockReset();
  startAgentInstallFlow.mockReset();
  cancelAgentInstallFlow.mockReset();
  setAgentNpxChoice.mockReset();
  FakeWebSocket.instances = [];
});

describe("AgentInstallCard", () => {
  it("shows the machine's install command, the guide and the original error", async () => {
    getAgentInstallStatus.mockResolvedValue(missing());
    render();
    expect(container.textContent).toContain('Checking "box"');
    await flush();
    expect(getAgentInstallStatus).toHaveBeenCalledWith(SERVER, "codex");
    expect(container.textContent).toContain(`Codex isn't installed on "box"`);
    expect(container.querySelector('[data-testid="agent-install-command"]')!.textContent).toBe(COMMAND);
    expect(container.querySelector("a")!.getAttribute("href")).toBe("https://developers.openai.com/codex/cli");
    expect(container.textContent).toContain("spawn npx ENOENT");
    expect(container.textContent).not.toContain("Still not found");
  });

  it("copies the command", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    getAgentInstallStatus.mockResolvedValue(missing());
    render();
    await flush();
    await act(async () => button("Copy")!.click());
    expect(writeText).toHaveBeenCalledWith(COMMAND);
    expect(button("Copied")).toBeTruthy();
  });

  it("Check again: still missing says so; once installed, Resend sends the failed message", async () => {
    getAgentInstallStatus.mockResolvedValue(missing());
    render();
    await flush();
    await act(async () => button("Check again")!.click());
    await flush();
    expect(container.textContent).toContain('Still not found on "box"');

    getAgentInstallStatus.mockResolvedValue(present);
    await act(async () => button("Check again")!.click());
    await flush();
    expect(container.textContent).toContain('Codex 0.177.3 is installed on "box"');
    expect(container.querySelector('[data-testid="agent-install-command"]')).toBeNull();
    expect(button("Check again")).toBeUndefined();

    sendMessage.mockResolvedValue(true);
    await act(async () => button("Resend")!.click());
    await flush();
    expect(sendMessage).toHaveBeenCalledWith("fix the bug");
    expect(button("Sent")!.disabled).toBe(true);
  });

  it("already installed when the card opens (installed from elsewhere): straight to Resend", async () => {
    getAgentInstallStatus.mockResolvedValue(present);
    render();
    await flush();
    expect(container.textContent).toContain('Codex 0.177.3 is installed on "box"');
    expect(button("Resend")).toBeTruthy();
    expect(button("Check again")).toBeUndefined();
  });

  it("found but it does not run: says so, keeps the command and Check again", async () => {
    getAgentInstallStatus.mockResolvedValue(missing({ binary: { path: "/root/.local/bin/codex", version: null } }));
    render();
    await flush();
    expect(container.textContent).toContain(`Codex on "box" didn't run`);
    expect(container.textContent).toContain("Found /root/.local/bin/codex, but it didn't report a version");
    expect(container.textContent).not.toContain("is installed");
    expect(container.querySelector('[data-testid="agent-install-command"]')?.textContent).toBe(COMMAND);
    await act(async () => button("Check again")!.click());
    await flush();
    expect(container.textContent).not.toContain("Still not found");
    expect(button("Check again")).toBeTruthy();
  });

  it("names what the machine lacks for the installer", async () => {
    getAgentInstallStatus.mockResolvedValue(missing({
      methods: [{ id: "codex.standalone-sh", label: "Standalone installer", display: COMMAND, available: false, missing: ["curl"] }],
    }));
    render();
    await flush();
    expect(container.textContent).toContain(`This needs curl, which isn't on "box"`);
    expect(container.querySelector('[data-testid="agent-install-command"]')!.textContent).toBe(COMMAND);
  });

  it("a platform without an install command points at the guide", async () => {
    getAgentInstallStatus.mockResolvedValue(missing({ methods: [] }));
    render();
    await flush();
    expect(container.textContent).toContain('Follow the install guide on "box"');
    expect(container.querySelector('[data-testid="agent-install-command"]')).toBeNull();
    expect(container.querySelector("a")).toBeTruthy();
  });

  it("a failed check shows why and can be retried", async () => {
    getAgentInstallStatus.mockRejectedValue(new Error("The machine is offline."));
    render();
    await flush();
    expect(container.textContent).toContain("The machine is offline.");
    getAgentInstallStatus.mockResolvedValue(missing());
    await act(async () => button("Check again")!.click());
    await flush();
    expect(container.querySelector('[data-testid="agent-install-command"]')).toBeTruthy();
  });

  it("falls back to the plain error when the session is not on a machine", async () => {
    sessionId = "local-session";
    render();
    await flush();
    expect(container.textContent).toBe("fallback");
    expect(getAgentInstallStatus).not.toHaveBeenCalled();
  });

  it("offers npx instead of installing: saves the choice on the machine, then resends", async () => {
    getAgentInstallStatus.mockResolvedValue(missing({ canRun: true, npx: { available: true, chosen: false } }));
    setAgentNpxChoice.mockResolvedValue(undefined);
    sendMessage.mockResolvedValue(true);
    render();
    await flush();
    expect(button("Install")).toBeTruthy();
    await act(async () => button("Use npx and resend")!.click());
    await flush();
    expect(setAgentNpxChoice).toHaveBeenCalledWith(SERVER, "codex", true);
    expect(sendMessage).toHaveBeenCalledWith("fix the bug");
    expect(container.querySelector('[data-testid="agent-install-npx"]')).toBeNull();
  });

  it("while the npx choice is saving, Resend and Install wait: the message is sent once", async () => {
    getAgentInstallStatus.mockResolvedValue(missing({ canRun: true, npx: { available: true, chosen: false } }));
    let save!: () => void;
    setAgentNpxChoice.mockReturnValue(new Promise<void>((r) => { save = r; }));
    sendMessage.mockResolvedValue(true);
    render();
    await flush();
    await act(async () => button("Use npx and resend")!.click());
    await flush();
    expect(button("Resend")!.disabled).toBe(true);
    expect(button("Install")!.disabled).toBe(true);
    await act(async () => button("Resend")!.click());
    await act(async () => save());
    await flush();
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it("no npx offer when the machine lacks npx, or npx was already chosen", async () => {
    getAgentInstallStatus.mockResolvedValue(missing({ npx: { available: false, chosen: false } }));
    render();
    await flush();
    expect(container.querySelector('[data-testid="agent-install-npx"]')).toBeNull();
    getAgentInstallStatus.mockResolvedValue(missing({ npx: { available: true, chosen: true } }));
    await act(async () => button("Check again")!.click());
    await flush();
    expect(container.querySelector('[data-testid="agent-install-npx"]')).toBeNull();
  });

  it("a choice the machine refused says so and sends nothing", async () => {
    getAgentInstallStatus.mockResolvedValue(missing({ npx: { available: true, chosen: false } }));
    setAgentNpxChoice.mockRejectedValue(new Error("The machine is offline."));
    render();
    await flush();
    await act(async () => button("Use npx and resend")!.click());
    await flush();
    expect(container.textContent).toContain("The machine is offline.");
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("lists missing commands in words", () => {
    expect(listMissing(["curl"])).toBe("curl");
    expect(listMissing(["curl", "bash"])).toBe("curl and bash");
    expect(listMissing(["a", "b", "c"])).toBe("a, b and c");
  });

  describe("Install from the card", () => {
    const runnable = (over: Partial<AgentInstallStatus> = {}) => missing({ canRun: true, ...over });
    const installWith = async (done: object) => {
      vi.stubGlobal("WebSocket", FakeWebSocket);
      getAgentInstallStatus.mockResolvedValue(runnable());
      startAgentInstallFlow.mockResolvedValue({ flowId: "f-1" });
      render();
      await flush();
      expect(container.textContent).toContain('Install it on "box" from here');
      await act(async () => button("Install")!.click());
      await flush();
      expect(startAgentInstallFlow).toHaveBeenCalledWith(SERVER, "codex", "codex.standalone-sh");
      const ws = FakeWebSocket.instances[0];
      expect(ws.url).toBe("ws://hub/api/agent-install/flows/f-1/stream");
      await act(async () => ws.emit({ type: "output", data: "Downloading…\r\n" }));
      expect(container.textContent).toContain('Installing Codex on "box"');
      expect(container.querySelector('[data-testid="terminal"]')).toBeTruthy();
      expect(button("Cancel")).toBeTruthy();
      await act(async () => ws.emit({ type: "done", ...done }));
      await flush();
    };

    it("installed and not signed in: the sign-in card follows inline, no Resend of its own", async () => {
      await installWith({ result: "succeeded", binary: { path: "/root/.local/bin/codex", version: "0.177.3" }, auth: { state: "missing" }, exitCode: 0 });
      expect(container.textContent).toContain('Installed Codex 0.177.3 on "box"');
      expect(container.textContent).toContain("Sign in to Codex");
      expect(container.querySelector('[data-testid="login-card"]')!.textContent).toBe("sign in codex");
      expect(button("Resend")).toBeUndefined();
      expect(container.querySelector('[data-testid="agent-install-command"]')).toBeNull();
    });

    it("installed and signed in: Resend", async () => {
      await installWith({ result: "succeeded", binary: { path: "/root/.local/bin/codex", version: "0.177.3" }, auth: { state: "ok" }, exitCode: 0 });
      expect(container.querySelector('[data-testid="login-card"]')).toBeNull();
      expect(button("Resend")).toBeTruthy();
      expect(container.textContent).not.toContain("a sign-in card follows");
    });

    it("failed: the message, the installer's output and Try again", async () => {
      await installWith({ result: "failed", exitCode: 0, message: "The installer finished, but codex wasn't found afterwards." });
      // Confirmed with the machine, not taken from the result alone.
      expect(getAgentInstallStatus).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain("Install didn't complete");
      expect(container.textContent).toContain("but codex wasn't found afterwards");
      expect(container.querySelector('[data-testid="terminal"]')).toBeTruthy();
      expect(button("Try again")).toBeTruthy();
      expect(container.querySelector('[data-testid="agent-install-command"]')!.textContent).toBe(COMMAND);
    });

    it("out of date: offers Update (same installer), then re-checks with the machine", async () => {
      vi.stubGlobal("WebSocket", FakeWebSocket);
      const old = { ...present, canRun: true, binary: { path: "/root/.local/bin/codex", version: "0.1.0" }, outdated: { minVersion: "0.2.0" } };
      getAgentInstallStatus.mockResolvedValue(old);
      startAgentInstallFlow.mockResolvedValue({ flowId: "f-up" });
      render();
      await flush();
      expect(container.textContent).toContain('Codex 0.1.0 on "box" is out of date');
      expect(container.textContent).toContain("needs 0.2.0 or newer");
      expect(container.querySelector('[data-testid="agent-install-command"]')!.textContent).toBe(COMMAND);
      expect(button("Resend")).toBeTruthy();
      await act(async () => button("Update")!.click());
      await flush();
      expect(startAgentInstallFlow).toHaveBeenCalledWith(SERVER, "codex", "codex.standalone-sh");
      const ws = FakeWebSocket.instances[0];
      await act(async () => ws.emit({ type: "output", data: "x" }));
      expect(container.textContent).toContain('Updating Codex on "box"');
      getAgentInstallStatus.mockResolvedValue({ ...present, auth: { state: "ok" } });
      await act(async () => ws.emit({ type: "done", result: "succeeded", binary: { path: "/root/.local/bin/codex", version: "0.3.0" }, auth: { state: "ok" }, exitCode: 0 }));
      await flush();
      expect(getAgentInstallStatus).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('Updated Codex 0.177.3 on "box"');
      expect(container.querySelector('[data-testid="agent-install-command"]')).toBeNull();
      expect(button("Resend")).toBeTruthy();
    });

    it("out of date on a worker that can't run installs: the command to run there", async () => {
      getAgentInstallStatus.mockResolvedValue({ ...present, outdated: { minVersion: "999.0.0" } });
      render();
      await flush();
      expect(container.textContent).toContain("Run this in a terminal on");
      expect(button("Update")).toBeUndefined();
      expect(button("Check again")).toBeTruthy();
    });

    it("a result that expired while disconnected: the machine is asked, and an install that finished shows as installed", async () => {
      vi.stubGlobal("WebSocket", FakeWebSocket);
      getAgentInstallStatus.mockResolvedValue(runnable());
      startAgentInstallFlow.mockResolvedValue({ flowId: "f-1" });
      render();
      await flush();
      await act(async () => button("Install")!.click());
      await flush();
      await act(async () => FakeWebSocket.instances[0].emit({ type: "output", data: "Downloading…" }));
      await act(async () => FakeWebSocket.instances[0].close());
      expect(container.textContent).toContain("Connection to the machine was lost.");
      // Installed meanwhile; the flow's result is gone by the time the card reconnects.
      getAgentInstallStatus.mockResolvedValue({ ...present, canRun: true, auth: { state: "ok" } });
      await act(async () => button("Reconnect")!.click());
      await flush();
      await act(async () => FakeWebSocket.instances[1].emit({ type: "done", result: "failed", message: "This install has ended or expired." }));
      await flush();
      expect(getAgentInstallStatus).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('Codex 0.177.3 is installed on "box"');
      expect(button("Try again")).toBeUndefined();
      expect(button("Resend")).toBeTruthy();
      expect(startAgentInstallFlow).toHaveBeenCalledTimes(1);
    });

    it("cancel asks the machine; an install already running is re-attached", async () => {
      vi.stubGlobal("WebSocket", FakeWebSocket);
      getAgentInstallStatus.mockResolvedValue(runnable());
      const { AgentInstallStartError } = await import("@/lib/api");
      startAgentInstallFlow.mockRejectedValue(new AgentInstallStartError("busy", "install_in_progress", "f-9"));
      cancelAgentInstallFlow.mockResolvedValue(undefined);
      render();
      await flush();
      await act(async () => button("Install")!.click());
      await flush();
      expect(FakeWebSocket.instances[0].url).toBe("ws://hub/api/agent-install/flows/f-9/stream");
      await act(async () => FakeWebSocket.instances[0].emit({ type: "output", data: "x" }));
      await act(async () => button("Cancel")!.click());
      expect(cancelAgentInstallFlow).toHaveBeenCalledWith("f-9");
    });

    it("a refused start says why and keeps the card usable", async () => {
      getAgentInstallStatus.mockResolvedValue(runnable());
      const { AgentInstallStartError } = await import("@/lib/api");
      startAgentInstallFlow.mockRejectedValue(new AgentInstallStartError("A sign-in for this agent is in progress on this machine.", "login_in_progress"));
      render();
      await flush();
      await act(async () => button("Install")!.click());
      await flush();
      expect(container.textContent).toContain("A sign-in for this agent is in progress");
      expect(button("Install")).toBeTruthy();
    });

    it("no Install when the worker can't run it or the machine lacks a tool", async () => {
      getAgentInstallStatus.mockResolvedValue(missing({ canRun: false }));
      render();
      await flush();
      expect(button("Install")).toBeUndefined();
      expect(button("Check again")).toBeTruthy();
      getAgentInstallStatus.mockResolvedValue(runnable({
        methods: [{ id: "codex.standalone-sh", label: "Standalone installer", display: COMMAND, available: false, missing: ["curl"] }],
      }));
      await act(async () => button("Check again")!.click());
      await flush();
      expect(button("Install")).toBeUndefined();
      expect(container.textContent).toContain("This needs curl");
    });
  });
});
