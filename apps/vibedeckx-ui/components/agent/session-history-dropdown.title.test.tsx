// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { listBranchSessions, globalListeners } = vi.hoisted(() => ({
  listBranchSessions: vi.fn(),
  globalListeners: new Set<(event: Record<string, unknown>) => void>(),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, listBranchSessions };
});

// Stand-in for the shared SSE stream: tests push `session:title` events by hand.
vi.mock("@/hooks/global-event-stream", async () => {
  const { useEffect, useRef } = await import("react");
  return {
    useGlobalEventStream: (listener: (event: Record<string, unknown>) => void) => {
      const ref = useRef(listener);
      useEffect(() => {
        ref.current = listener;
      });
      useEffect(() => {
        const fn = (event: Record<string, unknown>) => ref.current(event);
        globalListeners.add(fn);
        return () => {
          globalListeners.delete(fn);
        };
      }, []);
    },
  };
});

import { SessionHistoryDropdown } from "./session-history-dropdown";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const CREATED = "2026-12-20 02:34:29.923";
const untitled = (id: string) => ({
  id,
  title: null,
  status: "running",
  created_at: CREATED,
  updated_at: CREATED,
  entry_count: 1,
  favorited_at: null,
});
const titled = (id: string, title: string) => ({ ...untitled(id), title });

type Props = {
  pendingTitleSessionId?: string | null;
  aiTitleOverride?: { sessionId: string; title: string; at?: number } | null;
  refreshKey?: number;
};

const render = async (props: Props = {}) => {
  await act(async () => {
    root.render(
      <SessionHistoryDropdown
        projectId="p1"
        branch="dev1"
        currentSessionId="s1"
        pendingTitleSessionId={props.pendingTitleSessionId ?? null}
        aiTitleOverride={props.aiTitleOverride ?? null}
        refreshKey={props.refreshKey ?? 0}
        onSwitch={() => {}}
      />,
    );
  });
};

const pushTitle = async (sessionId: string, title: string | null) => {
  await act(async () => {
    for (const fn of globalListeners) fn({ type: "session:title", sessionId, title });
  });
};

