// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useLayoutEffect } from "react";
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

import { api, authFetch } from "@/lib/api";
import { useChatSession } from "./use-chat-session";
import { clearChatStreamCaches } from "./chat-stream";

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
  closeCalls: Array<{ code?: number; reason?: string }> = [];

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  close(code?: number, reason?: string) {
    this.closeCalls.push({ code, reason });
    this.readyState = FakeWebSocket.CLOSED;
  }

  send() {}

  /** Server-side helpers. */
  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
  /** Server drops the connection: the client sees a real close event. */
  serverClose(code = 1006) {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code } as CloseEvent);
  }
  frame(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent);
  }
  replay(contents: string[]) {
    this.frame({
      JsonPatch: contents.map((content, i) => ({
        op: "add",
        path: `/entries/${i}`,
        value: { type: "ENTRY", content: { type: "assistant", content, timestamp: i } },
      })),
    });
    this.frame({ JsonPatch: [{ op: "replace", path: "/status", value: { type: "STATUS", content: "stopped" } }] });
    this.frame({ Ready: true });
  }
}

vi.stubGlobal("WebSocket", FakeWebSocket);

type HookApi = ReturnType<typeof useChatSession>;
/**
 * Every COMMITTED render's hook output, in order — lets a test assert on the
 * first paint. Recorded from a layout effect, not during render: a workspace
 * switch legitimately triggers a setState-during-render whose output React
 * discards before commit, and the user never sees it.
 */
let renders: HookApi[] = [];
let root: Root | null = null;

function Probe({ branch }: { branch: string }) {
  const hook = useChatSession("p1", branch);
  useLayoutEffect(() => { renders.push(hook); });
  return null;
}

async function render(branch: string): Promise<void> {
  await act(async () => {
    root!.render(<Probe branch={branch} />);
    await vi.advanceTimersByTimeAsync(0);
  });
}

const latest = () => renders[renders.length - 1];

/** Server-side listening flag per session id — what create-or-get reports back. */
let serverListening: Record<string, boolean> = {};

beforeEach(() => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  renders = [];
  serverListening = {};
  clearChatStreamCaches();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (_url, init) => {
    const branch = JSON.parse(String(init?.body ?? "{}")).branch as string;
    const id = `chat-${branch}`;
    return {
      ok: true,
      json: async () => ({
        session: { id, projectId: "p1", branch, status: "stopped", eventListeningEnabled: serverListening[id] ?? false },
        messages: [],
      }),
    } as unknown as Response;
  });
  vi.spyOn(api, "setChatEventListening").mockImplementation(async (sessionId, enabled) => {
    serverListening[sessionId] = enabled;
    return true;
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  vi.useRealTimers();
});

