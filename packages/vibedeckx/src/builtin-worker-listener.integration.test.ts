import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import WebSocket from "ws";
import { generateKeyPairSync, sign as cryptoSign } from "crypto";
import { createServer } from "./server.js";
import { createSqliteStorage } from "./storage/sqlite.js";
import type { Storage } from "./storage/types.js";
import { CONNECT_IDENTITY_HEADER } from "./connect-preflight.js";

function hasOpenssl(): boolean {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * A TLS hub's built-in worker comes in through a plain-HTTP loopback door
 * (builtin-worker-listener.ts). The door must carry the whole `vibedeckx
 * connect` handshake — capability probe, identity preflight, tunnel — and
 * nothing else of the app.
 */
describe.skipIf(!hasOpenssl())("built-in worker loopback door on a TLS hub", () => {
  let storage: Storage;
  let dir: string;
  let doorUrl: string;
  let previewSlug: string;
  let close: () => Promise<void>;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-door-"));
    const keyPath = path.join(dir, "key.pem");
    const certPath = path.join(dir, "cert.pem");
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=hub.example.com", "-keyout", keyPath, "-out", certPath,
    ], { stdio: "ignore" });
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    await storage.projects.create({ id: "p1", name: "One", path: null });
    previewSlug = (await storage.previewLinks.upsert({ projectId: "p1", targetId: "box", port: 3000, userId: "local" })).slug;
    const server = await createServer({
      storage,
      uiRoot: null,
      tls: { cert: readFileSync(certPath), key: readFileSync(keyPath) },
      // Preview hosts are dispatched by Host before routing: the door must
      // never let one through.
      previewHost: { hostname: "preview.localhost", port: null, scheme: "https" },
    });
    await server.start(0, "127.0.0.1");
    const door = await server.startWorkerLoopback();
    expect(door.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    // Idempotent: the same door, not a second listener.
    expect((await server.startWorkerLoopback()).url).toBe(door.url);
    doorUrl = door.url;
    close = async () => {
      await server.close();
      await storage.close();
    };
  }, 30_000);

  afterAll(async () => {
    await close?.();
    rmSync(dir, { recursive: true, force: true });
  });

  it("serves the capability probe and the identity preflight", async () => {
    const config = await fetch(`${doorUrl}/api/config`);
    expect(config.status).toBe(200);
    expect(((await config.json()) as { reverseConnectIdentity?: boolean }).reverseConnectIdentity).toBe(true);

    const record = await storage.remoteServers.create({ name: "This machine" });
    const token = (await storage.remoteServers.generateToken(record.id))!;
    const identity = await fetch(`${doorUrl}/api/reverse-connect/identity`, {
      headers: { [CONNECT_IDENTITY_HEADER]: token },
    });
    expect(identity.status).toBe(200);
  });

  it("404s every other route, so it is no plaintext copy of the app", async () => {
    for (const url of ["/api/projects", "/api/remote-servers", "/api/config/../projects", "/"]) {
      expect((await fetch(`${doorUrl}${url}`)).status, url).toBe(404);
    }
    expect((await fetch(`${doorUrl}/api/config`, { method: "POST" })).status).toBe(404);
  });

  it("never hands an allowed path addressed to a preview host to the preview proxy", async () => {
    const { request } = await import("node:http");
    const port = Number(new URL(doorUrl).port);
    const status = await new Promise<{ code: number; body: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/api/config", headers: { host: `${previewSlug}.preview.localhost` } }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ code: res.statusCode ?? 0, body }));
      });
      req.on("error", reject);
      req.end();
    });
    expect(status).toEqual({ code: 404, body: JSON.stringify({ error: "Not found" }) });

    const ws = new WebSocket(`${doorUrl.replace(/^http/, "ws")}/api/reverse-connect?token=x`, {
      headers: { host: `${previewSlug}.preview.localhost`, origin: `https://${previewSlug}.preview.localhost` },
    });
    const outcome = await new Promise<string>((resolve) => {
      ws.on("open", () => resolve("open"));
      ws.on("unexpected-response", (_req, res) => resolve(String(res.statusCode)));
      ws.on("error", () => resolve("error"));
    });
    ws.terminate();
    expect(outcome).toBe("404");
  });

  it("carries the reverse-connect tunnel handshake to the hub", async () => {
    const record = await storage.remoteServers.create({ name: "door-worker" });
    const token = (await storage.remoteServers.generateToken(record.id))!;
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const ws = new WebSocket(`${doorUrl.replace(/^http/, "ws")}/api/reverse-connect?token=${encodeURIComponent(token)}`);
    ws.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as { type?: string; nonce?: string };
      if (frame.type !== "machine_challenge") return;
      ws.send(JSON.stringify({
        type: "machine_auth",
        publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
        signature: cryptoSign(null, Buffer.from(frame.nonce!, "base64"), privateKey).toString("base64"),
        version: "9.9.9",
        capabilities: [],
      }));
    });
    try {
      const deadline = Date.now() + 5000;
      for (;;) {
        const row = await storage.remoteServers.getById(record.id);
        if (row?.status === "online") break;
        if (Date.now() > deadline) throw new Error("worker never came online through the door");
        await new Promise((r) => setTimeout(r, 50));
      }
    } finally {
      ws.close();
    }
  }, 15_000);

  it("refuses WebSocket upgrades to any other path", async () => {
    const ws = new WebSocket(`${doorUrl.replace(/^http/, "ws")}/api/agent-sessions/x/stream`);
    const outcome = await new Promise<string>((resolve) => {
      ws.on("open", () => resolve("open"));
      ws.on("unexpected-response", (_req, res) => resolve(String(res.statusCode)));
      ws.on("error", () => resolve("error"));
    });
    ws.terminate();
    expect(outcome).not.toBe("open");
  });
});