const triggerText = () => container.querySelector("button span.truncate")?.textContent ?? null;
const isLoading = () => !!container.querySelector('button [role="status"]');
type ListResponse = { sessions: ReturnType<typeof untitled>[] };
function deferredList() {
  let resolve: (value: ListResponse) => void = () => {};
  const promise = new Promise<ListResponse>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const timestampLabel = new Date(CREATED).toLocaleString();

beforeEach(() => {
  listBranchSessions.mockReset();
  globalListeners.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.querySelectorAll("[data-radix-portal]").forEach((node) => node.remove());
  document.body.innerHTML = "";
  container.remove();
  vi.useRealTimers();
});

describe("SessionHistoryDropdown title display", () => {
  it("shows a title pushed over SSE before the session list has landed", async () => {
    // The list request is slow and never resolves within the test.
    listBranchSessions.mockReturnValue(new Promise(() => {}));
    await render({ pendingTitleSessionId: "s1" });
    expect(isLoading()).toBe(true);

    await pushTitle("s1", "查看 FX Agent 的升级方式");
    expect(isLoading()).toBe(false);
    expect(triggerText()).toBe("查看 FX Agent 的升级方式");
  });

  it("recovers when the WS titleUpdated was missed but the global event arrives", async () => {
    // The list was fetched before the title was written; the per-session WS
    // connected too late to receive its one-shot titleUpdated.
    listBranchSessions.mockResolvedValue({ sessions: [untitled("s1")] });
    await render({ pendingTitleSessionId: "s1" });
    expect(isLoading()).toBe(true);

    await pushTitle("s1", "AI title");
    expect(triggerText()).toBe("AI title");
  });

  it("keeps the pushed title when a list requested BEFORE the event lands after it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000);
    listBranchSessions.mockResolvedValueOnce({ sessions: [untitled("s1")] });
    await render({ pendingTitleSessionId: "s1" });

    // A refresh goes out, then the title event arrives while it is in flight.
    const slow = deferredList();
    listBranchSessions.mockReturnValueOnce(slow.promise);
    vi.setSystemTime(2_000);
    await render({ pendingTitleSessionId: "s1", refreshKey: 1 });
    vi.setSystemTime(3_000);
    await pushTitle("s1", "AI title");
    expect(triggerText()).toBe("AI title");

    // The slow response predates the title and still lacks it.
    await act(async () => {
      slow.resolve({ sessions: [untitled("s1")] });
    });
    expect(listBranchSessions).toHaveBeenCalledTimes(2);
    expect(triggerText()).toBe("AI title");
  });

  it("lets a list requested AFTER the event correct a title this window got stale", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000);
    listBranchSessions.mockResolvedValueOnce({ sessions: [untitled("s1")] });
    await render({ aiTitleOverride: { sessionId: "s1", title: "AI title", at: 1_500 } });
    vi.setSystemTime(2_000);
    await pushTitle("s1", "AI title");
    expect(triggerText()).toBe("AI title");

    // Renamed in another window while this one's SSE was down: the event never
    // came. A later refresh carries the new name and must win over both the
    // pushed entry and the WS override.
    vi.setSystemTime(5_000);
    listBranchSessions.mockResolvedValueOnce({ sessions: [titled("s1", "Renamed elsewhere")] });
    await render({ aiTitleOverride: { sessionId: "s1", title: "AI title", at: 1_500 }, refreshKey: 1 });
    expect(triggerText()).toBe("Renamed elsewhere");
  });

  it("prefills the rename input with the displayed title, not the stale list row", async () => {
    listBranchSessions.mockResolvedValueOnce({ sessions: [untitled("s1")] });
    await render();
    await pushTitle("s1", "Pushed title");
    // Opening the menu refetches; that request is still in flight.
    listBranchSessions.mockReturnValue(new Promise(() => {}));

    const trigger = container.querySelector("button") as HTMLButtonElement;
    await act(async () => {
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const renameButton = document.body.querySelector(
      'button[aria-label="Rename conversation"]',
    ) as HTMLButtonElement | null;
    expect(renameButton).not.toBeNull();
    await act(async () => {
      renameButton!.click();
    });
    const input = document.body.querySelector("input") as HTMLInputElement | null;
    expect(input?.value).toBe("Pushed title");
  });

  it("shows the WS-delivered title while the list request is still in flight", async () => {
    listBranchSessions.mockReturnValue(new Promise(() => {}));
    await render({ pendingTitleSessionId: null, aiTitleOverride: { sessionId: "s1", title: "WS title" } });
    expect(isLoading()).toBe(false);
    expect(triggerText()).toBe("WS title");
  });

  it("lets a rename made right after the AI title win over the AI title", async () => {
    listBranchSessions.mockResolvedValue({ sessions: [titled("s1", "AI title")] });
    await render({ aiTitleOverride: { sessionId: "s1", title: "AI title" } });
    expect(triggerText()).toBe("AI title");

    // The rename route announces the new title on the global channel.
    await pushTitle("s1", "My name");
    expect(triggerText()).toBe("My name");

    // Clearing it falls back to the timestamp, not to the stale AI override.
    await pushTitle("s1", null);
    expect(triggerText()).toBe(timestampLabel);
  });

  it("ignores titles pushed for other sessions", async () => {
    listBranchSessions.mockResolvedValue({ sessions: [titled("s1", "Mine")] });
    await render();
    await pushTitle("s2", "Someone else");
    expect(triggerText()).toBe("Mine");
  });

  it("refetches the list once when no title arrives on either channel", async () => {
    vi.useFakeTimers();
    listBranchSessions.mockResolvedValueOnce({ sessions: [untitled("s1")] });
    await render({ pendingTitleSessionId: "s1" });
    expect(listBranchSessions).toHaveBeenCalledTimes(1);
    expect(isLoading()).toBe(true);

    listBranchSessions.mockResolvedValueOnce({ sessions: [titled("s1", "Recovered")] });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });
    expect(listBranchSessions).toHaveBeenCalledTimes(2);
    expect(triggerText()).toBe("Recovered");

    // Only once per session.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(listBranchSessions).toHaveBeenCalledTimes(2);
  });

  it("does not schedule the fallback refetch once a title has arrived", async () => {
    vi.useFakeTimers();
    listBranchSessions.mockResolvedValue({ sessions: [untitled("s1")] });
    await render({ pendingTitleSessionId: "s1" });
    await pushTitle("s1", "Fast title");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(listBranchSessions).toHaveBeenCalledTimes(1);
  });
});
