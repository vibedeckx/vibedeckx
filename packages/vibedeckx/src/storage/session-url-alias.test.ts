import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import Database from "better-sqlite3";
import { createSqliteStorage } from "./sqlite.js";
import type { Storage } from "./types.js";
import { sessionUrlAlias } from "../remote-ids.js";

describe("remoteSessionMappings url_alias", () => {
  let dir: string;
  let dbPath: string;
  let storage: Storage;
  let serverId: string;
  let p1Link: string;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-url-alias-"));
    dbPath = path.join(dir, "test.sqlite");
    storage = await createSqliteStorage(dbPath);
    await storage.projects.create({ id: "p1", name: "p1" });
    await storage.projects.create({ id: "p2", name: "p2" });
    serverId = (await storage.remoteServers.create({ name: "m" })).id;
    p1Link = (await storage.projectRemotes.add({ project_id: "p1", remote_server_id: serverId, remote_path: "/repo" })).id;
    await storage.projectRemotes.add({ project_id: "p2", remote_server_id: serverId, remote_path: "/repo2" });
  });

  afterEach(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const localId = (project: string, bare: string) => `remote-${serverId}-${project}-${bare}`;

  it("writes the alias on insert and resolves it within the project", async () => {
    const id = localId("p1", "s1");
    await storage.remoteSessionMappings.upsert(id, "p1", serverId, "s1", "dev");

    const found = await storage.remoteSessionMappings.listAuthorizedByUrlAlias(sessionUrlAlias(id), "p1");
    expect(found.map((m) => m.local_session_id)).toEqual([id]);
    expect(found[0]!.branch).toBe("dev");
  });

  it("does not resolve another project's session", async () => {
    const id = localId("p1", "s1");
    await storage.remoteSessionMappings.upsert(id, "p1", serverId, "s1", null);

    expect(await storage.remoteSessionMappings.listAuthorizedByUrlAlias(sessionUrlAlias(id), "p2")).toEqual([]);
  });

  it("stops resolving once the project is unlinked from the machine", async () => {
    const id = localId("p1", "s1");
    await storage.remoteSessionMappings.upsert(id, "p1", serverId, "s1", null);
    await storage.projectRemotes.remove(p1Link, "p1");

    expect(await storage.remoteSessionMappings.listAuthorizedByUrlAlias(sessionUrlAlias(id), "p1")).toEqual([]);
  });

  it("backfills rows written before the column existed", async () => {
    const id = localId("p1", "s1");
    await storage.remoteSessionMappings.upsert(id, "p1", serverId, "s1", null);
    await storage.close();

    const raw = new Database(dbPath);
    raw.prepare("UPDATE remote_session_mappings SET url_alias = NULL").run();
    raw.close();

    storage = await createSqliteStorage(dbPath);
    const found = await storage.remoteSessionMappings.listAuthorizedByUrlAlias(sessionUrlAlias(id), "p1");
    expect(found.map((m) => m.local_session_id)).toEqual([id]);
  });
});
