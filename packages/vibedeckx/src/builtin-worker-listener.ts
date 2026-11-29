/**
 * Plain-HTTP loopback door for the built-in worker of a TLS hub.
 *
 * Under `--cert/--key` the hub only speaks HTTPS, and a worker dialing
 * `https://127.0.0.1` can't verify the hub's (public) certificate against that
 * hostname. Rather than loosen TLS verification in the worker — or hand it a
 * CA override that every agent process it spawns would inherit — the hub opens
 * a second, plain-HTTP listener on 127.0.0.1 for its own worker.
 *
 * That listener is not a second copy of the app: it serves exactly what
 * `vibedeckx connect` calls on a hub — the `/api/config` capability probe, the
 * identity preflight and the `/api/reverse-connect` WebSocket, addressed to
 * the door's own loopback Host — and 404s the rest. Each of those is already
 * token-gated or public, so the door adds no route a local process couldn't
 * reach over the HTTPS port. (Under
 * `--client-ca` the built-in worker, and so this door, is not started at all.)
 *
 * Requests that pass are handed to the main server as if they had arrived
 * there (`emit("request")` / `emit("upgrade")`), so they go through the same
 * hooks, router and WebSocket plugin.
 */
import http from "node:http";
import type { Duplex } from "node:stream";

const HTTP_PATHS = new Set(["/api/config", "/api/reverse-connect/identity"]);
const UPGRADE_PATH = "/api/reverse-connect";

function pathOf(req: http.IncomingMessage): string {
  return (req.url ?? "/").split("?")[0];
}

/**
 * Whether the loopback door lets this request through to the app. The Host
 * must be the door's own loopback authority: the main server dispatches by
 * Host before routing, so a request naming a preview host would otherwise be
 * handed to the preview proxy instead of the worker handshake.
 */
export function isWorkerLoopbackRequest(req: http.IncomingMessage, upgrade: boolean, port: number): boolean {
  const host = req.headers.host?.toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false;
  const reqPath = pathOf(req);
  if (upgrade) return reqPath === UPGRADE_PATH && req.headers.upgrade?.toLowerCase() === "websocket";
  return (req.method === "GET" || req.method === "HEAD") && HTTP_PATHS.has(reqPath);
}

export interface WorkerLoopbackListener {
  /** Base URL the built-in worker dials, e.g. `http://127.0.0.1:41234`. */
  url: string;
  port: number;
  close(): Promise<void>;
}

/** Listen on an ephemeral 127.0.0.1 port and forward the worker's calls to `app`. */
export async function startWorkerLoopbackListener(app: http.Server): Promise<WorkerLoopbackListener> {
  const sockets = new Set<Duplex>();
  let port = 0;
  const door = http.createServer((req, res) => {
    if (!isWorkerLoopbackRequest(req, false, port)) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }
    app.emit("request", req, res);
  });
  door.keepAliveTimeout = 72_000;
  door.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  door.on("upgrade", (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!isWorkerLoopbackRequest(req, true, port)) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    app.emit("upgrade", req, socket, head);
  });

  await new Promise<void>((resolve, reject) => {
    door.once("error", reject);
    door.listen(0, "127.0.0.1", () => {
      door.off("error", reject);
      resolve();
    });
  });
  const addr = door.address();
  port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        // Upgraded tunnel sockets are no longer tracked by the HTTP server, so
        // close() alone would wait on them forever.
        for (const socket of sockets) socket.destroy();
        door.close(() => resolve());
      }),
  };
}
