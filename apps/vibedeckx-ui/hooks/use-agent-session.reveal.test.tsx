// @vitest-environment jsdom
//
// Content-search reveal: the target message joins the loaded history in at
// most one `from` request, contiguously, and a superseded or rewritten
// session never gets another history merged into it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    authFetch: vi.fn(),
    getFreshToken: vi.fn().mockResolvedValue("test-token"),
    getWebSocketUrl: vi.fn((path: string) => `ws://test${path}`),
  };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

import { authFetch } from "@/lib/api";
import { useAgentSession } from "./use-agent-session";
import { requestReveal, resetRevealStore } from "@/lib/session-reveal";

const fetchMock = vi.mocked(authFetch);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  readyState = FakeWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  constructor(readonly url: string) { FakeWebSocket.instances.push(this); }
  close() { this.readyState = FakeWebSocket.CLOSED; }
  send() {}
  open() { this.readyState = FakeWebSocket.OPEN; this.onopen?.(); }
  /** An unexpected drop (1006), which is what schedules a reconnect — a 1000
   *  close is by definition deliberate and deliberately does not. */
  drop() { this.readyState = FakeWebSocket.CLOSED; this.onclose?.({ code: 1006 } as CloseEvent); }
  receive(frame: unknown) { this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent); }
}
vi.stubGlobal("WebSocket", FakeWebSocket);

type HookApi = ReturnType<typeof useAgentSession>;
let latest: HookApi | null = null;
let root: Root | null = null;

function Probe({ sessionId }: { sessionId?: string }) {
  const hook = useAgentSession("p1", "main", undefined, undefined, { sessionId });
  useEffect(() => { latest = hook; });
  return null;
}

async function render(sessionId?: string) {
  if (!root) root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root!.render(<Probe sessionId={sessionId} />); });
}

const text = (content: string) => ({ type: "assistant" as const, content, timestamp: 1 });


function windowResponse(opts: {
  sessionId: string;
  entries: Array<{ entryIndex: number; message: unknown }>;
  historyEpoch?: number;
  status?: string;
}) {
  const indices = opts.entries.map((entry) => entry.entryIndex);
  const lastTurnEnd = [...opts.entries].reverse()
    .find((entry) => (entry.message as { type: string }).type === "turn_end")?.entryIndex ?? null;
  return {
    historyEpoch: opts.historyEpoch ?? 0,
    latestEntryIndex: indices.length > 0 ? Math.max(...indices) : null,
    lastTurnEndEntryIndex: lastTurnEnd,
    entries: opts.entries,
    previousCursor: indices.length > 0 ? Math.min(...indices) : null,
    hasMore: true,
    status: opts.status ?? "stopped",
    session: { id: opts.sessionId, projectId: "p1", branch: "main", status: opts.status ?? "stopped" },
  };
}


const historyCalls = () => fetchMock.mock.calls.map((call) => String(call[0])).filter((url) => url.includes("/history-window"));
const range = (from: number, to: number, epoch = 0) => windowResponse({
  sessionId: "s1",
  historyEpoch: epoch,
  entries: Array.from({ length: to - from + 1 }, (_, offset) => ({ entryIndex: from + offset, message: text(`m${from + offset}`) })),
});

function serve(handler: (url: URL) => unknown) {
  fetchMock.mockImplementation(async (input) => {
    const url = new URL(String(input), "http://test");
    return { ok: true, json: async () => handler(url) } as Response;
  });
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  latest = null;
  fetchMock.mockReset();
  resetRevealStore();
  sessionStorage.clear();
});

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  latest = null;
});

describe("opening a session at a content-search hit", () => {
  it("first open with no cache: one history request, from the target to the end", async () => {
    requestReveal({ sessionId: "s1", entryIndex: 24, query: "q" });
    serve((url) => {
      expect(url.pathname).toContain("/history-window");
      expect(url.searchParams.get("from")).toBe("24");
      expect(url.searchParams.has("before")).toBe(false);
      return range(22, 30);
    });
    await render("s1");
    expect(historyCalls()).toHaveLength(1);
    expect(latest!.messageEntryIndices).toEqual([22, 23, 24, 25, 26, 27, 28, 29, 30]);
    // Already loaded: revealEntry needs no request at all.
    await act(async () => { expect(await latest!.revealEntry(24)).toBe("ok"); });
    expect(historyCalls()).toHaveLength(1);
  });

  it("fills the gap to an open session's earliest entry in one request and one merge", async () => {
    serve((url) => (url.searchParams.has("from") ? range(5, 19) : range(20, 30)));
    await render("s1");
    expect(latest!.messageEntryIndices[0]).toBe(20);
    await act(async () => { expect(await latest!.revealEntry(7)).toBe("ok"); });
    const fill = new URL(historyCalls().at(-1)!, "http://test");
    expect(fill.searchParams.get("from")).toBe("7");
    expect(fill.searchParams.get("before")).toBe("20");
    expect(historyCalls()).toHaveLength(2);
    // Contiguous, no holes, Load earlier continues from the new head.
    expect(latest!.messageEntryIndices).toEqual(Array.from({ length: 26 }, (_, offset) => 5 + offset));
    expect(latest!.hasEarlierHistory).toBe(true);
  });

  it("is missing when the window does not hold the target (old worker ignores `from`)", async () => {
    serve((url) => (url.searchParams.has("from") ? range(15, 19) : range(20, 30)));
    await render("s1");
    await act(async () => { expect(await latest!.revealEntry(7)).toBe("missing"); });
    expect(latest!.messageEntryIndices[0]).toBe(20);
  });

  it("is missing when the history was rewritten (epoch changed) and merges nothing", async () => {
    serve((url) => (url.searchParams.has("from") ? range(5, 19, 1) : range(20, 30)));
    await render("s1");
    await act(async () => { expect(await latest!.revealEntry(7)).toBe("missing"); });
    expect(latest!.messageEntryIndices[0]).toBe(20);
  });

  it("is cancelled, and merges nothing, when aborted or the session changed meanwhile", async () => {
    let release!: () => void;
    serve((url) => {
      if (!url.searchParams.has("from")) return url.pathname.includes("/s2/") ? { ...range(40, 41), session: { id: "s2", projectId: "p1", branch: "main", status: "stopped" } } : range(20, 30);
      return new Promise((resolve) => { release = () => resolve(range(5, 19)); });
    });
    await render("s1");
    const controller = new AbortController();
    let outcome: Promise<string> | undefined;
    await act(async () => { outcome = latest!.revealEntry(7, { signal: controller.signal }); });
    controller.abort();
    await act(async () => { release(); expect(await outcome).toBe("cancelled"); });
    expect(latest!.messageEntryIndices[0]).toBe(20);

    await act(async () => { outcome = latest!.revealEntry(7); });
    await render("s2");
    await act(async () => { release(); expect(await outcome).toBe("cancelled"); });
    expect(latest!.session?.id).toBe("s2");
    expect(latest!.messageEntryIndices).toEqual([40, 41]);
  });

  it("still opens the session when the reach-back request fails", async () => {
    requestReveal({ sessionId: "s1", entryIndex: 2, query: "q" });
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input), "http://test");
      if (url.searchParams.has("from")) return { ok: false, status: 504, json: async () => ({}) } as Response;
      return { ok: true, json: async () => range(20, 30) } as Response;
    });
    await render("s1");
    expect(latest!.messageEntryIndices[0]).toBe(20);
    expect(latest!.error).toBeNull();
  });
});

