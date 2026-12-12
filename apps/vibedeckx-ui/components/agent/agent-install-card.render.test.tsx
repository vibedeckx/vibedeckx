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
vi.mock("@/lib/api", async (orig) => {
  const actual = await orig<typeof import("@/lib/api")>();
  return { ...actual, getAgentInstallStatus: (...a: unknown[]) => getAgentInstallStatus(...a) };
});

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

  it("lists missing commands in words", () => {
    expect(listMissing(["curl"])).toBe("curl");
    expect(listMissing(["curl", "bash"])).toBe("curl and bash");
    expect(listMissing(["a", "b", "c"])).toBe("a, b and c");
  });
});
