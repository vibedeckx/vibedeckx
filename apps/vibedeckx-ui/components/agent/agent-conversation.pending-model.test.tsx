// @vitest-environment jsdom
//
// Regression cover for the pre-session model choice (`pendingModel`).
//
// AgentConversation is rendered WITHOUT a `key` in app/page.tsx, so it does not
// remount when the user switches project/branch — every piece of
// workspace-scoped state has to be reset by hand. `pendingModel` was missed,
// so a model picked in workspace A and never sent leaked into the session
// spawned in workspace B.
//
// This repo has no @testing-library/react; component tests drive
// react-dom/client + act and query with document.querySelector (see
// model-picker.test.tsx and search/quick-switcher.test.tsx).
//
// The component pulls in the whole conversation surface (WebSocket hook,
// prompt input, message renderer, dialogs), none of which this behaviour
// touches, so those modules are mocked out. ModelPicker itself is replaced by a
// two-element stub — a button that reports a pick and a node that echoes the
// value back — because the real picker's Radix popover + cmdk combobox is
// tested in model-picker.test.tsx and is not what's under test here. What IS
// real is AgentConversation's own state and its reset effect.

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translateText, type WorkflowRun } from "@/lib/api";
import { SCHEDULE_INTENT_BLOCK } from "@/lib/schedule-intent";
import { TASK_INTENT_BLOCK } from "@/lib/task-intent";
import { buildProjectReferencesBlock } from "@/lib/project-references";
import { buildSelectedTasksBlock } from "@/lib/selected-tasks";
import { toast } from "sonner";
import type { EnsuredAgentSession, PreparedConversation } from "@/hooks/use-agent-session";

const startConversation = vi.fn(async (): Promise<EnsuredAgentSession | null> => null);
const prepareConversation = vi.fn(async (): Promise<PreparedConversation | null> => null);
const activateConversation = vi.fn(async (): Promise<EnsuredAgentSession | null> => null);
const cancelPreparedConversation = vi.fn(async () => {});
const uploadPaste = vi.fn();
const uploadAttachment = vi.fn();
const setModel = vi.fn(async (): Promise<string | null> => null);
const sendMessage = vi.fn(async (..._args: unknown[]): Promise<boolean> => true);
const reviewerRunState = vi.hoisted(() => ({ value: null as WorkflowRun | null }));
type PickedFile = { id?: string; type: "file"; filename: string; mediaType: string; url: string };
const promptState = vi.hoisted(() => ({
  submit: null as null | ((message: { text: string; files: PickedFile[] }) => Promise<void>),
  /** What the composer sees inside `PromptInput` — drives the pick-time upload. */
  files: [] as PickedFile[],
  clearAttachments: vi.fn(),
  detached: [] as PickedFile[][],
  restored: [] as PickedFile[][],
  onPasteText: null as null | ((event: unknown, text: string) => void),
  maxFileSize: null as number | null,
  onError: null as null | ((err: { code: string; message: string; files?: File[] }) => void),
}));
const draftState = vi.hoisted(() => ({ value: "", set: vi.fn() }));

/**
 * What the hook reports, so a test can put the component in front of a session
 * that already exists (a branch, a running turn) instead of the empty
 * pre-session state the pendingModel cases need.
 */
const hookState: {
  session: { id: string; model?: string | null; agentType?: string } | null;
  status: string;
  messages: unknown[];
  workflowRunUpdate: WorkflowRun | null;
  /** The agent type the component last handed the hook — i.e. what it would start. */
  agentType?: string;
  switchAgentType: ReturnType<typeof vi.fn>;
} = { session: null, status: "idle", messages: [], workflowRunUpdate: null, switchAgentType: vi.fn() };

/** Settings → Agents → "New sessions start with"; null = not loaded yet. */
const defaultsState = vi.hoisted(() => ({
  settings: null as null | { mode: "last" | "fixed"; fixedAgentType: string; lastUsedAgentType: string | null },
  status: "ready" as "loading" | "ready" | "error",
  /** A revalidation is out (New Conversation). */
  refreshing: false,
  noteUsed: vi.fn(),
  scope: 0,
  /** What a first send waits on; defaults to the current settings. */
  settle: null as null | (() => Promise<string>),
}));
vi.mock("@/hooks/use-agent-defaults", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/use-agent-defaults")>();
  return {
    ...actual,
    useAgentDefaults: () => ({
      settings: defaultsState.settings,
      status: defaultsState.status,
      refreshing: defaultsState.refreshing,
      pending: defaultsState.status === "loading" || defaultsState.refreshing,
    }),
    noteAgentManuallyUsed: defaultsState.noteUsed,
    agentDefaultsScope: () => defaultsState.scope,
    refreshAgentDefaults: vi.fn(async () => {}),
    settleDefaultAgentType: () =>
      defaultsState.settle ? defaultsState.settle() : Promise.resolve(actual.resolveDefaultAgentType(defaultsState.settings as never)),
  };
});

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

vi.mock("./model-picker", () => ({
  ModelPicker: ({
    value,
    onChange,
    locked,
  }: {
    value: string | null;
    onChange: (m: string | null) => void;
    locked: boolean;
  }) => (
    <div>
      <span data-testid="model-value">{value ?? "Default"}</span>
      <span data-testid="model-locked">{String(locked)}</span>
      <button data-testid="pick-opus" onClick={() => onChange("opus")}>
        pick
      </button>
      <button data-testid="pick-sonnet" onClick={() => onChange("sonnet")}>
        pick other
      </button>
    </div>
  ),
}));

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
  useAgentSession: (_p: unknown, _b: unknown, _m: unknown, agentType?: string) => (hookState.agentType = agentType, {
    session: hookState.session,
    messages: hookState.messages,
    status: hookState.status,
    isConnected: true,
    isInitialized: true,
    isLoading: false,
    error: null,
    remoteStatus: null,
    workflowRunUpdate: hookState.workflowRunUpdate,
    backgroundTasks: { tasks: [], turnParked: false, parkDeadlineAt: null, canStopTasks: false },
    streamEpoch: 0,
    sendMessage,
    startConversation,
    prepareConversation,
    activateConversation,
    cancelPreparedConversation,
    uploadPaste,
    uploadAttachment,
    stopSession: vi.fn(),
    switchAgentType: hookState.switchAgentType,
    setModel,
    startNewConversation: vi.fn(),
    switchMode: vi.fn(),
    acceptPlan: vi.fn(),
    residentLimitPrompt: null,
  }),
}));

// The composer's grant controls: inert here — the selection rides with the
// message, so there is no separate save for a send to wait on.
// `selectedIds` and `toggle` are reachable so Reference project's grant
// handling can be checked.
const grantsState = vi.hoisted(() => ({
  selectedIds: undefined as string[] | undefined,
  toggle: vi.fn(),
}));
vi.mock("@/hooks/use-session-remote-grants", () => ({
  useSessionRemoteGrants: () => ({
    granted: [], selectedIds: grantsState.selectedIds, toggle: grantsState.toggle, adoptInto: vi.fn(),
  }),
}));

vi.mock("@/hooks/use-surface-commander-session", () => ({
  useSurfaceCommanderSession: vi.fn(),
}));

vi.mock("@/hooks/use-reviewer-run", () => ({
  useReviewerRun: () => reviewerRunState.value,
}));

vi.mock("@/hooks/project-remotes-context", () => ({
  useProjectRemotesContext: () => ({ remotes: [] }),
}));

vi.mock("@/hooks/use-conversation-settings", () => ({
  useConversationSettings: () => ({ settings: { agentFontSize: 13 } }),
}));

vi.mock("@/hooks/use-workspace-draft", () => ({
  useWorkspaceDraft: () => [draftState.value, draftState.set],
}));

vi.mock("@/hooks/use-input-history", () => ({
  useInputHistory: () => ({ onKeyDown: vi.fn(), reset: vi.fn(), push: vi.fn() }),
}));

vi.mock("@/hooks/use-marker-keyboard-nav", () => ({
  useMarkerKeyboardNav: () => vi.fn(),
}));

