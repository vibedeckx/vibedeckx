// @vitest-environment jsdom
//
// Regression cover for the local `permissionMode` state.
//
// AgentConversation is rendered WITHOUT a `key` in app/page.tsx, so it never
// remounts on a workspace switch or New Conversation. `permissionMode` used to
// be synced FROM a session but never reset when the session went away, so the
// mode of whatever was on screen last (typically a reviewer session, which is
// always plan) leaked into the next session created via
// startConversation(content, permissionMode) — chains of plan-mode sessions
// the user never asked for.
//
// Mock scaffolding mirrors agent-conversation.pending-model.test.tsx; see the
// notes there. Exercise the real toggle, including its interaction metadata.

import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentConversationHandle } from "./agent-conversation";
import type { EnsuredAgentSession } from "@/hooks/use-agent-session";

const startConversation = vi.fn(async (): Promise<EnsuredAgentSession | null> => null);
const switchMode = vi.fn(async () => {});

const hookState: {
  session: { id: string; permissionMode?: "plan" | "edit"; agentType?: string } | null;
  pendingPermissionMode?: "plan" | "edit";
  status: string;
  messages: unknown[];
} = { session: null, status: "idle", messages: [] };

vi.mock("./model-picker", () => ({ ModelPicker: () => null }));
// Select task is a Radix submenu that needs the real menu around it; it plays
// no part in the permission mode (pending-model.test.tsx covers it).
vi.mock("./select-task-menu", () => ({ SelectTaskMenuItem: () => null, SelectedTaskChips: () => null }));
vi.mock("./reference-project-menu", () => ({ ReferenceProjectMenuItem: () => null, ReferencedProjectChips: () => null }));

vi.mock("@/hooks/use-agent-session", () => ({
  createAgentWorkspaceIdentity: (
    projectId: string | null,
    branch: string | null,
    agentMode?: string | null,
    explicitSessionId?: string | null,
  ) => projectId ? {
    projectId,
    branch,
    agentMode: agentMode || "local",
    explicitSessionId: explicitSessionId ?? null,
  } : null,
  sameAgentWorkspace: (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b),
  useAgentSession: () => ({
    session: hookState.session,
    pendingPermissionMode: hookState.pendingPermissionMode,
    messages: hookState.messages,
    status: hookState.status,
    isConnected: true,
    isInitialized: true,
    isLoading: false,
    error: null,
    remoteStatus: null,
    backgroundTasks: { tasks: [], turnParked: false, parkDeadlineAt: null, canStopTasks: false },
    sendMessage: vi.fn(),
    startConversation,
    prepareConversation: vi.fn(),
    activateConversation: vi.fn(),
    cancelPreparedConversation: vi.fn(),
    uploadPaste: vi.fn(),
    stopSession: vi.fn(),
    switchAgentType: vi.fn(),
    setModel: vi.fn(),
    startNewConversation: vi.fn(),
    switchMode,
    acceptPlan: vi.fn(),
    residentLimitPrompt: null,
  }),
}));

