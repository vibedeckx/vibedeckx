import fastifyWebsocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import WebSocket from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventBus, type GlobalEvent } from "./event-bus.js";
import { connectPersistentRemoteWs } from "./remote-agent-sessions.js";
import { RemotePatchCache } from "./remote-patch-cache.js";
import websocketRoutes from "./routes/websocket-routes.js";
import type { VirtualWsAdapter } from "./virtual-ws-adapter.js";

const entry = (index: number, text: string, type = "assistant") => JSON.stringify({
  JsonPatch: [{ op: "add", path: `/entries/${index}`, value: { type: "ENTRY", content: { type, content: text } } }],
});
const status = (value: string) => JSON.stringify({
  JsonPatch: [{ op: "replace", path: "/status", value: { type: "STATUS", content: value } }],
});
const tasks = (list: unknown[]) => JSON.stringify({ backgroundTasks: { tasks: list } });
const sync = (epoch: number, reset = false) => JSON.stringify({ HistorySync: { historyEpoch: epoch, reset } });
const ready = (epoch: number) => JSON.stringify({ Ready: true, historyEpoch: epoch });

describe("transcript eviction", () => {
  afterEach(() => { vi.useRealTimers(); });

  /** Sessions a, b, c of 100 characters each, viewed in that order. */
  const threeSessions = (maxChars: number) => {
    vi.useFakeTimers();
    const cache = new RemotePatchCache(maxChars);
    for (const id of ["a", "b", "c"]) {
      cache.appendMessage(id, "x".repeat(100), false);
      vi.advanceTimersByTime(1000);
    }
    return cache;
  };
  const evicted = (cache: RemotePatchCache) => ["a", "b", "c"].filter((id) => cache.get(id)!.history === "evicted");

  it("evicts nothing while the total fits", () => {
    const cache = threeSessions(300);
    cache.evictOverLimit();
    expect(evicted(cache)).toEqual([]);
  });

  it("evicts the least recently viewed first, and only as many as needed", () => {
    const cache = threeSessions(200);
    const viewer = {} as never;
    cache.addSubscriber("a", viewer);
    cache.removeSubscriber("a", viewer);

    cache.evictOverLimit();

    expect(evicted(cache)).toEqual(["b"]);
    expect(cache.stats()).toMatchObject({ approx_bytes: 200, evicted_sessions: 1, evictions: 1, max_approx_bytes: 200 });
  });

  it("never evicts a session in use, even if that leaves the total over the limit", () => {
    const cache = threeSessions(0);
    cache.addSubscriber("a", {} as never);
    cache.setSessionStatus("b", "running");
    cache.setBackgroundTasks("c", tasks([{ id: "t" }]));
    cache.evictOverLimit();
    expect(evicted(cache)).toEqual([]);

    cache.setSessionStatus("b", "stopped");
    cache.setBackgroundTasks("c", tasks([]));
    cache.evictOverLimit();
    expect(evicted(cache)).toEqual(["b", "c"]);
  });

  it("does not evict a transcript a reconnect is comparing", () => {
    const cache = threeSessions(0);
    cache.setSyncing("a", true);
    cache.evictOverLimit();
    expect(evicted(cache)).toEqual(["b", "c"]);
  });

  it("keeps the indices current without keeping the frames", () => {
    const cache = new RemotePatchCache(0);
    cache.appendMessage("a", entry(0, "old"), true);
    cache.setHistoryEpoch("a", 3);
    cache.evictOverLimit();

    cache.appendMessage("a", entry(1, "new"), true);
    cache.appendMessage("a", entry(2, "", "turn_end"), true);

    expect(cache.get("a")).toMatchObject({
      messages: [], approxBytes: 0, historyEpoch: 3, latestEntryIndex: 2, lastTurnEndEntryIndex: 2,
    });
  });

  it("sweeps on its own once started, until shutdown", () => {
    const cache = threeSessions(100);
    cache.startEvictionSweep();
    vi.advanceTimersByTime(10_000);
    expect(evicted(cache)).toEqual(["a", "b"]);
    cache.shutdown();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("opening an evicted session", () => {
  const sessionId = "remote-server-1-project-1-worker-session";
  const remoteInfo = { remoteServerId: "server-1", remoteSessionId: "worker-session", branch: "dev" };
  const streamPath = "/api/agent-sessions/worker-session/stream";

  let app: FastifyInstance;
  let cache: RemotePatchCache;
  let channels: Array<{ path: string; adapter: VirtualWsAdapter }>;
  let events: GlobalEvent[];
  let sockets: WebSocket[];
  let eventBus: EventBus;
  let reverse: Record<string, unknown>;
  const updateActivity = vi.fn(async (): Promise<boolean> => true);

  beforeEach(async () => {
    channels = [];
    events = [];
    sockets = [];
    cache = new RemotePatchCache(0);
    eventBus = new EventBus();
    eventBus.subscribe((event) => events.push(event));
    let nextAdapter: VirtualWsAdapter;
    reverse = {
      isConnected: () => true,
      setStatusChangeHandler: vi.fn(),
      setChannelAdapter: (_s: string, _c: string, adapter: VirtualWsAdapter) => { nextAdapter = adapter; },
      openVirtualChannel: (_s: string, _c: string, path: string) => { channels.push({ path, adapter: nextAdapter }); },
      sendChannelData: vi.fn(),
      closeChannel: vi.fn(),
    };

    app = Fastify({ logger: false });
    app.decorate("authEnabled", false);
    app.decorate("storage", {
      remoteServers: { getById: async () => ({ id: "server-1" }) },
      searchCache: { updateRemoteSessionActivity: updateActivity },
    } as never);
    app.decorate("eventBus", eventBus as never);
    app.decorate("agentSessionManager", { emitBranchActivityIfChanged: vi.fn() } as never);
    app.decorate("reverseConnectManager", reverse as never);
    app.decorate("remoteSessionMap", new Map([[sessionId, remoteInfo]]) as never);
    app.decorate("remotePatchCache", cache);
    app.decorate("remoteExecutorMap", new Map());
    await app.register(fastifyWebsocket);
    await app.register(websocketRoutes);
    await app.listen({ host: "127.0.0.1", port: 0 });

    // A finished turn, streamed once and then evicted. Its channel stays open.
    connectPersistentRemoteWs(sessionId, remoteInfo, cache, reverse as never, eventBus, undefined, app.storage);
    const live = channels[0].adapter;
    for (const frame of [
      sync(1), entry(0, "question", "user"), entry(1, "answer"), entry(2, "", "turn_end"), ready(1), status("stopped"),
    ]) live.deliverMessage(frame);
    // Status frames may be handled asynchronously.
    await vi.waitFor(() => expect(cache.get(sessionId)!.sessionStatus).toBe("stopped"));
    cache.evictOverLimit();
    expect(cache.get(sessionId)!.history).toBe("evicted");
  });

  afterEach(async () => {
    for (const socket of sockets) socket.terminate();
    cache.shutdown();
    await app.close();
  });

  const open = async (query = "") => {
    const socket = new WebSocket(`${app.listeningOrigin.replace("http", "ws")}/api/agent-sessions/${sessionId}/stream${query}`);
    sockets.push(socket);
    const frames: string[] = [];
    socket.on("message", (data) => frames.push(data.toString()));
    await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    return { socket, frames };
  };
  const refillChannel = async () => {
    await vi.waitFor(() => expect(channels).toHaveLength(2));
    expect(channels[1].path).toBe(streamPath);
    return channels[1].adapter;
  };
  /** The transcript a browser ends up with, applying frames the way it does. */
  const transcript = (frames: string[]) => {
    const entries: string[] = [];
    for (const raw of frames) {
      for (const op of (JSON.parse(raw) as { JsonPatch?: Array<{ path: string; value: { content: { content: string } } }> }).JsonPatch ?? []) {
        const match = op.path.match(/^\/entries\/(\d+)$/);
        if (match) entries[Number(match[1])] = op.value.content.content;
      }
    }
    return entries;
  };
  const isReady = (frames: string[]) => frames.some((f) => "Ready" in JSON.parse(f));

  it("reads the whole history back and keeps the live channel", async () => {
    const { frames } = await open();
    const refill = await refillChannel();
    for (const frame of [sync(1), entry(0, "question", "user"), entry(1, "answer"), entry(2, "", "turn_end")]) refill.deliverMessage(frame);
    expect(isReady(frames)).toBe(false);
    refill.deliverMessage(ready(1));

    await vi.waitFor(() => expect(isReady(frames)).toBe(true));
    expect(transcript(frames)).toEqual(["question", "answer", ""]);
    expect(frames).toContain(status("stopped"));
    expect(refill.readyState).toBe(3);
    expect(channels[0].adapter.readyState).toBe(1);
    expect(cache.get(sessionId)).toMatchObject({ history: "present", coverage: { epoch: 1, start: 0 } });
    expect(cache.stats()).toMatchObject({ evictions: 1, reopened_after_eviction: 1, evicted_sessions: 0 });

    channels[0].adapter.deliverMessage(entry(3, "live"));
    await vi.waitFor(() => expect(transcript(frames)[3]).toBe("live"));
  });

  it("neither loses nor repeats a turn that finishes during the read", async () => {
    const { frames } = await open();
    const refill = await refillChannel();
    const live = channels[0].adapter;
    const completed = JSON.stringify({ taskCompleted: { turnEndEntryIndex: 4 } });

    // The worker sends both channels everything from the subscription on. The
    // replay snapshot here already holds the newest text of entry 3.
    live.deliverMessage(entry(3, "wor"));
    refill.deliverMessage(sync(1));
    for (const frame of [entry(0, "question", "user"), entry(1, "answer"), entry(2, "", "turn_end"), entry(3, "work")]) refill.deliverMessage(frame);
    live.deliverMessage(entry(3, "work done"));
    live.deliverMessage(entry(4, "", "turn_end"));
    live.deliverMessage(completed);
    refill.deliverMessage(completed);
    refill.deliverMessage(ready(1));

    await vi.waitFor(() => expect(isReady(frames)).toBe(true));
    expect(transcript(frames)).toEqual(["question", "answer", "", "work done", ""]);
    expect(frames.filter((f) => f === completed)).toHaveLength(1);
    expect(events.filter((e) => e.type === "session:taskCompleted")).toHaveLength(1);
  });

  it("serves two viewers from one read, each from its own cursor", async () => {
    const first = await open();
    const refill = await refillChannel();
    const second = await open("?after=2&epoch=1");
    await vi.waitFor(() => expect(cache.get(sessionId)!.refill!.waiters).toHaveLength(2));
    for (const frame of [sync(1), entry(0, "question", "user"), entry(1, "answer"), entry(2, "", "turn_end"), ready(1)]) refill.deliverMessage(frame);

    await vi.waitFor(() => expect(isReady(first.frames) && isReady(second.frames)).toBe(true));
    expect(transcript(first.frames)).toHaveLength(3);
    expect(transcript(second.frames)).toHaveLength(0);
    expect(channels).toHaveLength(2);
  });

  it("does not register a browser that left during the read", async () => {
    const { socket } = await open();
    const refill = await refillChannel();
    socket.close();
    await vi.waitFor(() => expect(app.websocketServer.clients.size).toBe(0));
    for (const frame of [sync(1), entry(0, "question", "user"), ready(1)]) refill.deliverMessage(frame);
    expect(cache.get(sessionId)!.subscribers.size).toBe(0);
  });

  it("drops the read when the session restarts under it", async () => {
    const { frames } = await open();
    const refill = await refillChannel();
    refill.deliverMessage(sync(1));
    refill.deliverMessage(entry(0, "question", "user"));
    channels[0].adapter.deliverMessage(sync(2, true));
    channels[0].adapter.deliverMessage(entry(0, "fresh start", "user"));

    await vi.waitFor(() => expect(transcript(frames)).toEqual(["fresh start"]));
    expect(isReady(frames)).toBe(true);
    expect(refill.readyState).toBe(3);
    expect(cache.get(sessionId)).toMatchObject({ history: "present", historyEpoch: 2, coverage: { epoch: 2, start: 0 } });
  });

  it("falls back to a cold connection when the read fails", async () => {
    const { frames } = await open();
    const refill = await refillChannel();
    refill.deliverMessage(sync(1));
    refill.deliverMessage(entry(0, "question", "user"));
    refill.deliverClose(1011);

    await vi.waitFor(() => expect(channels).toHaveLength(3), { timeout: 5000 });
    expect(channels[2].path).toBe(streamPath);
    for (const frame of [sync(1), entry(0, "question", "user"), entry(1, "answer"), ready(1)]) channels[2].adapter.deliverMessage(frame);
    await vi.waitFor(() => expect(isReady(frames)).toBe(true));
    expect(transcript(frames)).toEqual(["question", "answer"]);
  });

  it("asks for the whole history after a failed read, whatever the retired connection still had queued", async () => {
    let releaseWrite!: () => void;
    updateActivity.mockImplementationOnce(() => new Promise((resolve) => { releaseWrite = () => resolve(true); }));
    const live = channels[0].adapter;
    const { frames } = await open();
    const refill = await refillChannel();
    // Writing the status holds up the frame behind it.
    live.deliverMessage(status("stopped"));
    live.deliverMessage(entry(3, "", "turn_end"));

    refill.deliverClose(1011);
    await vi.waitFor(() => expect(cache.get(sessionId)!.subscribers.size).toBe(1));
    releaseWrite();
    await vi.waitFor(() => expect(cache.get(sessionId)!.latestEntryIndex).toBe(3));

    await vi.waitFor(() => expect(channels).toHaveLength(3), { timeout: 5000 });
    expect(channels[2].path).toBe(streamPath);
    for (const frame of [sync(1), entry(0, "question", "user"), entry(1, "answer"), entry(2, "", "turn_end"), entry(3, "", "turn_end"), ready(1)]) {
      channels[2].adapter.deliverMessage(frame);
    }
    await vi.waitFor(() => expect(isReady(frames)).toBe(true));
    expect(transcript(frames)).toEqual(["question", "answer", "", ""]);
    expect(cache.get(sessionId)!.coverage).toEqual({ epoch: 1, start: 0 });
  });

  it("turns away waiting browsers when the session is deleted, without bringing it back", async () => {
    const first = await open();
    const refill = await refillChannel();
    const second = await open();
    await vi.waitFor(() => expect(cache.get(sessionId)!.refill!.waiters).toHaveLength(2));
    const closed = [first, second].map(({ socket }) => new Promise((resolve) => socket.once("close", resolve)));

    cache.delete(sessionId);

    await Promise.all(closed);
    for (const { frames } of [first, second]) expect(frames).toContain(JSON.stringify({ error: "Session not found" }));
    expect(refill.readyState).toBe(3);
    expect(cache.get(sessionId)).toBeUndefined();
    expect(channels).toHaveLength(2);
  });

  it("while nobody looks: a reconnect asks only for what is new and still announces a finished turn", async () => {
    channels[0].adapter.deliverClose(1001);
    await vi.waitFor(() => expect(channels).toHaveLength(2), { timeout: 5000 });
    expect(channels[1].path).toBe(`${streamPath}?after=2&epoch=1`);

    for (const frame of [sync(1), entry(3, "more"), ready(1)]) channels[1].adapter.deliverMessage(frame);
    channels[1].adapter.deliverMessage(JSON.stringify({ taskCompleted: { turnEndEntryIndex: 4 } }));
    await vi.waitFor(() => expect(events.filter((e) => e.type === "session:taskCompleted")).toHaveLength(1));
    expect(cache.get(sessionId)).toMatchObject({ history: "evicted", messages: [], latestEntryIndex: 3 });
  });
});