// Two agents so the header renders the agent DROPDOWN rather than a static
// label — the pre-session branch of that dropdown is the second reset site.
vi.mock("@/lib/api", () => ({
  // Rejected → the picker keeps the static suggestions these tests assert on.
  getAgentModels: vi.fn().mockRejectedValue(new Error("not under test")),
  getAgentProviders: vi.fn().mockResolvedValue([
    { type: "claude-code", displayName: "Claude Code", models: ["opus", "sonnet"] },
    { type: "codex", displayName: "Codex", models: ["gpt-5.6-sol"] },
  ]),
  translateText: vi.fn(),
  branchAgentSession: vi.fn(),
  // Only reached once a session exists: the reviewer-run hook polls for the
  // session's workflow runs on mount. Nothing here reads the result.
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

// Radix's DropdownMenu opens on pointerdown and portals its content; jsdom has
// no PointerEvent, so the menu can never be opened here. Swapped for plain
// buttons that invoke the same onValueChange the real radio items do — the
// handler is what's under test, not shadcn's menu.
vi.mock("@/components/ui/dropdown-menu", async (importOriginal) => {
  const React = await import("react");
  const actual = await importOriginal<Record<string, unknown>>();
  const Ctx = React.createContext<(v: string) => void>(() => {});
  type Kids = { children?: React.ReactNode };
  return {
    // The prompt-input attachment menu uses other exports from this module.
    ...actual,
    DropdownMenu: ({ children }: Kids) => <>{children}</>,
    DropdownMenuTrigger: ({ children }: Kids) => <>{children}</>,
    DropdownMenuContent: ({ children }: Kids) => <>{children}</>,
    DropdownMenuRadioGroup: ({
      children,
      onValueChange,
    }: Kids & { onValueChange: (v: string) => void }) => (
      <Ctx.Provider value={onValueChange}>{children}</Ctx.Provider>
    ),
    DropdownMenuRadioItem: ({ children, value }: Kids & { value: string }) => {
      const onValueChange = React.useContext(Ctx);
      return (
        <button data-testid={`agent-${value}`} onClick={() => onValueChange(value)}>
          {children}
        </button>
      );
    },
  };
});

// Select task is a Radix submenu, which needs the real menu around it. Stubbed
// to one toggle button per fixture task — the composer's handling is what's
// under test here, not the submenu.
const selectTaskFixture = vi.hoisted(() => ({
  tasks: [
    { id: "t1", title: "Retention test", status: "todo", priority: "high", description: "Cover the remote path" },
    { id: "t2", title: "Drop flag", status: "in_progress", priority: "low", description: null },
  ],
}));
vi.mock("./select-task-menu", () => ({
  SelectTaskMenuItem: ({ selected, onToggle }: {
    selected: Array<{ id: string }>;
    onToggle: (task: unknown, select: boolean) => void;
  }) => (
    <>
      {selectTaskFixture.tasks.map((task) => {
        const on = selected.some((s) => s.id === task.id);
        return (
          <button key={task.id} type="button" data-testid={`select-task-${task.id}`} onClick={() => onToggle(task, !on)}>
            {on ? "selected" : "select"}
          </button>
        );
      })}
    </>
  ),
  SelectedTaskChips: ({ tasks }: { tasks: Array<{ id: string; title: string }> }) => (
    <div data-testid="selected-task-chips">{tasks.map((t) => t.title).join(",")}</div>
  ),
}));

// Reference project: the same kind of submenu, stubbed the same way.
const referenceProjectFixture = vi.hoisted(() => ({
  refs: [
    {
      id: "p-near", name: "near", path: "/src/near", machine: "here", machine_id: "m-here", same_machine: true,
      access: "local", machine_access: "off", machine_online: true,
    },
    {
      id: "p-far", name: "far", path: "/srv/far", machine: "mac-mini", machine_id: "m-mac", same_machine: false,
      access: "needs_grant", machine_access: "read", machine_online: true,
    },
  ],
}));
vi.mock("./reference-project-menu", () => ({
  ReferenceProjectMenuItem: ({ selected, onToggle }: {
    selected: Array<{ id: string }>;
    onToggle: (ref: unknown, select: boolean) => void;
  }) => (
    <>
      {referenceProjectFixture.refs.map((ref) => {
        const on = selected.some((s) => s.id === ref.id);
        return (
          <button key={ref.id} type="button" data-testid={`reference-project-${ref.id}`} onClick={() => onToggle(ref, !on)}>
            {on ? "selected" : "select"}
          </button>
        );
      })}
    </>
  ),
  ReferencedProjectChips: ({ projects, onRemove }: {
    projects: Array<{ id: string; name: string }>;
    onRemove: (project: unknown) => void;
  }) => (
    <div data-testid="referenced-project-chips">
      {projects.map((p) => (
        <button key={p.id} type="button" data-testid={`remove-project-${p.id}`} onClick={() => onRemove(p)}>{p.name}</button>
      ))}
    </div>
  ),
}));

// The composer builds its attachment menu out of the REAL DropdownMenu, which
// the stub above cannot host. It plays no part in the model choice, so it is
// stubbed down to the bare shape AgentConversation composes with.
vi.mock("@/components/ai-elements/prompt-input", async () => {
  const React = await import("react");
  type Kids = { children?: React.ReactNode };
  const Pass = ({ children }: Kids) => <>{children}</>;
  return {
    PromptInput: ({ children, onSubmit, maxFileSize, onError }: Kids & {
      onSubmit: typeof promptState.submit;
      maxFileSize?: number;
      onError?: typeof promptState.onError;
    }) => {
      promptState.submit = onSubmit;
      promptState.maxFileSize = maxFileSize ?? null;
      promptState.onError = onError ?? null;
      return <form>{children}</form>;
    },
    PromptInputTextarea: ({ onPasteText }: { onPasteText: typeof promptState.onPasteText }) => {
      promptState.onPasteText = onPasteText;
      return <textarea />;
    },
    PromptInputSubmit: ({ status, disabled }: { status: string; disabled?: boolean }) => (
      <button type="submit" data-testid="prompt-submit" data-status={status} disabled={disabled}>send</button>
    ),
    PromptInputAttachments: () => null,
    PromptInputAttachment: () => null,
    PromptInputActionMenu: Pass,
    PromptInputActionMenuTrigger: () => null,
    PromptInputActionMenuContent: Pass,
    PromptInputActionAddAttachments: () => null,
    PromptInputActionMenuItem: ({ children, onSelect, role, "aria-checked": checked }: Kids & {
      onSelect?: () => void; role?: string; "aria-checked"?: boolean;
    }) => (
      <button type="button" data-testid="prompt-action" role={role} aria-checked={checked} onClick={() => onSelect?.()}>
        {children}
      </button>
    ),
    PromptInputHeader: Pass,
    usePromptInputAttachments: () => ({
      files: promptState.files,
      clear: promptState.clearAttachments,
      // Real behaviour: submit takes the files out and a failure puts them back.
      detach: () => { const taken = promptState.files; promptState.files = []; promptState.detached.push(taken); return taken; },
      restore: (items: PickedFile[]) => { promptState.files = items; promptState.restored.push(items); },
    }),
  };
});

vi.mock("./session-history-dropdown", () => ({
  SessionHistoryDropdown: ({
    onSwitch,
    onDelete,
  }: {
    onSwitch: (id: string) => void;
    onDelete?: (id: string, remaining: Array<{ id: string }>) => void;
  }) => (
    <div>
      <button data-testid="session-history-switch" onClick={() => onSwitch("selected-session")}>
        switch session
      </button>
      <button
        data-testid="session-history-delete"
        onClick={() => onDelete?.("current-session", [{ id: "fallback-session" }])}
      >
        delete session
      </button>
    </div>
  ),
}));
vi.mock("./review-dialog", () => ({ ReviewDialog: () => null }));
vi.mock("./agent-message", () => ({
  AgentMessageItem: ({
    message,
    messageIndex,
  }: {
    message: { type: string; content?: string; message?: string };
    messageIndex: number;
  }) => (
    <div data-testid={`message-${messageIndex}`}>
      {message.content ?? message.message ?? message.type}
    </div>
  ),
}));
vi.mock("./user-input-markers", () => ({ UserInputMarkers: () => null }));
vi.mock("./quote-popover", () => ({ QuotePopover: () => null, appendQuote: vi.fn() }));
vi.mock("./turn-end-divider", () => ({ TurnEndDivider: () => null }));

import { AgentConversation, type TaskSessionRequest } from "./agent-conversation";

function makeRun(status: WorkflowRun["status"]): WorkflowRun {
  return {
    id: "run-1",
    project_id: "pA",
    branch: "featA",
    source_session_id: "source",
    source_turn_end_index: 1,
    reviewer_session_id: "reviewer",
    review_focus: null,
    review_target: null,
    feedback_snapshot: null,
    status,
    error: status === "failed" ? "distillation failed" : null,
    created_at: "2026-08-30T00:00:00.000Z",
    updated_at: "2026-08-30T00:00:00.000Z",
  };
}

/** The + menu's Translate item (the menu also holds Schedule). */
function translateAction(container: HTMLElement): HTMLElement {
  const item = Array.from(container.querySelectorAll<HTMLElement>('[data-testid="prompt-action"]'))
    .find((el) => el.textContent === "Translate");
  if (!item) throw new Error("Translate action not rendered");
  return item;
}

function q(container: HTMLElement, testid: string): HTMLElement | null {
  return container.querySelector(`[data-testid="${testid}"]`);
}

describe("AgentConversation pendingModel", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    startConversation.mockReset();
    startConversation.mockResolvedValue(null);
    prepareConversation.mockReset();
    prepareConversation.mockResolvedValue(null);
    activateConversation.mockReset();
    activateConversation.mockResolvedValue(null);
    cancelPreparedConversation.mockReset();
    cancelPreparedConversation.mockResolvedValue(undefined);
    uploadPaste.mockReset();
    uploadAttachment.mockReset();
    vi.mocked(translateText).mockReset();
    setModel.mockClear();
    promptState.submit = null;
    promptState.files = [];
    promptState.detached = [];
    promptState.restored = [];
    promptState.clearAttachments.mockReset();
    promptState.clearAttachments.mockImplementation(() => { promptState.files = []; });
    promptState.onPasteText = null;
    draftState.value = "";
    draftState.set.mockReset();
    hookState.session = null;
    hookState.status = "idle";
    hookState.messages = [];
    hookState.workflowRunUpdate = null;
    hookState.agentType = undefined;
    hookState.switchAgentType.mockReset();
    hookState.switchAgentType.mockResolvedValue(null);
    defaultsState.settings = null;
    defaultsState.status = "ready";
    defaultsState.refreshing = false;
    defaultsState.settle = null;
    defaultsState.scope = 0;
    defaultsState.noteUsed.mockReset();
    reviewerRunState.value = null;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = "";
    vi.clearAllMocks();
  });

  const render = async (projectId: string, branch: string | null, sessionId?: string | null) => {
    await act(async () => {
      root.render(
        <AgentConversation
          projectId={projectId}
          branch={branch}
          sessionId={sessionId}
          project={{ id: projectId, name: projectId, path: `/tmp/${projectId}` } as never}
        />,
      );
    });
  };

  it("gives every agent option the same accent icon the collapsed chip uses", async () => {
    await render("pA", "featA");

    // The accent colour is the fastest cue for which agent is active. Showing it
    // only after the menu closes makes the user pick by name and confirm by
    // colour; the two have to agree at the point of choice.
    const icon = (testid: string) => q(container, testid)!.querySelector("svg")?.getAttribute("class");
    expect(icon("agent-claude-code")).toContain("text-violet-500");
    expect(icon("agent-codex")).toContain("text-green-500");
  });

  it("records explicit Session History switches but not deletion fallback navigation", async () => {
    hookState.session = { id: "current-session" };
    const setSessionUrlParam = vi.fn();
    const onSessionSelected = vi.fn();

    await act(async () => {
      root.render(
        <AgentConversation
          projectId="pA"
          branch="featA"
          project={{ id: "pA", name: "pA" } as never}
          setSessionUrlParam={setSessionUrlParam}
          onSessionSelected={onSessionSelected}
        />,
      );
    });

    await act(async () => {
      q(container, "session-history-switch")!.click();
    });
    expect(onSessionSelected).toHaveBeenCalledOnce();
    expect(onSessionSelected).toHaveBeenCalledWith("selected-session");
    expect(setSessionUrlParam).toHaveBeenCalledWith("selected-session");

    onSessionSelected.mockClear();
    setSessionUrlParam.mockClear();
    await act(async () => {
      q(container, "session-history-delete")!.click();
    });
    expect(onSessionSelected).not.toHaveBeenCalled();
    expect(setSessionUrlParam).toHaveBeenCalledWith("fallback-session");
  });

  it("holds the picked model while the workspace is unchanged", async () => {
    await render("pA", "featA");
    await act(async () => {
      q(container, "pick-opus")!.click();
    });

    expect(q(container, "model-value")!.textContent).toBe("opus");
  });

  it("drops the pending model when the project changes", async () => {
    // The leak: pick opus in workspace A without sending, switch to B, send —
    // B's session spawned on opus. No remount happens, so the reset effect is
    // the only thing standing between the two workspaces.
    await render("pA", "featA");
    await act(async () => {
      q(container, "pick-opus")!.click();
    });
    expect(q(container, "model-value")!.textContent).toBe("opus");

    await render("pB", "featA");

    expect(q(container, "model-value")!.textContent).toBe("Default");
  });

  it("drops the pending model when only the branch changes", async () => {
    await render("pA", "featA");
    await act(async () => {
      q(container, "pick-opus")!.click();
    });

    await render("pA", "featB");

    expect(q(container, "model-value")!.textContent).toBe("Default");
  });

  it("drops the pending model when the agent type changes before any session exists", async () => {
    // A model name belongs to one agent — "opus" is meaningless to Codex — so
    // carrying it across the pre-session agent switch would spawn a session
    // that fails every turn behind a locked chip.
    await render("pA", "featA");
    await act(async () => {
      q(container, "pick-opus")!.click();
    });
    expect(q(container, "model-value")!.textContent).toBe("opus");

    await act(async () => {
      q(container, "agent-codex")!.click();
    });

    expect(q(container, "model-value")!.textContent).toBe("Default");
  });

  // Once a session exists the model belongs to it, not to `pendingModel` — but
  // the session may still have no process (a branch arrives dormant, with its
  // history already copied in). The chip has to stay live there, or the model
  // a branch inherited is the only one it can ever run.
  describe("once a session exists", () => {
    it("puts the draft back when delivery fails", async () => {
      hookState.session = { id: "s1" };
      hookState.status = "stopped";
      hookState.messages = [{ type: "user" }];
      // The hook reports a network failure (banner + toast) by resolving false.
      sendMessage.mockResolvedValueOnce(false);

      await render("pA", "featA");
      await act(async () => {
        await promptState.submit!({ text: "resend me", files: [] });
      });

      expect(sendMessage.mock.calls[0]?.[0]).toBe("resend me");
      expect(draftState.set).toHaveBeenLastCalledWith("resend me");
    });

    describe("Schedule chip", () => {
      const scheduleAction = (container: HTMLElement) =>
        Array.from(container.querySelectorAll<HTMLElement>('[data-testid="prompt-action"]'))
          .find((el) => /schedule/i.test(el.textContent ?? ""))!;

      it("sends an empty message as the bare instruction block, then disarms", async () => {
        hookState.session = { id: "s1" };
        hookState.status = "stopped";
        hookState.messages = [{ type: "user" }];

        await render("pA", "featA");
        await act(async () => { scheduleAction(container).click(); });
        expect(scheduleAction(container).getAttribute("aria-checked")).toBe("true");
        await act(async () => {
          await promptState.submit!({ text: "", files: [] });
        });

        expect(sendMessage.mock.calls[0]?.[0]).toBe(SCHEDULE_INTENT_BLOCK);
        expect(scheduleAction(container).getAttribute("aria-checked")).toBe("false");
      });

      it("appends the block after what was typed", async () => {
        hookState.session = { id: "s1" };
        hookState.status = "stopped";
        hookState.messages = [{ type: "user" }];

        await render("pA", "featA");
        await act(async () => { scheduleAction(container).click(); });
        await act(async () => {
          await promptState.submit!({ text: "every weekday at 9", files: [] });
        });

        expect(sendMessage.mock.calls[0]?.[0]).toBe(`every weekday at 9\n\n${SCHEDULE_INTENT_BLOCK}`);
      });

      it("comes back with the draft when delivery fails", async () => {
        hookState.session = { id: "s1" };
        hookState.status = "stopped";
        hookState.messages = [{ type: "user" }];
        sendMessage.mockResolvedValueOnce(false);

        await render("pA", "featA");
        await act(async () => { scheduleAction(container).click(); });
        await act(async () => {
          await promptState.submit!({ text: "nightly", files: [] });
        });

        expect(scheduleAction(container).getAttribute("aria-checked")).toBe("true");
      });

      it("stays with the latest session when New Conversation clears it (no URL session)", async () => {
        hookState.session = { id: "s1" };
        hookState.status = "stopped";
        hookState.messages = [{ type: "user" }];

        // No sessionId prop: the window shows the branch's latest session.
        await render("pA", "featA", null);
        await act(async () => { scheduleAction(container).click(); });
        expect(scheduleAction(container).getAttribute("aria-checked")).toBe("true");

        // New Conversation: the hook drops its session, the URL stays empty.
        hookState.session = null;
        hookState.status = "idle";
        hookState.messages = [];
        await render("pA", "featA", null);

        expect(scheduleAction(container).getAttribute("aria-checked")).toBe("false");
      });

      it("does not follow the user to another execution target", async () => {
        hookState.session = { id: "s1" };
        hookState.status = "stopped";
        hookState.messages = [{ type: "user" }];
        const renderOn = (agentMode: string) => act(async () => {
          root.render(
            <AgentConversation
              projectId="pA"
              branch="featA"
              project={{ id: "pA", name: "pA", agent_mode: agentMode } as never}
            />,
          );
        });

        await renderOn("local");
        await act(async () => { scheduleAction(container).click(); });
        expect(scheduleAction(container).getAttribute("aria-checked")).toBe("true");
        await renderOn("remote-1");

        expect(scheduleAction(container).getAttribute("aria-checked")).toBe("false");
      });

      it("does not follow the user to another branch", async () => {
        hookState.session = { id: "s1" };
        hookState.status = "stopped";
        hookState.messages = [{ type: "user" }];

        await render("pA", "featA");
        await act(async () => { scheduleAction(container).click(); });
        await render("pA", "featB");

        expect(scheduleAction(container).getAttribute("aria-checked")).toBe("false");
      });
    });

    describe("Task chip", () => {
      const action = (container: HTMLElement, re: RegExp) =>
        Array.from(container.querySelectorAll<HTMLElement>('[data-testid="prompt-action"]'))
          .find((el) => re.test(el.textContent ?? ""))!;
      const taskAction = (container: HTMLElement) => action(container, /task$/i);
      const scheduleAction = (container: HTMLElement) => action(container, /schedule/i);

      it("appends the <vtask> block and disarms after sending", async () => {
        hookState.session = { id: "s1" };
        hookState.status = "stopped";
        hookState.messages = [{ type: "user" }];

        await render("pA", "featA");
        await act(async () => { taskAction(container).click(); });
        expect(taskAction(container).getAttribute("aria-checked")).toBe("true");
        await act(async () => {
          await promptState.submit!({ text: "the skipped remote test", files: [] });
        });

        expect(sendMessage.mock.calls[0]?.[0]).toBe(`the skipped remote test\n\n${TASK_INTENT_BLOCK}`);
        expect(taskAction(container).getAttribute("aria-checked")).toBe("false");
      });

      it("sends an empty message as the bare block on an existing conversation", async () => {
        hookState.session = { id: "s1" };
        hookState.status = "stopped";
        hookState.messages = [{ type: "user" }];

        await render("pA", "featA");
        await act(async () => { taskAction(container).click(); });
        await act(async () => {
          await promptState.submit!({ text: "", files: [] });
        });

        expect(sendMessage.mock.calls[0]?.[0]).toBe(TASK_INTENT_BLOCK);
      });

      it("is exclusive with the Schedule chip", async () => {
        hookState.session = { id: "s1" };
        hookState.status = "stopped";
        hookState.messages = [{ type: "user" }];

        await render("pA", "featA");
        await act(async () => { scheduleAction(container).click(); });
        await act(async () => { taskAction(container).click(); });
        expect(taskAction(container).getAttribute("aria-checked")).toBe("true");
        expect(scheduleAction(container).getAttribute("aria-checked")).toBe("false");

        await act(async () => {
          await promptState.submit!({ text: "x", files: [] });
        });
        expect(sendMessage.mock.calls[0]?.[0]).toBe(`x\n\n${TASK_INTENT_BLOCK}`);
      });
    });

    describe("Reference project", () => {
      const click = (container: HTMLElement, testId: string) =>
        act(async () => { container.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!.click(); });
      const chips = (container: HTMLElement) =>
        container.querySelector('[data-testid="referenced-project-chips"]')!.textContent;
      const [near, far] = referenceProjectFixture.refs as never[];

      beforeEach(() => {
        hookState.session = { id: "s1" };
        hookState.status = "stopped";
        hookState.messages = [{ type: "user" }];
        grantsState.selectedIds = undefined;
        grantsState.toggle.mockClear();
      });
      afterEach(() => { grantsState.selectedIds = undefined; });

      it("appends a same-machine project's block without touching remote access, and clears it after sending", async () => {
        await render("pA", "featA");
        await click(container, "reference-project-p-near");
        expect(chips(container)).toBe("near");
        expect(grantsState.toggle).not.toHaveBeenCalled();

        await act(async () => {
          await promptState.submit!({ text: "do it like near does", files: [] });
        });

        expect(sendMessage.mock.calls[0]?.[0]).toBe(`do it like near does\n\n${buildProjectReferencesBlock([near], [])}`);
        expect(chips(container)).toBe("");
      });

      it("grants the machine when the project lives only on another one, and keeps the grant when the project is removed", async () => {
        await render("pA", "featA");
        await click(container, "reference-project-p-far");
        expect(grantsState.toggle).toHaveBeenCalledTimes(1);
        expect(grantsState.toggle).toHaveBeenCalledWith({ id: "m-mac", name: "mac-mini", access: "read", online: true }, true);

        await click(container, "remove-project-p-far");
        expect(chips(container)).toBe("");
        expect(grantsState.toggle).toHaveBeenCalledTimes(1);
      });

      it("describes the project by the grants on screen when the message goes out", async () => {
        grantsState.selectedIds = ["m-mac"];
        await render("pA", "featA");
        await click(container, "reference-project-p-far");
        await act(async () => {
          await promptState.submit!({ text: "x", files: [] });
        });
        const sent = sendMessage.mock.calls[0]?.[0] as string;
        expect(sent).toBe(`x\n\n${buildProjectReferencesBlock([far], ["m-mac"])}`);
        expect(sent).toContain('access="cross_remote"');
      });

      it("puts the picked projects back when delivery fails", async () => {
        sendMessage.mockResolvedValueOnce(false);
        await render("pA", "featA");
        await click(container, "reference-project-p-near");

        await act(async () => {
          await promptState.submit!({ text: "x", files: [] }).catch(() => {});
        });

        expect(chips(container)).toBe("near");
      });
    });

    describe("Select task", () => {
      const pick = (container: HTMLElement, id: string) =>
        act(async () => { container.querySelector<HTMLElement>(`[data-testid="select-task-${id}"]`)!.click(); });
      const chips = (container: HTMLElement) => container.querySelector('[data-testid="selected-task-chips"]')!.textContent;

      beforeEach(() => {
        hookState.session = { id: "s1" };
        hookState.status = "stopped";
        hookState.messages = [{ type: "user" }];
      });

      it("appends the picked tasks' block, in pick order, and clears them after sending", async () => {
        await render("pA", "featA");
        await pick(container, "t2");
        await pick(container, "t1");
        expect(chips(container)).toBe("Drop flag,Retention test");

        await act(async () => {
          await promptState.submit!({ text: "what's left here?", files: [] });
        });

        const [t1, t2] = selectTaskFixture.tasks as never[];
        expect(sendMessage.mock.calls[0]?.[0]).toBe(`what's left here?\n\n${buildSelectedTasksBlock([t2, t1])}`);
        expect(chips(container)).toBe("");
      });

      it("drops a task picked twice, and combines with the Task chip", async () => {
        await render("pA", "featA");
        await pick(container, "t1");
        await pick(container, "t2");
        await pick(container, "t2");
        await act(async () => {
          Array.from(container.querySelectorAll<HTMLElement>('[data-testid="prompt-action"]'))
            .find((el) => /task$/i.test(el.textContent ?? ""))!.click();
        });

        await act(async () => {
          await promptState.submit!({ text: "follow-up under this", files: [] });
        });

        const [t1] = selectTaskFixture.tasks as never[];
        expect(sendMessage.mock.calls[0]?.[0])
          .toBe(`follow-up under this\n\n${TASK_INTENT_BLOCK}\n\n${buildSelectedTasksBlock([t1])}`);
      });

      it("puts the picked tasks back when delivery fails", async () => {
        sendMessage.mockResolvedValueOnce(false);
        await render("pA", "featA");
        await pick(container, "t1");

        await act(async () => {
          await promptState.submit!({ text: "x", files: [] }).catch(() => {});
        });

        expect(chips(container)).toBe("Retention test");
      });

      it("Start session from Tasks drops a chip armed in the same empty conversation", async () => {
        hookState.session = null;
        hookState.messages = [];
        const onHandled = vi.fn();
        const [t1] = selectTaskFixture.tasks as never[];
        const renderWith = (request: TaskSessionRequest | null) => act(async () => {
          root.render(
            <AgentConversation
              projectId="pA"
              branch="featA"
              project={{ id: "pA", name: "pA" } as never}
              taskSessionRequest={request}
              onTaskSessionRequestHandled={onHandled}
            />,
          );
        });
        const scheduleAction = () =>
          Array.from(container.querySelectorAll<HTMLElement>('[data-testid="prompt-action"]'))
            .find((el) => /schedule/i.test(el.textContent ?? ""))!;

        await renderWith(null);
        await act(async () => { scheduleAction().click(); });
        expect(scheduleAction().getAttribute("aria-checked")).toBe("true");

        await renderWith({ projectId: "pA", branch: "featA", tasks: [t1], nonce: 1 });

        expect(onHandled).toHaveBeenCalledTimes(1);
        expect(chips(container)).toBe("Retention test");
        expect(scheduleAction().getAttribute("aria-checked")).toBe("false");
      });

      it("does not follow the user to another branch", async () => {
        await render("pA", "featA");
        await pick(container, "t1");
        await render("pA", "featB");

        expect(chips(container)).toBe("");
      });
    });

    it("leaves the composer empty when delivery succeeds", async () => {
      hookState.session = { id: "s1" };
      hookState.status = "stopped";
      hookState.messages = [{ type: "user" }];

      await render("pA", "featA");
      await act(async () => {
        await promptState.submit!({ text: "sent", files: [] });
      });

      expect(sendMessage).toHaveBeenCalled();
      expect(draftState.set).not.toHaveBeenCalledWith("sent");
    });

    it("stays live on a branch that has history but has not run", async () => {
      hookState.session = { id: "s1", model: "opus" };
      hookState.status = "stopped";
      hookState.messages = [{ type: "user" }];

      await render("pA", "featA");

      expect(q(container, "model-locked")!.textContent).toBe("false");
      expect(q(container, "model-value")!.textContent).toBe("opus");
    });

    it("locks while a turn is in flight on a session that has history", async () => {
      // The running process was spawned with a model and cannot be told about
      // another — the same moment the agent dropdown above it goes disabled.
      hookState.session = { id: "s1", model: "opus" };
      hookState.status = "running";
      hookState.messages = [{ type: "user" }];

      await render("pA", "featA");

      expect(q(container, "model-locked")!.textContent).toBe("true");
    });

    it("stays live on a session that is running but still empty", async () => {
      // A session created by New Conversation holds an idle process and no
      // history. The server retires that process on the change, so locking the
      // chip here would only strand a session nothing has been said to.
      hookState.session = { id: "s1", model: null };
      hookState.status = "running";
      hookState.messages = [];

      await render("pA", "featA");

      expect(q(container, "model-locked")!.textContent).toBe("false");
    });

    it("sends the pick to the server instead of holding it locally", async () => {
      hookState.session = { id: "s1", model: "opus" };
      hookState.status = "stopped";
      hookState.messages = [{ type: "user" }];
      await render("pA", "featA");

      await act(async () => {
        q(container, "pick-sonnet")!.click();
      });

      expect(setModel).toHaveBeenCalledWith("sonnet");
      // The chip renders the session's stored model, so it does not move on
      // the click alone: an optimistic swap would show a model the next turn
      // wouldn't run on if the write were refused.
      expect(q(container, "model-value")!.textContent).toBe("opus");
    });
  });

  describe("default agent for a new conversation", () => {
    it("starts an empty conversation with the fixed default agent", async () => {
      defaultsState.settings = { mode: "fixed", fixedAgentType: "codex", lastUsedAgentType: "claude-code" };
      await render("pA", "featA");
      expect(hookState.agentType).toBe("codex");
    });

    it("starts with the last hand-used agent, falling back to Claude Code", async () => {
      defaultsState.settings = { mode: "last", fixedAgentType: "claude-code", lastUsedAgentType: "codex" };
      await render("pA", "featA");
      expect(hookState.agentType).toBe("codex");

      defaultsState.settings = { mode: "last", fixedAgentType: "codex", lastUsedAgentType: null };
      await render("pA", "featB");
      expect(hookState.agentType).toBe("claude-code");
    });

    it("keeps a hand pick when the default changes before the first send", async () => {
      defaultsState.settings = { mode: "fixed", fixedAgentType: "claude-code", lastUsedAgentType: null };
      await render("pA", "featA");
      await act(async () => { q(container, "agent-codex")!.click(); });
      expect(hookState.agentType).toBe("codex");

      defaultsState.settings = { mode: "fixed", fixedAgentType: "claude-code", lastUsedAgentType: "claude-code" };
      await render("pA", "featA");
      expect(hookState.agentType).toBe("codex");
    });

    it("follows an open session's agent, not the default", async () => {
      defaultsState.settings = { mode: "fixed", fixedAgentType: "claude-code", lastUsedAgentType: null };
      hookState.session = { id: "s1", agentType: "codex" };
      hookState.status = "stopped";
      hookState.messages = [{ type: "user" }];
      await render("pA", "featA");
      expect(hookState.agentType).toBe("codex");
    });

    it("records the agent of a conversation started by hand", async () => {
      defaultsState.settings = { mode: "fixed", fixedAgentType: "codex", lastUsedAgentType: null };
      startConversation.mockResolvedValueOnce({
        session: { id: "s-new", projectId: "pA", branch: "featA", status: "running", agentType: "codex" } as never,
        origin: { projectId: "pA", branch: "featA", agentMode: "local", explicitSessionId: null },
        adopted: false,
      });
      await render("pA", "featA");
      await act(async () => {
        await promptState.submit!({ text: "hello", files: [] });
      });
      expect(defaultsState.noteUsed).toHaveBeenCalledWith("codex", 0);
    });

    it("records a hand switch of an open session's agent, but not a failed one", async () => {
      hookState.session = { id: "s1", agentType: "claude-code" };
      hookState.status = "stopped";
      hookState.messages = [{ type: "user" }];
      await render("pA", "featA");

      hookState.switchAgentType.mockResolvedValueOnce("busy");
      await act(async () => { q(container, "agent-codex")!.click(); });
      expect(defaultsState.noteUsed).not.toHaveBeenCalled();

      await act(async () => { q(container, "agent-codex")!.click(); });
      expect(defaultsState.noteUsed).toHaveBeenCalledWith("codex", 0);
    });

    it("does not record re-picking a reviewer session's own agent", async () => {
      // A system-started Codex reviewer: picking Codex again is no switch.
      hookState.session = { id: "rev", agentType: "codex" };
      hookState.status = "stopped";
      hookState.messages = [{ type: "user" }];
      await render("pA", "featA");
      await act(async () => { q(container, "agent-codex")!.click(); });
      expect(hookState.switchAgentType).not.toHaveBeenCalled();
      expect(defaultsState.noteUsed).not.toHaveBeenCalled();
    });

    it("does not inherit the previous session's agent while the default is still loading", async () => {
      hookState.session = { id: "rev", agentType: "codex" };
      hookState.status = "stopped";
      hookState.messages = [{ type: "user" }];
      defaultsState.status = "loading";
      await render("pA", "featA");
      expect(hookState.agentType).toBe("codex");

      // New conversation: no session, default not loaded yet.
      hookState.session = null;
      hookState.messages = [];
      await render("pA", "featA");
      expect(hookState.agentType).toBe("claude-code");
    });

    it("holds a first send until the default has loaded, without touching the draft", async () => {
      defaultsState.status = "loading";
      draftState.value = "hello";
      await render("pA", null);
      expect((q(container, "prompt-submit") as HTMLButtonElement).disabled).toBe(true);

      // Enter submits the form even with the button disabled.
      await act(async () => { await promptState.submit!({ text: "hello", files: [] }); });
      expect(startConversation).not.toHaveBeenCalled();
      expect(draftState.set).not.toHaveBeenCalled();

      defaultsState.status = "ready";
      defaultsState.settings = { mode: "fixed", fixedAgentType: "fx", lastUsedAgentType: null };
      await render("pA", null);
      await act(async () => { await promptState.submit!({ text: "hello", files: [] }); });
      expect(startConversation).toHaveBeenCalledWith("hello", "edit", null, undefined, expect.any(Function), "fx");
    });

    it("holds a first send while New Conversation revalidates the default", async () => {
      defaultsState.settings = { mode: "fixed", fixedAgentType: "claude-code", lastUsedAgentType: null };
      draftState.value = "hello";
      defaultsState.refreshing = true;
      await render("pA", "featA");
      expect((q(container, "prompt-submit") as HTMLButtonElement).disabled).toBe(true);
      await act(async () => { await promptState.submit!({ text: "hello", files: [] }); });
      expect(startConversation).not.toHaveBeenCalled();
      expect(draftState.set).not.toHaveBeenCalled();
    });

    it("does not hold an open session's sends for the default", async () => {
      defaultsState.status = "loading";
      hookState.session = { id: "s1", agentType: "codex" };
      hookState.status = "stopped";
      hookState.messages = [{ type: "user" }];
      await render("pA", "featA");
      await act(async () => { await promptState.submit!({ text: "next", files: [] }); });
      expect(sendMessage).toHaveBeenCalled();
    });

    it("records a hand start under the account it began in", async () => {
      defaultsState.scope = 1;
      let finish!: (v: EnsuredAgentSession) => void;
      startConversation.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
      await render("pA", "featA");
      let submitted!: Promise<void>;
      await act(async () => { submitted = promptState.submit!({ text: "hello", files: [] }); });

      defaultsState.scope = 2; // account switched while the start was out
      await act(async () => {
        finish({
          session: { id: "s-new", projectId: "pA", branch: "featA", status: "running", agentType: "codex" } as never,
          origin: { projectId: "pA", branch: "featA", agentMode: "local", explicitSessionId: null },
          adopted: false,
        });
        await submitted;
      });
      expect(defaultsState.noteUsed).toHaveBeenCalledWith("codex", 1);
    });

    it("falls back to Claude Code when the default failed to load", async () => {
      hookState.session = { id: "rev", agentType: "codex" };
      hookState.status = "stopped";
      hookState.messages = [{ type: "user" }];
      defaultsState.status = "error";
      await render("pA", "featA");
      hookState.session = null;
      hookState.messages = [];
      await render("pA", "featA");
      expect(hookState.agentType).toBe("claude-code");
      await act(async () => { await promptState.submit!({ text: "hi", files: [] }); });
      expect(startConversation).toHaveBeenCalledWith("hi", "edit", null, undefined, expect.any(Function), "claude-code");
    });

    it("lets a hand pick send without waiting for the default", async () => {
      defaultsState.status = "loading";
      draftState.value = "go";
      await render("pA", "featA");
      await act(async () => { q(container, "agent-codex")!.click(); });
      expect((q(container, "prompt-submit") as HTMLButtonElement).disabled).toBe(false);
      await act(async () => { await promptState.submit!({ text: "go", files: [] }); });
      expect(startConversation).toHaveBeenCalledWith("go", "edit", null, undefined, expect.any(Function), "codex");
    });

    it("does not record a pick that is never sent", async () => {
      await render("pA", "featA");
      await act(async () => { q(container, "agent-codex")!.click(); });
      expect(defaultsState.noteUsed).not.toHaveBeenCalled();
    });
  });

  it("keeps the pending model when the agent dropdown re-picks the same agent", async () => {
    // Re-selecting the agent already in use is a no-op and must not silently
    // cost the user their choice.
    await render("pA", "featA");
    await act(async () => {
      q(container, "pick-opus")!.click();
    });

    await act(async () => {
      q(container, "agent-claude-code")!.click();
    });

    expect(q(container, "model-value")!.textContent).toBe("opus");
  });

  describe("failed first-send preprocessing", () => {
    // Uploads need an identity before the first instruction exists, so a
    // paste first send goes prepare → upload → activate; plain text goes
    // through one start. Either way nothing is visible until activation.
    const prepared: PreparedConversation = {
      operationId: "op-1",
      sessionId: "s-new",
      origin: {
        projectId: "pA",
        branch: "featA",
        agentMode: "local",
        explicitSessionId: null,
      },
      legacy: false,
    };

    const started = {
      session: { id: "s-new", projectId: "pA", branch: "featA", status: "running" as const },
      origin: prepared.origin,
      adopted: false,
    };

    const renderFirstSend = async () => {
      prepareConversation.mockResolvedValue(prepared);
      // Default to an accepted send: preprocessing *and* send failures now
      // reject the submit so `PromptInput` keeps the attachments for a retry.
      activateConversation.mockResolvedValue(started);
      startConversation.mockResolvedValue(started);
      await render("pA", "featA");
      expect(promptState.submit).not.toBeNull();
    };

    it.each(["returned-error", "thrown-error"] as const)(
      "does not start a session when translation fails (%s)",
      async (failure) => {
        await renderFirstSend();
        await act(async () => { translateAction(container).click(); });
        if (failure === "returned-error") {
          vi.mocked(translateText).mockResolvedValue({ translatedText: "", error: "failed" });
        } else {
          vi.mocked(translateText).mockRejectedValue(new Error("failed"));
        }

        await act(async () => {
          await expect(promptState.submit!({ text: "hello", files: [] }))
            .rejects.toThrow(/Disable translation/);
        });

        // Translation needs no identity, so nothing was prepared and nothing
        // needs discarding: the placeholder simply stays.
        expect(prepareConversation).not.toHaveBeenCalled();
        // One failure, one toast: the returned-error path must not fall
        // through the surrounding catch and report a second time.
        expect(toast.error).toHaveBeenCalledTimes(1);
        expect(startConversation).not.toHaveBeenCalled();
        expect(activateConversation).not.toHaveBeenCalled();
      },
    );

    it("cancels the prepared identity when oversize paste upload fails", async () => {
      await renderFirstSend();
      uploadPaste.mockRejectedValue(new Error("upload failed"));

      await act(async () => {
        await expect(promptState.submit!({ text: "x".repeat(2001), files: [] }))
          .rejects.toThrow(/upload failed/);
      });

      expect(uploadPaste).toHaveBeenCalledWith("x".repeat(2001), "s-new");
      expect(cancelPreparedConversation).toHaveBeenCalledWith(prepared);
      expect(activateConversation).not.toHaveBeenCalled();
      expect(startConversation).not.toHaveBeenCalled();
    });

    it("cancels the prepared identity when tokenized paste upload fails", async () => {
      await renderFirstSend();
      const pasted = "x".repeat(2001);
      await act(async () => {
        promptState.onPasteText!(
          {
            preventDefault: vi.fn(),
            currentTarget: { value: "", selectionStart: 0, selectionEnd: 0 },
          },
          pasted,
        );
      });
      uploadPaste.mockRejectedValue(new Error("upload failed"));

      await act(async () => {
        await expect(promptState.submit!({ text: "[📎 paste #1 (2.0KB)]", files: [] }))
          .rejects.toThrow(/upload failed/);
      });

      expect(uploadPaste).toHaveBeenCalledWith(pasted, "s-new");
      expect(cancelPreparedConversation).toHaveBeenCalledWith(prepared);
      expect(activateConversation).not.toHaveBeenCalled();
    });

    it("restores the same branch draft and resets submit state after a session switch", async () => {
      await renderFirstSend();
      await act(async () => { translateAction(container).click(); });
      let rejectTranslation!: (error: Error) => void;
      vi.mocked(translateText).mockImplementationOnce(() => new Promise((_, reject) => {
        rejectTranslation = reject;
      }));

      let pending!: Promise<void>;
      await act(async () => {
        pending = promptState.submit!({ text: "keep this draft", files: [] });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(q(container, "prompt-submit")!.dataset.status).toBe("submitted");

      // Same draft workspace, different explicit session. Session-specific UI
      // must not be adopted, but component lifecycle and draft state still
      // belong to the composer currently on this branch.
      await render("pA", "featA", "selected-session");
      await act(async () => {
        rejectTranslation(new Error("failed"));
        await expect(pending).rejects.toThrow(/Disable translation/);
      });

      expect(draftState.set).toHaveBeenLastCalledWith("keep this draft");
      expect(q(container, "prompt-submit")!.dataset.status).toBe("ready");
    });

    it("clears materialized paste state after switching sessions on the same branch", async () => {
      await renderFirstSend();
      // The first send succeeds (for a workspace no longer displayed): the
      // pastes it materialized must not come back into the composer.
      activateConversation.mockResolvedValue({
        session: { id: "s-new", projectId: "pA", branch: "featA", status: "running" },
        origin: prepared.origin,
        adopted: false,
      });
      const pasted = "x".repeat(2001);
      await act(async () => {
        promptState.onPasteText!(
          {
            preventDefault: vi.fn(),
            currentTarget: { value: "", selectionStart: 0, selectionEnd: 0 },
          },
          pasted,
        );
      });
      let resolveUpload!: (value: { path: string; size: number }) => void;
      uploadPaste.mockImplementationOnce(() => new Promise((resolve) => {
        resolveUpload = resolve;
      }));

      let pending!: Promise<void>;
      await act(async () => {
        pending = promptState.submit!({ text: "[📎 paste #1 (2.0KB)]", files: [] });
        await Promise.resolve();
      });
      await render("pA", "featA", "selected-session");
      await act(async () => {
        resolveUpload({ path: "/tmp/paste", size: pasted.length });
        await pending;
      });

      uploadPaste.mockClear();
      await act(async () => {
        await promptState.submit!({ text: "[📎 paste #1 (2.0KB)]", files: [] });
      });
      expect(uploadPaste).not.toHaveBeenCalled();
    });

    it("restores the draft when the first send does not start a session", async () => {
      await renderFirstSend();
      startConversation.mockResolvedValueOnce(null);

      await act(async () => {
        await promptState.submit!({ text: "retry me", files: [] });
      });

      // Text-only: one start under a stable key; the submission stays pending
      // so resending retries the same operation. Nothing to discard.
      expect(startConversation).toHaveBeenCalledWith("retry me", "edit", null, undefined, expect.any(Function), "claude-code");
      expect(cancelPreparedConversation).not.toHaveBeenCalled();
      expect(draftState.set).toHaveBeenLastCalledWith("retry me");
    });

    it("activates the prepared identity with the materialized paste", async () => {
      await renderFirstSend();
      uploadPaste.mockResolvedValueOnce({ path: "/tmp/paste", size: 2001 });

      await act(async () => {
        await promptState.submit!({ text: "x".repeat(2001), files: [] });
      });

      expect(prepareConversation).toHaveBeenCalledWith("edit", null, undefined);
      expect(activateConversation).toHaveBeenCalledWith(prepared, '<vpaste path="/tmp/paste" size="2001" />', undefined, expect.any(Function));
      expect(startConversation).not.toHaveBeenCalled();
      expect(cancelPreparedConversation).not.toHaveBeenCalled();
    });

    // Non-image files have no content-part type in either agent protocol, so
    // they go to a temp file on the agent's machine (needing an identity up
    // front, like a paste) and the instruction carries a <vfile/> marker.
    // Images stay inline as content parts.
    const pdf = {
      id: "a1",
      type: "file" as const,
      filename: "spec.pdf",
      mediaType: "application/pdf",
      url: "data:application/pdf;base64,JVBERi0=",
    };
    // Full 8-byte PNG signature: inline routing is decided on the bytes.
    const png = {
      id: "a2",
      type: "file" as const,
      filename: "shot.png",
      mediaType: "image/png",
      url: "data:image/png;base64,iVBORw0KGgo=",
    };

    // Picking is what starts the upload; sending only awaits it. On a
    // placeholder that means an identity is prepared at pick time too, since a
    // temp file has to land next to some session.
    it("uploads a picked file before the message is sent, then reuses it", async () => {
      await renderFirstSend();
      uploadAttachment.mockResolvedValueOnce({ path: "/tmp/att/spec.pdf", name: "spec.pdf", size: 5, mediaType: "application/pdf" });

      promptState.files = [pdf];
      await render("pA", "featA");

      expect(uploadAttachment).toHaveBeenCalledTimes(1);
      expect(prepareConversation).toHaveBeenCalledWith("edit", null, undefined);
      expect(activateConversation).not.toHaveBeenCalled();

      await act(async () => {
        await promptState.submit!({ text: "read this", files: [pdf] });
      });

      // The send did not upload again — it awaited the finished work.
      expect(uploadAttachment).toHaveBeenCalledTimes(1);
      expect(activateConversation).toHaveBeenCalledWith(
        prepared,
        'read this\n<vfile path="/tmp/att/spec.pdf" name="spec.pdf" size="5" />',
        undefined, expect.any(Function),
      );
    });

    it("drops uploaded attachments and the prepared identity when the workspace changes", async () => {
      await renderFirstSend();
      uploadAttachment.mockResolvedValueOnce({ path: "/tmp/att/spec.pdf", name: "spec.pdf", size: 5, mediaType: "application/pdf" });
      promptState.files = [pdf];
      await render("pA", "featA");
      expect(prepareConversation).toHaveBeenCalledTimes(1);

      // Both halves are workspace-bound: the temp file sits on the machine
      // that ran this workspace, and the identity would start the session in
      // the wrong place. The attachment list is dropped, not carried over.
      await act(async () => { await render("pB", "featB"); });
      expect(promptState.clearAttachments).toHaveBeenCalled();
      expect(cancelPreparedConversation).toHaveBeenCalledWith(prepared);

      await act(async () => {
        await promptState.submit!({ text: "plain", files: [] });
      });
      expect(activateConversation).not.toHaveBeenCalled();
      expect(startConversation).toHaveBeenCalledWith("plain", "edit", null, undefined, expect.any(Function), "claude-code");
    });

    it("does not cancel another workspace's identity when an old submission fails", async () => {
      // A submission owns the identity it is going to activate. A second
      // workspace preparing its own in the meantime must be untouched when
      // the first one finally fails.
      const preparedB: PreparedConversation = {
        ...prepared,
        operationId: "op-2",
        sessionId: "s-new-b",
        origin: { projectId: "pB", branch: "featB", agentMode: "local", explicitSessionId: null },
      };
      await renderFirstSend();
      uploadAttachment.mockResolvedValue({ path: "/tmp/att/spec.pdf", name: "spec.pdf", size: 5, mediaType: "application/pdf" });
      promptState.files = [pdf];
      await render("pA", "featA");
      expect(prepareConversation).toHaveBeenCalledTimes(1);

      // Hold the submission open inside translation, the way a slow network
      // would.
      await act(async () => { translateAction(container).click(); });
      let rejectTranslation!: (error: Error) => void;
      vi.mocked(translateText).mockImplementationOnce(() => new Promise((_, reject) => {
        rejectTranslation = reject;
      }));
      let pending!: Promise<void>;
      await act(async () => {
        pending = promptState.submit!({ text: "in flight", files: [pdf] });
        await Promise.resolve();
        await Promise.resolve();
      });

      // Switch workspace and prepare a second identity there.
      prepareConversation.mockResolvedValue(preparedB);
      await act(async () => { await render("pB", "featB"); });
      // A fresh pick — ids are per-attachment, so this is not the file the
      // in-flight submission is still holding.
      promptState.files = [{ ...pdf, id: "b1" }];
      await render("pB", "featB");
      expect(prepareConversation).toHaveBeenCalledTimes(2);

      await act(async () => {
        rejectTranslation(new Error("failed"));
        await expect(pending).rejects.toThrow(/Disable translation/);
      });

      expect(cancelPreparedConversation).toHaveBeenCalledWith(prepared);
      expect(cancelPreparedConversation).not.toHaveBeenCalledWith(preparedB);
    });

    it("re-prepares for a paste when the pick-time identity has obsolete settings", async () => {
      // `prepareConversation` resumes a prepare-step submission under the
      // settings it was started with, so a leftover identity has to be
      // tombstoned before a paste target is created — otherwise the session
      // would run with the model the user has since changed away from.
      const preparedForOpus: PreparedConversation = { ...prepared, operationId: "op-2", sessionId: "s-new-2" };
      await renderFirstSend();
      uploadAttachment.mockResolvedValueOnce({ path: "/tmp/att/spec.pdf", name: "spec.pdf", size: 5, mediaType: "application/pdf" });
      promptState.files = [pdf];
      await render("pA", "featA");
      expect(prepareConversation).toHaveBeenCalledTimes(1);

      await act(async () => { q(container, "pick-opus")!.click(); });
      prepareConversation.mockResolvedValue(preparedForOpus);
      uploadPaste.mockResolvedValueOnce({ path: "/tmp/paste", size: 2001 });

      await act(async () => {
        await promptState.submit!({ text: "x".repeat(2001), files: [pdf] });
      });

      expect(cancelPreparedConversation).toHaveBeenCalledWith(prepared);
      expect(prepareConversation).toHaveBeenLastCalledWith("edit", "opus", undefined);
      expect(activateConversation).toHaveBeenCalledWith(
        preparedForOpus,
        '<vpaste path="/tmp/paste" size="2001" />\n<vfile path="/tmp/att/spec.pdf" name="spec.pdf" size="5" />',
        undefined, expect.any(Function),
      );
    });

    it("starts fresh when the prepared identity has aged out of its TTL", async () => {
      // The identity is now prepared while the user picks a file, so a long
      // compose can outlive the server's pending window; activating then
      // would be rejected.
      await renderFirstSend();
      uploadAttachment.mockResolvedValueOnce({ path: "/tmp/att/spec.pdf", name: "spec.pdf", size: 5, mediaType: "application/pdf" });
      promptState.files = [pdf];
      await render("pA", "featA");

      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
      try {
        await act(async () => {
          await promptState.submit!({ text: "read this", files: [pdf] });
        });
      } finally {
        nowSpy.mockRestore();
      }

      expect(cancelPreparedConversation).toHaveBeenCalledWith(prepared);
      expect(activateConversation).not.toHaveBeenCalled();
      // The uploaded path is still good — only the identity went stale.
      expect(uploadAttachment).toHaveBeenCalledTimes(1);
      expect(startConversation).toHaveBeenCalledWith(
        'read this\n<vfile path="/tmp/att/spec.pdf" name="spec.pdf" size="5" />',
        "edit", null, undefined, expect.any(Function), "claude-code",
      );
    });

    it("does not activate a Claude identity after the user switches to Codex", async () => {
      // The agent is frozen when the identity is prepared, so a pick-time
      // prepare must not outlive a later switch.
      await renderFirstSend();
      uploadAttachment.mockResolvedValueOnce({ path: "/tmp/att/spec.pdf", name: "spec.pdf", size: 5, mediaType: "application/pdf" });
      promptState.files = [pdf];
      await render("pA", "featA");
      expect(prepareConversation).toHaveBeenCalledTimes(1);

      await act(async () => { q(container, "agent-codex")!.click(); });

      await act(async () => {
        await promptState.submit!({ text: "read this", files: [pdf] });
      });

      expect(cancelPreparedConversation).toHaveBeenCalledWith(prepared);
      expect(activateConversation).not.toHaveBeenCalled();
      // The file was uploaded once and its path is still valid — same machine.
      expect(uploadAttachment).toHaveBeenCalledTimes(1);
      expect(startConversation).toHaveBeenCalledWith(
        'read this\n<vfile path="/tmp/att/spec.pdf" name="spec.pdf" size="5" />',
        "edit", null, undefined, expect.any(Function), "codex",
      );
    });

    it("blocks sending while an attachment is still uploading", async () => {
      // Sending mid-upload would clear the draft and then sit waiting on the
      // upload — from the user's side the message just disappears.
      draftState.value = "read this";
      await renderFirstSend();
      let finishUpload!: (value: { path: string; name: string; size: number; mediaType: string }) => void;
      uploadAttachment.mockImplementationOnce(() => new Promise((resolve) => { finishUpload = resolve; }));
      promptState.files = [pdf];
      await render("pA", "featA");

      const submitButton = () => q(container, "prompt-submit") as HTMLButtonElement;
      expect(submitButton().disabled).toBe(true);
      expect(submitButton().dataset.status).toBe("submitted");

      await act(async () => {
        finishUpload({ path: "/tmp/att/spec.pdf", name: "spec.pdf", size: 5, mediaType: "application/pdf" });
      });

      expect(submitButton().disabled).toBe(false);
      expect(submitButton().dataset.status).toBe("ready");
    });

    it("clears the attachments with the text, not when the server answers", async () => {
      // The chips used to sit there until the send round trip finished, which
      // read as "the text went without them".
      await renderFirstSend();
      uploadAttachment.mockResolvedValueOnce({ path: "/tmp/att/spec.pdf", name: "spec.pdf", size: 5, mediaType: "application/pdf" });
      promptState.files = [pdf];
      await render("pA", "featA");

      let finishActivate!: (value: typeof started) => void;
      activateConversation.mockImplementationOnce(() => new Promise((resolve) => { finishActivate = resolve; }));

      let sending!: Promise<void>;
      await act(async () => {
        sending = promptState.submit!({ text: "read this", files: [pdf] });
        await Promise.resolve();
        await Promise.resolve();
      });

      // Still waiting on the server, and the composer is already empty.
      expect(promptState.files).toEqual([]);
      expect(promptState.detached).toHaveLength(1);

      await act(async () => {
        finishActivate(started);
        await sending;
      });
      expect(promptState.restored).toEqual([]);
    });

    it("re-sends rather than re-uploads after a delayed send failure", async () => {
      // Taking the chips out empties the attachment list, and the list is what
      // keeps upload records alive. If the record went with it, restoring
      // would upload again — and that upload prepares a new identity, which
      // supersedes the activation key this send is still holding, so a retry
      // would no longer be the same operation.
      await renderFirstSend();
      uploadAttachment.mockResolvedValueOnce({ path: "/tmp/att/spec.pdf", name: "spec.pdf", size: 5, mediaType: "application/pdf" });
      promptState.files = [pdf];
      await render("pA", "featA");

      let finishActivate!: (value: null) => void;
      activateConversation.mockImplementationOnce(() => new Promise((resolve) => { finishActivate = resolve; }));
      let sending!: Promise<void>;
      await act(async () => {
        sending = promptState.submit!({ text: "read this", files: [pdf] });
        await Promise.resolve();
        await Promise.resolve();
      });
      // A render while the send is in flight — a streaming message would do
      // the same — is what would prune the record.
      await render("pA", "featA");

      await act(async () => {
        finishActivate(null);
        await expect(sending).rejects.toThrow(/Failed to start session/);
      });

      expect(promptState.files).toEqual([pdf]);
      expect(uploadAttachment).toHaveBeenCalledTimes(1);
      expect(prepareConversation).toHaveBeenCalledTimes(1);
    });

    it("releases the blob URLs when there is no composer to restore into", async () => {
      // The items are out of PromptInput's list, so its unmount cleanup can
      // never revoke them; a submission that fails after the user has left
      // has to do it.
      const revokeObjectURL = vi.fn();
      vi.stubGlobal("URL", Object.assign(URL, { revokeObjectURL }));
      // The real thing the composer holds is a blob URL, read back through
      // fetch when the file is picked.
      vi.stubGlobal("fetch", async () => new Response(new Blob([new Uint8Array([0x25, 0x50, 0x44, 0x46])])));
      const blobPdf = { ...pdf, url: "blob:http://x/1" };
      try {
        await renderFirstSend();
        uploadAttachment.mockResolvedValueOnce({ path: "/tmp/att/spec.pdf", name: "spec.pdf", size: 5, mediaType: "application/pdf" });
        promptState.files = [blobPdf];
        await render("pA", "featA");
        // Reading the blob and uploading it settle over an unbounded number of
        // renders, so wait for the upload itself rather than a fixed tick.
        await act(async () => {
          await vi.waitFor(() => expect(uploadAttachment).toHaveBeenCalledTimes(1));
        });

        let finishActivate!: (value: null) => void;
        activateConversation.mockImplementationOnce(() => new Promise((resolve) => { finishActivate = resolve; }));
        let sending!: Promise<void>;
        await act(async () => {
          sending = promptState.submit!({ text: "read this", files: [blobPdf] });
          await new Promise((r) => setTimeout(r, 0));
        });

        await act(async () => { await render("pB", "featB"); });
        await act(async () => {
          finishActivate(null);
          await expect(sending).rejects.toThrow(/Failed to start session/);
        });

        expect(promptState.restored).toEqual([]);
        expect(revokeObjectURL).toHaveBeenCalledWith("blob:http://x/1");
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("puts the attachments back when the send fails", async () => {
      await renderFirstSend();
      uploadAttachment.mockResolvedValueOnce({ path: "/tmp/att/spec.pdf", name: "spec.pdf", size: 5, mediaType: "application/pdf" });
      promptState.files = [pdf];
      await render("pA", "featA");
      activateConversation.mockResolvedValueOnce(null);

      await act(async () => {
        await expect(promptState.submit!({ text: "read this", files: [pdf] }))
          .rejects.toThrow(/Failed to start session/);
      });

      // Restored with the same items, so a retry needs no re-upload.
      expect(promptState.restored).toEqual([[pdf]]);
      expect(promptState.files).toEqual([pdf]);
    });

    it("uploads a non-image attachment and activates with a <vfile/> marker", async () => {
      await renderFirstSend();
      uploadAttachment.mockResolvedValueOnce({ path: "/tmp/att/spec.pdf", name: "spec.pdf", size: 5, mediaType: "application/pdf" });

      await act(async () => {
        await promptState.submit!({ text: "read this", files: [pdf] });
      });

      expect(uploadAttachment).toHaveBeenCalledWith(
        { name: "spec.pdf", mediaType: "application/pdf", contentBase64: "JVBERi0=" },
        "s-new",
        expect.any(Function),
      );
      expect(activateConversation).toHaveBeenCalledWith(
        prepared,
        'read this\n<vfile path="/tmp/att/spec.pdf" name="spec.pdf" size="5" />',
        undefined, expect.any(Function),
      );
      expect(startConversation).not.toHaveBeenCalled();
    });

    it("keeps images inline while uploading the other files", async () => {
      await renderFirstSend();
      uploadAttachment.mockResolvedValueOnce({ path: "/tmp/att/spec.pdf", name: "spec.pdf", size: 5, mediaType: "application/pdf" });

      await act(async () => {
        await promptState.submit!({ text: "both", files: [png, pdf] });
      });

      expect(uploadAttachment).toHaveBeenCalledTimes(1);
      expect(activateConversation).toHaveBeenCalledWith(prepared, [
        { type: "text", text: 'both\n<vfile path="/tmp/att/spec.pdf" name="spec.pdf" size="5" />' },
        { type: "image", mediaType: "image/png", data: "iVBORw0KGgo=" },
      ], undefined, expect.any(Function));
    });

    it("inlines a mislabeled image with the media type its bytes actually are", async () => {
      // `File.type` comes from the extension; a JPEG renamed to .png would be
      // rejected by the API under image/png. The bytes win.
      await renderFirstSend();
      const jpegAsPng = { type: "file" as const, filename: "shot.png", mediaType: "image/png", url: "data:image/png;base64,/9j/4AAQ" };

      await act(async () => {
        await promptState.submit!({ text: "look", files: [jpegAsPng] });
      });

      expect(uploadAttachment).not.toHaveBeenCalled();
      // No upload needed → no prepare; single-shot start with the image part.
      expect(startConversation).toHaveBeenCalledWith(
        [{ type: "text", text: "look" }, { type: "image", mediaType: "image/jpeg", data: "/9j/4AAQ" }],
        "edit", null, undefined, expect.any(Function), "claude-code",
      );
    });

    it("sends an image over the inline size limit as a file", async () => {
      // A real PNG header followed by enough payload to exceed 5 MB raw. The
      // API would refuse it inline; as a file the agent can still Read it.
      await renderFirstSend();
      const rawBytes = 5 * 1024 * 1024 + 3;
      const head = "iVBORw0KGgo="; // 8-byte PNG signature (with padding)
      const body = "A".repeat(Math.ceil((rawBytes - 8) / 3) * 4);
      const big = { type: "file" as const, filename: "huge.png", mediaType: "image/png", url: `data:image/png;base64,${head.slice(0, -1)}${body}` };
      uploadAttachment.mockResolvedValueOnce({ path: "/tmp/att/huge.png", name: "huge.png", size: rawBytes, mediaType: "image/png" });

      await act(async () => {
        await promptState.submit!({ text: "big", files: [big] });
      });

      expect(uploadAttachment).toHaveBeenCalledTimes(1);
      expect(uploadAttachment.mock.calls[0][0].name).toBe("huge.png");
      expect(activateConversation).toHaveBeenCalledWith(prepared, `big\n<vfile path="/tmp/att/huge.png" name="huge.png" size="${rawBytes}" />`, undefined, expect.any(Function));
    });

    it("caps attachments at the server limit at pick time and names the refused files", async () => {
      await renderFirstSend();
      expect(promptState.maxFileSize).toBe(20 * 1024 * 1024);

      await act(async () => {
        promptState.onError!({ code: "max_file_size", message: "…", files: [new File(["x"], "huge.zip")] });
      });

      expect(toast.error).toHaveBeenCalledWith(
        "Files must be 20MB or smaller",
        expect.objectContaining({ description: "Not attached: huge.zip" }),
      );
    });

    it("sends a file claiming to be an image but with unknown bytes as a file", async () => {
      await renderFirstSend();
      const fake = { type: "file" as const, filename: "fake.png", mediaType: "image/png", url: "data:image/png;base64,aGVsbG8gd29ybGQ=" };
      uploadAttachment.mockResolvedValueOnce({ path: "/tmp/att/fake.png", name: "fake.png", size: 11, mediaType: "image/png" });

      await act(async () => {
        await promptState.submit!({ text: "hm", files: [fake] });
      });

      expect(uploadAttachment).toHaveBeenCalledWith(
        { name: "fake.png", mediaType: "image/png", contentBase64: "aGVsbG8gd29ybGQ=" },
        "s-new",
        expect.any(Function),
      );
      expect(activateConversation).toHaveBeenCalledWith(prepared, 'hm\n<vfile path="/tmp/att/fake.png" name="fake.png" size="11" />', undefined, expect.any(Function));
    });

    it("sends an image type the model cannot see (SVG) as a file, not inline", async () => {
      await renderFirstSend();
      const svg = { type: "file" as const, filename: "logo.svg", mediaType: "image/svg+xml", url: "data:image/svg+xml;base64,PHN2Zz4=" };
      uploadAttachment.mockResolvedValueOnce({ path: "/tmp/att/logo.svg", name: "logo.svg", size: 5, mediaType: "image/svg+xml" });

      await act(async () => {
        await promptState.submit!({ text: "use this", files: [svg] });
      });

      expect(uploadAttachment).toHaveBeenCalledWith(
        { name: "logo.svg", mediaType: "image/svg+xml", contentBase64: "PHN2Zz4=" },
        "s-new",
        expect.any(Function),
      );
      // No image part: the instruction is plain text carrying the marker.
      expect(activateConversation).toHaveBeenCalledWith(
        prepared,
        'use this\n<vfile path="/tmp/att/logo.svg" name="logo.svg" size="5" />',
        undefined, expect.any(Function),
      );
    });

    it("cancels the prepared identity when an attachment upload fails", async () => {
      await renderFirstSend();
      uploadAttachment.mockRejectedValue(new Error("The remote worker is too old to receive file attachments. Update it and reconnect."));

      // Rejecting (rather than resolving) is what keeps the attachment in the
      // composer: PromptInput only clears its files when onSubmit resolves.
      await act(async () => {
        await expect(promptState.submit!({ text: "read this", files: [pdf] })).rejects.toThrow(/too old/);
      });

      expect(cancelPreparedConversation).toHaveBeenCalledWith(prepared);
      expect(activateConversation).not.toHaveBeenCalled();
      expect(startConversation).not.toHaveBeenCalled();
      expect(draftState.set).toHaveBeenLastCalledWith("read this");
    });

    it("fails instead of silently dropping an attachment that never became a data URL", async () => {
      await renderFirstSend();

      await act(async () => {
        await expect(
          promptState.submit!({ text: "read this", files: [{ ...pdf, url: "blob:http://x/1" }] }),
        ).rejects.toThrow(/Could not read spec.pdf/);
      });

      expect(uploadAttachment).not.toHaveBeenCalled();
      // Reading the bytes comes before anything else, so no identity was ever
      // prepared and there is nothing to discard.
      expect(prepareConversation).not.toHaveBeenCalled();
      expect(activateConversation).not.toHaveBeenCalled();
    });
  });

  describe("reviewer startup placeholders", () => {
    const showReviewer = async (messages: unknown[], runStatus: "preparing" | "failed") => {
      hookState.session = { id: "reviewer" };
      hookState.status = "running";
      hookState.messages = messages;
      if (runStatus === "preparing") {
        reviewerRunState.value = makeRun("preparing");
      } else {
        hookState.workflowRunUpdate = makeRun("failed");
      }
      await render("pA", "featA");
    };

    it("shows Preparing review while the reviewer has no messages", async () => {
      await showReviewer([], "preparing");

      expect(container.textContent).toContain("Preparing review…");
    });

    it("keeps Preparing review visible alongside Codex startup diagnostics", async () => {
      await showReviewer([
        { type: "system", content: 'MCP server "github" failed to start.', timestamp: 1 },
        { type: "error", message: "Sandbox initialization degraded.", timestamp: 2 },
      ], "preparing");

      expect(container.textContent).toContain("Preparing review…");
      expect(q(container, "message-0")?.textContent).toContain("MCP server");
      expect(q(container, "message-1")?.textContent).toContain("Sandbox initialization degraded");
    });

    it("shows the conversation once the workflow review prompt arrives", async () => {
      await showReviewer([
        { type: "user", content: "Review this change", origin: "workflow", timestamp: 1 },
      ], "preparing");

      expect(container.textContent).not.toContain("Preparing review…");
      expect(q(container, "message-0")?.textContent).toBe("Review this change");
    });

    it("does not hide a user-typed message behind Preparing review", async () => {
      await showReviewer([
        { type: "system", content: "MCP connection failed", timestamp: 1 },
        { type: "user", content: "What are you reviewing?", timestamp: 2 },
      ], "preparing");

      expect(container.textContent).not.toContain("Preparing review…");
      expect(q(container, "message-1")?.textContent).toBe("What are you reviewing?");
    });

    it("shows review setup failure alongside startup diagnostics", async () => {
      await showReviewer([
        { type: "system", content: 'MCP server "github" failed to start.', timestamp: 1 },
      ], "failed");

      expect(container.textContent).toContain("Review setup failed");
      expect(container.textContent).toContain("distillation failed");
      expect(q(container, "message-0")?.textContent).toContain("MCP server");
    });

    it("does not permanently hide user content after review setup fails", async () => {
      await showReviewer([
        { type: "user", content: "Manual reviewer question", timestamp: 1 },
        { type: "assistant", content: "Manual reviewer answer", timestamp: 2 },
      ], "failed");

      expect(container.textContent).not.toContain("Review setup failed");
      expect(q(container, "message-0")?.textContent).toBe("Manual reviewer question");
      expect(q(container, "message-1")?.textContent).toBe("Manual reviewer answer");
    });
  });
});
