import fastifyWebsocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";

import websocketRoutes from "./websocket-routes.js";

/**
 * Several pages can watch one PTY. The page that resizes drives the size and
 * every other page is told to follow it (`pty_size` frames), across both the
 * multiplexed and the single-process endpoint.
 */
describe("shared PTY size across pages", () => {
  let app: FastifyInstance | undefined;
  const sockets: WebSocket[] = [];
  const handleInput = vi.fn();

  async function build() {
    const instance = Fastify({ logger: false });
    instance.decorate("authEnabled", false);
    instance.decorate("storage", {} as never);
    instance.decorate("processManager", {
      isPtyProcess: () => true,
      getLogs: () => [{ type: "pty", data: "$ " }],
      isRunning: () => true,
      subscribe: () => () => {},
      handleInput,
    } as never);
    instance.decorate("reverseConnectManager", { setStatusChangeHandler: vi.fn() } as never);
    instance.decorate("remoteSessionMap", new Map());
    instance.decorate("remotePatchCache", {} as never);
    instance.decorate("remoteExecutorMap", new Map());
    await instance.register(fastifyWebsocket);
    await instance.register(websocketRoutes);
    await instance.listen({ host: "127.0.0.1", port: 0 });
    return instance;
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

  async function open(path: string) {
    const socket = new WebSocket(`${app!.listeningOrigin.replace("http", "ws")}${path}`);
    sockets.push(socket);
    const frames: Array<Record<string, unknown>> = [];
    socket.on("message", (raw: WebSocket.RawData) =>
      frames.push(JSON.parse(raw.toString()) as Record<string, unknown>));
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    await settle();
    return { socket, frames, sizes: () => frames.filter((f) => f.type === "pty_size") };
  }

  const mux = async () => {
    const page = await open("/api/executor-logs/stream?projectId=proj1");
    page.socket.send(JSON.stringify({ type: "subscribe", processId: "p1" }));
    await settle();
    return page;
  };

  afterEach(async () => {
    for (const socket of sockets) socket.close();
    sockets.length = 0;
    handleInput.mockReset();
    await app?.close();
    app = undefined;
  });

  it("makes the resizing page the driver and tells the others to follow", async () => {
    app = await build();
    const a = await mux();
    const b = await mux();
    expect(a.sizes()).toEqual([]);

    a.socket.send(JSON.stringify({ type: "resize", processId: "p1", cols: 150, rows: 47, claim: true }));
    await settle();
    expect(handleInput).toHaveBeenCalledWith("p1", { type: "resize", cols: 150, rows: 47, claim: true });
    expect(a.sizes().at(-1)).toMatchObject({ processId: "p1", cols: 150, rows: 47, owner: "you" });
    expect(b.sizes().at(-1)).toMatchObject({ processId: "p1", cols: 150, rows: 47, owner: "other" });

    b.socket.send(JSON.stringify({ type: "resize", processId: "p1", cols: 100, rows: 30, claim: true }));
    await settle();
    expect(a.sizes().at(-1)).toMatchObject({ cols: 100, rows: 30, owner: "other" });
    expect(b.sizes().at(-1)).toMatchObject({ cols: 100, rows: 30, owner: "you" });
  });

  it("sends a late page the current size before the history it renders", async () => {
    app = await build();
    const a = await mux();
    a.socket.send(JSON.stringify({ type: "resize", processId: "p1", cols: 120, rows: 40 }));
    await settle();

    const b = await mux();
    expect(b.frames.map((f) => f.type)).toEqual(["pty_size", "init", "pty", "history_end"]);
    expect(b.frames[0]).toMatchObject({ cols: 120, rows: 40, owner: "other" });
  });

  it("releases the size when the driver unsubscribes", async () => {
    app = await build();
    const a = await mux();
    const b = await mux();
    a.socket.send(JSON.stringify({ type: "resize", processId: "p1", cols: 120, rows: 40 }));
    await settle();

    a.socket.send(JSON.stringify({ type: "unsubscribe", processId: "p1" }));
    await settle();
    expect(b.sizes().at(-1)).toMatchObject({ cols: 120, rows: 40, owner: null });
  });

  it("shares one size between the mux and the single-process endpoint", async () => {
    app = await build();
    const a = await mux();
    const legacy = await open("/api/executor-processes/p1/logs");

    legacy.socket.send(JSON.stringify({ type: "resize", cols: 90, rows: 20, claim: true }));
    await settle();
    expect(legacy.sizes().at(-1)).toEqual({ type: "pty_size", cols: 90, rows: 20, owner: "you", answers: true });
    expect(a.sizes().at(-1)).toMatchObject({ processId: "p1", cols: 90, rows: 20, owner: "other" });

    legacy.socket.close();
    await settle();
    expect(a.sizes().at(-1)).toMatchObject({ cols: 90, rows: 20, owner: null });
  });

  it("never forwards a resize it rejects", async () => {
    app = await build();
    const a = await mux();
    const stale = await open("/api/executor-processes/p1/logs");
    a.socket.send(JSON.stringify({ type: "resize", processId: "p1", cols: 181, rows: 30, claim: true }));
    await settle();
    handleInput.mockClear();

    // An old UI behind a hidden Terminal tab: plain resize, nonsense size.
    stale.socket.send(JSON.stringify({ type: "resize", cols: 11, rows: 6 }));
    // A plain resize from a page that does not drive.
    stale.socket.send(JSON.stringify({ type: "resize", cols: 90, rows: 30 }));
    await settle();
    expect(handleInput).not.toHaveBeenCalled();
    expect(a.sizes().at(-1)).toMatchObject({ cols: 181, rows: 30, owner: "you" });
  });
});