vi.mock("@/hooks/use-surface-commander-session", () => ({
  useSurfaceCommanderSession: vi.fn(),
}));
vi.mock("@/hooks/project-remotes-context", () => ({
  useProjectRemotesContext: () => ({ remotes: [] }),
}));
vi.mock("@/hooks/use-conversation-settings", () => ({
  useConversationSettings: () => ({ settings: { agentFontSize: 13 } }),
}));
vi.mock("@/hooks/use-agent-defaults", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-agent-defaults")>()),
  useAgentDefaults: () => ({ settings: null, status: "ready" }),
  settleDefaultAgentType: async () => "claude-code",
  noteAgentManuallyUsed: vi.fn(),
  refreshAgentDefaults: vi.fn(async () => {}),
}));
vi.mock("@/hooks/use-workspace-draft", () => ({
  useWorkspaceDraft: () => ["", vi.fn()],
}));
vi.mock("@/hooks/use-input-history", () => ({
  useInputHistory: () => ({ onKeyDown: vi.fn(), reset: vi.fn(), push: vi.fn() }),
}));
vi.mock("@/hooks/use-marker-keyboard-nav", () => ({
  useMarkerKeyboardNav: () => vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  // Rejected → the picker keeps the static suggestions these tests assert on.
  getAgentModels: vi.fn().mockRejectedValue(new Error("not under test")),
  getAgentProviders: vi.fn().mockResolvedValue([
    { type: "claude-code", displayName: "Claude Code", models: ["opus"] },
  ]),
  translateText: vi.fn(),
  branchAgentSession: vi.fn(),
  sendAgentSessionMessage: vi.fn(),
  setSessionRemoteGrants: vi.fn(),
  // The composer asks whether the server offers per-session cross-remote
  // grants; with no config it stays off, so no grant request is ever made.
  getPersistedConfig: () => null,
  api: {
    getActiveWorkflowRuns: vi.fn().mockResolvedValue({ runs: [] }),
    getConfig: vi.fn().mockResolvedValue({ authEnabled: false }),
    getRemoteServers: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock("@/components/ui/dropdown-menu", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  type Kids = { children?: React.ReactNode };
  return {
    ...actual,
    DropdownMenu: ({ children }: Kids) => <>{children}</>,
    DropdownMenuTrigger: ({ children }: Kids) => <>{children}</>,
    DropdownMenuContent: ({ children }: Kids) => <>{children}</>,
    DropdownMenuRadioGroup: ({ children }: Kids) => <>{children}</>,
    DropdownMenuRadioItem: ({ children }: Kids) => <>{children}</>,
  };
});

vi.mock("@/components/ai-elements/prompt-input", async () => {
  type Kids = { children?: React.ReactNode };
  const Pass = ({ children }: Kids) => <>{children}</>;
  return {
    PromptInput: ({ children }: Kids) => <form>{children}</form>,
    PromptInputTextarea: () => <textarea />,
    PromptInputSubmit: () => <button type="submit">send</button>,
    PromptInputAttachments: () => null,
    PromptInputAttachment: () => null,
    PromptInputActionMenu: Pass,
    PromptInputActionMenuTrigger: () => null,
    PromptInputActionMenuContent: Pass,
    PromptInputActionAddAttachments: () => null,
    PromptInputActionMenuItem: Pass,
    PromptInputHeader: Pass,
    usePromptInputAttachments: () => ({ files: [], clear: () => {}, detach: () => [], restore: () => {} }),
  };
});

vi.mock("./session-history-dropdown", () => ({ SessionHistoryDropdown: () => null }));
vi.mock("./review-dialog", () => ({ ReviewDialog: () => null }));
vi.mock("./agent-message", () => ({ AgentMessageItem: () => null }));
vi.mock("./user-input-markers", () => ({ UserInputMarkers: () => null }));
vi.mock("./quote-popover", () => ({ QuotePopover: () => null, appendQuote: vi.fn() }));
vi.mock("./turn-end-divider", () => ({ TurnEndDivider: () => null }));

import { AgentConversation } from "./agent-conversation";

describe("AgentConversation permissionMode", () => {
  let container: HTMLDivElement;
  let root: Root;
  const ref = createRef<AgentConversationHandle>();

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    startConversation.mockClear();
    startConversation.mockResolvedValue(null);
    switchMode.mockClear();
    hookState.session = null;
    hookState.pendingPermissionMode = undefined;
    hookState.status = "idle";
    hookState.messages = [];
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = "";
    vi.clearAllMocks();
  });

  const render = async (projectId = "pA", branch: string | null = "featA") => {
    await act(async () => {
      root.render(
        <AgentConversation
          ref={ref}
          projectId={projectId}
          branch={branch}
          project={{ id: projectId, name: projectId, path: `/tmp/${projectId}` } as never}
        />,
      );
    });
  };

  const button = (label: string) => Array.from(container.querySelectorAll("button"))
    .find((b) => b.textContent === label)!;
  const mode = () => ["Plan", "Edit"].find((name) => button(name).ariaPressed === "true")?.toLowerCase();

  it("ignores the selected button and reports the origin and timing of a different choice", async () => {
    hookState.session = { id: "existing", permissionMode: "edit" };
    await render();
    await act(async () => { button("Edit").click(); });
    expect(switchMode).not.toHaveBeenCalled();
    await act(async () => { button("Plan").click(); });
    expect(switchMode).toHaveBeenCalledWith("plan", expect.objectContaining({
      source: "script", isTrusted: false, sequence: expect.any(Number),
      eventTimeMs: expect.any(Number), pageStartedAtMs: expect.any(Number),
    }));
  });

  it("follows the displayed session's mode", async () => {
    hookState.session = { id: "reviewer", permissionMode: "plan" };
    await render();
    expect(mode()).toBe("plan");
  });

  it("returns to edit when the session goes away (New Conversation / empty workspace)", async () => {
    // The leak: a plan-mode reviewer session was on screen, the user hit New
    // Conversation, and the first message created the new session in plan.
    hookState.session = { id: "reviewer", permissionMode: "plan" };
    await render();
    expect(mode()).toBe("plan");

    hookState.session = null;
    await render("pB", "featA");
    expect(mode()).toBe("edit");

    await act(async () => {
      await ref.current!.submitMessage("hi");
    });
    expect(startConversation).toHaveBeenCalledWith("hi", "edit", null, undefined, expect.any(Function), "claude-code");
  });

  it("re-syncs when a plan session is swapped for another plan session without a null in between", async () => {
    // Warm preview replaces the session object directly. Both sessions are
    // plan, so a sync keyed only on session.permissionMode would not re-run —
    // and if anything had reset the local state to edit in the meantime the
    // toggle would lie. Keying on session.id closes that gap.
    hookState.session = { id: "a", permissionMode: "plan" };
    await render();
    await act(async () => {
      button("Edit").click();
    });
    expect(switchMode).toHaveBeenCalledWith("edit", expect.any(Object));
    hookState.pendingPermissionMode = "edit";
    await render();
    expect(mode()).toBe("edit");

    hookState.session = { id: "b", permissionMode: "plan" };
    hookState.pendingPermissionMode = undefined;
    await render();
    expect(mode()).toBe("plan");
  });

  it("keeps a mode picked on the placeholder and passes it to startConversation", async () => {
    await render();
    expect(mode()).toBe("edit");
    await act(async () => {
      button("Plan").click();
    });
    expect(mode()).toBe("plan");
    expect(switchMode).not.toHaveBeenCalled();

    await act(async () => {
      await ref.current!.submitMessage("plan this");
    });
    expect(startConversation).toHaveBeenCalledWith("plan this", "plan", null, undefined, expect.any(Function), "claude-code");
  });

  it("delivers imperative first-sends as one start under the current mode", async () => {
    const started: EnsuredAgentSession = {
      session: { id: "s-new", projectId: "pA", branch: "featA", status: "running" },
      origin: {
        projectId: "pA",
        branch: "featA",
        agentMode: "local",
        explicitSessionId: null,
      },
      adopted: true,
    };
    startConversation.mockResolvedValueOnce(started);
    await render();

    await act(async () => {
      await ref.current!.submitMessage("start task");
    });

    expect(startConversation).toHaveBeenCalledTimes(1);
    expect(startConversation).toHaveBeenCalledWith("start task", "edit", null, undefined, expect.any(Function), "claude-code");
  });
});
