import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyWebsocket from "@fastify/websocket";
import Database from "better-sqlite3";
import { createHash, generateKeyPairSync, sign } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { createSqliteStorage } from "../storage/sqlite.js";
import type { Storage } from "../storage/types.js";
import reverseConnectRoutes from "./reverse-connect-routes.js";
import {
  CONNECT_IDENTITY_HEADER,
  PINNED_IDENTITY_SETTING_PREFIX,
  PINNED_SERVER_ID_HEADER,
  preflightIdentityCheck,
} from "../connect-preflight.js";

describe("GET /api/reverse-connect/identity", () => {
  let app: FastifyInstance;
  let storage: Storage;
  let dir: string;
  let dbPath: string;
  let inboundId: string;
  let inboundToken: string;
  const registerConnection = vi.fn();

  async function buildApp() {
    const instance = Fastify();
    instance.decorate("storage", storage);
    instance.decorate("reverseConnectManager", { registerConnection } as never);
    await instance.register(fastifyWebsocket);
    await instance.register(reverseConnectRoutes);
    await instance.ready();
    return instance;
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-rci-"));
    dbPath = path.join(dir, "test.sqlite");
    storage = await createSqliteStorage(dbPath);

    const inbound = await storage.remoteServers.create({ name: "worker-a" });
    inboundId = inbound.id;
    inboundToken = (await storage.remoteServers.generateToken(inbound.id))!;

    registerConnection.mockClear();
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const get = (token?: string, pinnedServerId?: string) =>
    app.inject({
      method: "GET",
      url: "/api/reverse-connect/identity",
      headers: {
        ...(token ? { [CONNECT_IDENTITY_HEADER]: token } : {}),
        ...(pinnedServerId ? { [PINNED_SERVER_ID_HEADER]: pinnedServerId } : {}),
      },
    });

  it("401s without a token", async () => {
    const res = await get();
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toMatch(/token required/i);
  });

  it("401s on an unknown token", async () => {
    const res = await get("no-such-token");
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toMatch(/invalid/i);
  });

  it("returns the record's id and name for a valid inbound token", async () => {
    const res = await get(inboundToken);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ serverId: inboundId, name: "worker-a" });
  });

  it("reports a deleted pinned remote only to a token of the same owner", async () => {
    const a = await storage.remoteServers.create({ name: "a" }, "user-1");
    const b = await storage.remoteServers.create({ name: "b" }, "user-1");
    const c = await storage.remoteServers.create({ name: "c" }, "user-2");
    const tokenB = (await storage.remoteServers.generateToken(b.id))!;
    const tokenC = (await storage.remoteServers.generateToken(c.id))!;
    const plain = (id: string, name: string) => ({ serverId: id, name });

    // Pinned remote still exists, or is the token's own: nothing extra.
    expect((await get(tokenB, a.id)).json()).toEqual(plain(b.id, "b"));
    expect((await get(tokenB, b.id)).json()).toEqual(plain(b.id, "b"));

    await storage.remoteServers.delete(a.id, "user-1");
    expect(await storage.remoteServers.getDeletedOwnerId(a.id)).toBe("user-1");
    expect((await get(tokenB, a.id)).json()).toEqual({ ...plain(b.id, "b"), pinnedServerGone: true });
    // Another owner's token learns nothing and keeps the pin blocking.
    expect((await get(tokenC, a.id)).json()).toEqual(plain(c.id, "c"));
    // No tombstone (never existed, or deleted before tombstones): silent too.
    expect((await get(tokenB, "never-existed")).json()).toEqual(plain(b.id, "b"));
  });

  it("end to end: the worker's pin follows a same-owner replacement and blocks another owner's", async () => {
    const workerDir = mkdtempSync(path.join(tmpdir(), "vdx-rci-worker-"));
    const worker = await createSqliteStorage(path.join(workerDir, "worker.sqlite"));
    const HUB = "https://hub.example";
    const pinKey = `${PINNED_IDENTITY_SETTING_PREFIX}${HUB}`;
    // The worker's fetch, wired to the real identity route.
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/config") {
        return new Response(JSON.stringify({ reverseConnectIdentity: true }), { status: 200 });
      }
      const res = await app.inject({
        method: "GET",
        url: url.pathname,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
      });
      return new Response(res.body, { status: res.statusCode });
    }) as typeof fetch;
    const preflight = (token: string) =>
      preflightIdentityCheck({ connectTo: HUB, token, settings: worker.settings, fetchImpl });

    try {
      const old = await storage.remoteServers.create({ name: "old" }, "user-1");
      await preflight((await storage.remoteServers.generateToken(old.id))!);
      await storage.remoteServers.delete(old.id, "user-1");
      const pinned = await worker.settings.get(pinKey);

      // Another owner's token: blocked, pin untouched.
      const foreign = await storage.remoteServers.create({ name: "foreign" }, "user-2");
      await expect(preflight((await storage.remoteServers.generateToken(foreign.id))!)).rejects.toThrow(/--force/);
      expect(await worker.settings.get(pinKey)).toBe(pinned);

      // The same owner's replacement: follows without --force.
      const replacement = await storage.remoteServers.create({ name: "replacement" }, "user-1");
      const result = await preflight((await storage.remoteServers.generateToken(replacement.id))!);
      expect(result.repinnedFrom?.serverId).toBe(old.id);
      expect(JSON.parse((await worker.settings.get(pinKey))!).serverId).toBe(replacement.id);
    } finally {
      await worker.close();
      rmSync(workerDir, { recursive: true, force: true });
    }
  });

  it("does not answer pin questions for a bad token", async () => {
    const res = await get("no-such-token", "deleted-id");
    expect(res.statusCode).toBe(401);
    expect(res.json().pinnedServerGone).toBeUndefined();
  });

  it("never leaks the token or api key in the response", async () => {
    const res = await get(inboundToken);
    expect(res.body).not.toContain(inboundToken);
    expect(res.json().connect_token).toBeUndefined();
    expect(res.json().api_key).toBeUndefined();
  });

  it("migrates a legacy local machine pin and accepts its signed reverse-connect claim", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const fingerprint = createHash("sha256").update(publicKeyPem).digest("hex");
    await storage.machineIdentity.pin(fingerprint, publicKeyPem, "legacy-placeholder");

    await app.close();
    await storage.close();
    const legacy = new Database(dbPath);
    legacy.prepare("UPDATE remote_servers SET user_id = '' WHERE id = ?").run(inboundId);
    legacy.prepare("UPDATE machine_identity SET user_id = '' WHERE machine_id = ?").run(fingerprint);
    legacy.close();

    // Two opens prove both the data backfill and schema migration are idempotent.
    storage = await createSqliteStorage(dbPath);
    await storage.close();
    storage = await createSqliteStorage(dbPath);
    app = await buildApp();

    expect((await storage.machineIdentity.get(fingerprint))?.user_id).toBe("local");
    expect(await storage.machineIdentity.claimOrVerify(fingerprint, publicKeyPem, "local"))
      .toMatchObject({ owned: true, ownerId: "local", created: false });
    expect(await storage.machineIdentity.claimOrVerify(fingerprint, publicKeyPem, "user-2"))
      .toMatchObject({ owned: false, ownerId: "local", created: false });

    let resolveChallenge!: (frame: { nonce: string }) => void;
    const challenge = new Promise<{ nonce: string }>((resolve) => { resolveChallenge = resolve; });
    const socket = await app.injectWS(
      `/api/reverse-connect?token=${encodeURIComponent(inboundToken)}`,
      {},
      { onInit: (ws) => ws.on("message", (data) => resolveChallenge(JSON.parse(data.toString()))) },
    );
    const { nonce } = await challenge;
    socket.send(JSON.stringify({
      type: "machine_auth",
      publicKey: publicKeyPem,
      signature: sign(null, Buffer.from(nonce, "base64"), privateKey).toString("base64"),
    }));
    await vi.waitFor(() => expect(registerConnection).toHaveBeenCalledWith(
      inboundId, expect.anything(), fingerprint,
    ));
    socket.close();

    const schema = new Database(dbPath, { readonly: true });
    const userColumn = schema.prepare("PRAGMA table_info(machine_identity)").all()
      .find((column) => (column as { name: string }).name === "user_id") as { dflt_value: string };
    schema.close();
    expect(userColumn.dflt_value).toBe("'local'");
  });
});
