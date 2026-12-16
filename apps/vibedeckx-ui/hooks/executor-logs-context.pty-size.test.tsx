// @vitest-environment jsdom
//
// A page must not resize a shared PTY before the hub has said who drives it:
// a size measured on connect would take the terminal from the page the user
// is working in. `ptySize` stays undefined until the hub answers on the
// current attachment — a pty_size frame, or init with none before it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, getFreshToken: vi.fn().mockResolvedValue(null) };
});

import {
  ExecutorLogsProvider,
  useExecutorLogsStore,
  useExecutorProcessLogs,
  type ExecutorLogsStore,
} from "./executor-logs-context";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROCESS_ID = "remote-server1-p1";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static OPEN = 1;
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = 3; this.onclose?.(); }
  open() { this.readyState = 1; this.onopen?.(); }
  frames() { return this.sent.map((raw) => JSON.parse(raw) as { type: string; processId?: string }); }
  deliver(message: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify({ processId: PROCESS_ID, ...message }) });
  }
}
vi.stubGlobal("WebSocket", FakeWebSocket);

let store: ExecutorLogsStore | null = null;

function StoreProbe() {
  const value = useExecutorLogsStore();
  useEffect(() => { store = value; }, [value]);
  return null;
}

/**
 * Mounting subscribes, unmounting unsubscribes — ExecutorItem calls the logs
 * hook unconditionally, so this models the item itself going away, not the
 * output panel merely collapsing.
 */
function Subscriber() {
  useExecutorProcessLogs(PROCESS_ID);
  return null;
}

let root: Root | null = null;

async function render(subscribed: boolean) {
  const r = root!;
  await act(async () => {
    r.render(
      <ExecutorLogsProvider projectId="proj1">
        <StoreProbe />
        {subscribed ? <Subscriber /> : null}
      </ExecutorLogsProvider>,
    );
  });
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  store = null;
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  const r = root;
  await act(async () => { r?.unmount(); });
  root = null;
  document.body.innerHTML = "";
});

describe("mux pty size state", () => {
  const ptySize = () => store!.getProcessState(PROCESS_ID).ptySize;

  it("is unknown until the hub answers, then follows its frames", async () => {
    await render(true);
    const ws = FakeWebSocket.instances[0];
    await act(async () => { ws.open(); });
    expect(ptySize()).toBeUndefined();

    // Nobody has sized it: init arrives with no pty_size before it.
    await act(async () => { ws.deliver({ type: "init", isPty: true }); });
    expect(ptySize()).toBeNull();

    await act(async () => { ws.deliver({ type: "pty_size", cols: 120, rows: 40, owner: "other", answers: false }); });
    expect(ptySize()).toEqual({ cols: 120, rows: 40, owner: "other", answers: false });
    // A pty_size frame never lands in the log stream.
    expect(store!.getProcessState(PROCESS_ID).logs).toEqual([]);
  });

  it("keeps a size the hub sent ahead of init", async () => {
    await render(true);
    const ws = FakeWebSocket.instances[0];
    await act(async () => { ws.open(); });
    await act(async () => { ws.deliver({ type: "pty_size", cols: 90, rows: 30, owner: "other", answers: false }); });
    await act(async () => { ws.deliver({ type: "init", isPty: true }); });
    expect(ptySize()).toEqual({ cols: 90, rows: 30, owner: "other", answers: false });
  });

  it("forgets who drives when the socket reconnects", async () => {
    vi.useFakeTimers();
    try {
      await render(true);
      const ws = FakeWebSocket.instances[0];
      await act(async () => { ws.open(); });
      await act(async () => { ws.deliver({ type: "pty_size", cols: 90, rows: 30, owner: "you", answers: true }); });
      await act(async () => { ws.close(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      const next = FakeWebSocket.instances[1];
      await act(async () => { next.open(); });
      expect(ptySize()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