describe("Main Chat workspace switch", () => {
  it("opens exactly one socket per workspace and closes the old one on switch", async () => {
    await render("main");
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0].url).toBe("ws://test/api/chat-sessions/chat-main/stream");

    await render("dev");
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.instances[0].closeCalls).toEqual([{ code: 1000, reason: "branch-switch" }]);
    expect(FakeWebSocket.instances[1].url).toBe("ws://test/api/chat-sessions/chat-dev/stream");
    // One create-or-get per workspace, no retries or cascades.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never shows the previous workspace's transcript after a switch", async () => {
    await render("main");
    await act(async () => { FakeWebSocket.instances[0].open(); FakeWebSocket.instances[0].replay(["from main"]); });
    expect(latest().messages.map((m) => "content" in m && m.content)).toEqual(["from main"]);

    renders = [];
    await render("dev");
    // Every render since the switch belongs to `dev`: empty until its replay.
    for (const r of renders) expect(r.messages).toEqual([]);
    // …and `dev` is already initialized from its create-or-get response (an
    // empty transcript), so the empty state shows before any socket frame.
    expect(FakeWebSocket.instances[1].readyState).toBe(FakeWebSocket.CONNECTING);
    expect(latest().isInitialized).toBe(true);
  });

  it("shows the empty state for a first visit as soon as create-or-get returns", async () => {
    // Before the response: loading, not initialized.
    let resolveCreate: (r: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveCreate = resolve; }));
    await render("main");
    expect(latest().isLoading).toBe(true);
    expect(latest().isInitialized).toBe(false);

    await act(async () => {
      resolveCreate({
        ok: true,
        json: async () => ({ session: { id: "chat-main", projectId: "p1", branch: "main", status: "stopped" }, messages: [] }),
      } as unknown as Response);
      await vi.advanceTimersByTimeAsync(0);
    });
    // Initialized with an empty transcript while the socket is still connecting.
    expect(latest().isLoading).toBe(false);
    expect(latest().isInitialized).toBe(true);
    expect(latest().messages).toEqual([]);
    expect(FakeWebSocket.instances[0].readyState).toBe(FakeWebSocket.CONNECTING);
  });

  it("shows a revisited empty workspace's empty state on the first render", async () => {
    await render("main");
    await act(async () => { FakeWebSocket.instances[0].open(); FakeWebSocket.instances[0].replay([]); });
    await render("dev");

    renders = [];
    await render("main");
    expect(renders[0].messages).toEqual([]);
    expect(renders[0].isInitialized).toBe(true);

    // A message that arrived while away shows up with the replay.
    const sock = FakeWebSocket.instances[2];
    await act(async () => { sock.open(); sock.replay(["[Executor Event: build finished]"]); });
    expect(latest().messages.map((m) => "content" in m && m.content)).toEqual(["[Executor Event: build finished]"]);
  });

  it("paints a revisited workspace's last transcript on the first render", async () => {
    await render("main");
    await act(async () => { FakeWebSocket.instances[0].open(); FakeWebSocket.instances[0].replay(["from main"]); });
    await render("dev");

    renders = [];
    await render("main");
    // First paint already carries the cached transcript, before any frame.
    expect(renders[0].messages.map((m) => "content" in m && m.content)).toEqual(["from main"]);
    expect(renders[0].session?.id).toBe("chat-main");
    // …and is initialized from it: the composer opens on the first frame.
    expect(renders[0].isInitialized).toBe(true);

    const sock = FakeWebSocket.instances[2];
    expect(sock.url).toBe("ws://test/api/chat-sessions/chat-main/stream");
    await act(async () => { sock.open(); sock.replay(["from main", "newer"]); });
    expect(latest().messages.map((m) => "content" in m && m.content)).toEqual(["from main", "newer"]);
    expect(latest().isInitialized).toBe(true);
    // Session id was cached: the socket URL above came from it, and the
    // revisit's create-or-get is only the non-blocking metadata refresh.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("keeps an unsent draft per workspace across a switch and back", async () => {
    await render("main");
    await act(async () => { latest().setDraft("half-typed in main"); });
    expect(latest().draft).toBe("half-typed in main");

    await render("dev");
    expect(latest().draft).toBe("");
    await act(async () => { latest().setDraft("dev draft"); });

    renders = [];
    await render("main");
    // Restored on the very first committed render, before any network.
    expect(renders[0].draft).toBe("half-typed in main");

    await render("dev");
    expect(latest().draft).toBe("dev draft");
  });

  it("shows the listening flag the server holds after toggling, leaving and returning", async () => {
    await render("main");
    expect(latest().session?.eventListeningEnabled).toBe(false);

    await act(async () => { await latest().setEventListening(true); });
    expect(api.setChatEventListening).toHaveBeenCalledWith("chat-main", true);
    expect(latest().session?.eventListeningEnabled).toBe(true);

    await render("dev");
    expect(latest().session?.eventListeningEnabled).toBe(false);

    renders = [];
    await render("main");
    // The cached row was updated by the toggle: correct from the first paint…
    expect(renders[0].session?.eventListeningEnabled).toBe(true);
    // …and stays so once the background metadata refresh lands.
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(latest().session?.eventListeningEnabled).toBe(true);
  });

  it("adopts a server-side flip of the listening flag on revisit", async () => {
    await render("main");
    await render("dev");
    // e.g. the runExecutor tool auto-enabled listening while we were away.
    serverListening["chat-main"] = true;

    await render("main");
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(latest().session?.eventListeningEnabled).toBe(true);
    // The socket was opened from the cached id immediately, not after the refresh.
    expect(FakeWebSocket.instances[2].url).toBe("ws://test/api/chat-sessions/chat-main/stream");
  });

  it("does not let a slow metadata refresh overwrite a toggle made while it was in flight", async () => {
    await render("main");
    await render("dev");

    // The revisit's metadata refresh is served slowly, from a snapshot taken
    // BEFORE the user toggles (so it says false).
    let resolveRefresh: (r: Response) => void = () => {};
    const slow = new Promise<Response>((resolve) => { resolveRefresh = resolve; });
    fetchMock.mockImplementationOnce(() => slow);
    await render("main");
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await act(async () => { await latest().setEventListening(true); });
    expect(latest().session?.eventListeningEnabled).toBe(true);

    await act(async () => {
      resolveRefresh({
        ok: true,
        json: async () => ({
          session: { id: "chat-main", projectId: "p1", branch: "main", status: "stopped", eventListeningEnabled: false },
          messages: [],
        }),
      } as unknown as Response);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(latest().session?.eventListeningEnabled).toBe(true);

    // The caches were not poisoned either: the next visit starts from true.
    await render("dev");
    renders = [];
    await render("main");
    expect(renders[0].session?.eventListeningEnabled).toBe(true);
  });

  it("re-creates the session at once when the hub restarted and forgot the cached id", async () => {
    await render("main");
    await act(async () => { FakeWebSocket.instances[0].open(); FakeWebSocket.instances[0].replay(["before restart"]); });
    await render("dev");

    // Hub restarts: create-or-get now hands out a new id for main.
    fetchMock.mockImplementation(async (_url, init) => {
      const branch = JSON.parse(String(init?.body ?? "{}")).branch as string;
      return {
        ok: true,
        json: async () => ({
          session: { id: `chat-${branch}-new`, projectId: "p1", branch, status: "stopped", eventListeningEnabled: false },
          messages: [],
        }),
      } as unknown as Response;
    });
    await render("main");
    const stale = FakeWebSocket.instances[2];
    expect(stale.url).toBe("ws://test/api/chat-sessions/chat-main/stream");

    await act(async () => {
      stale.open();
      stale.frame({ error: "Session not found" });
      await vi.advanceTimersByTimeAsync(0);
    });
    // No error shown, no waiting on the short-lived-connection detector: the
    // very next socket targets the fresh session.
    expect(latest().error).toBeNull();
    expect(latest().session?.id).toBe("chat-main-new");
    const fresh = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    expect(fresh.url).toBe("ws://test/api/chat-sessions/chat-main-new/stream");
    await act(async () => { fresh.open(); fresh.replay([]); });
    expect(latest().isConnected).toBe(true);
    expect(latest().messages).toEqual([]);
  });

  it("keeps the composer disabled while the replacement session is being created", async () => {
    await render("main");
    const stale = FakeWebSocket.instances[0];
    await act(async () => { stale.open(); stale.replay(["before restart"]); });
    expect(latest().isInitialized).toBe(true);

    let resolveCreate: (r: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveCreate = resolve; }));
    await act(async () => {
      stale.frame({ error: "Session not found" });
      await vi.advanceTimersByTimeAsync(0);
    });
    // Composer gates on isInitialized: a send now can't silently drop the draft.
    expect(latest().session).toBeNull();
    expect(latest().isInitialized).toBe(false);
    await act(async () => { latest().setDraft("typed during recovery"); });

    await act(async () => {
      resolveCreate({
        ok: true,
        json: async () => ({
          session: { id: "chat-main-new", projectId: "p1", branch: "main", status: "stopped", eventListeningEnabled: false },
          messages: [],
        }),
      } as unknown as Response);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(latest().session?.id).toBe("chat-main-new");
    expect(latest().isInitialized).toBe(true);
    expect(latest().draft).toBe("typed during recovery");
  });

  it("gives up after two re-creates even when earlier short-lived drops primed the detector", async () => {
    await render("main");
    const last = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1];

    // Two short-lived server drops: one short of the detector's threshold.
    for (let i = 0; i < 2; i++) {
      await act(async () => {
        last().open();
        await vi.advanceTimersByTimeAsync(10);
        last().serverClose();
        await vi.advanceTimersByTimeAsync(60_000);
      });
    }
    const createsBefore = fetchMock.mock.calls.length;

    // Session vanishes three times in a row; each socket is then closed by the server.
    for (let i = 0; i < 3; i++) {
      const sock = last();
      await act(async () => {
        sock.open();
        await vi.advanceTimersByTimeAsync(10);
        sock.frame({ error: "Session not found" });
        sock.serverClose();
        await vi.advanceTimersByTimeAsync(60_000);
      });
    }
    // Exactly two recovery create-or-gets, then the error stays visible.
    expect(fetchMock.mock.calls.length - createsBefore).toBe(2);
    expect(latest().error).toBe("Session not found");
  });

  it("ignores frames from the socket of a workspace the user left", async () => {
    await render("main");
    const stale = FakeWebSocket.instances[0];
    await render("dev");
    await act(async () => { stale.open(); stale.replay(["ghost"]); });
    expect(latest().messages).toEqual([]);
    expect(latest().isConnected).toBe(false);
  });
});
