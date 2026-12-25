import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { createSqliteStorage } from "../storage/sqlite.js";
import type { Storage, SearchCatalogSnapshot } from "../storage/types.js";
import { createSearchRefresher, listSearchTargets, computeCacheState, type SearchTarget } from "./refresh.js";

const emptySnap: SearchCatalogSnapshot = { workspaces: [], sessions: [] };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("search refresh", () => {
  let dir: string;
  let storage: Storage;
  let serverId: string;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-refresh-"));
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    await storage.projects.create({ id: "p1", name: "proj", path: null });
    const server = await storage.remoteServers.create({ name: "W1", url: "http://w1" });
    serverId = server.id;
    await storage.projectRemotes.add({ project_id: "p1", remote_server_id: serverId, remote_path: "/repo" });
  });
  afterEach(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("listSearchTargets: one target per linked machine, never the hub itself", async () => {
    let targets = await listSearchTargets(storage);
    expect(targets).toEqual([
      expect.objectContaining({ projectId: "p1", targetId: serverId }),
    ]);
    // A legacy project path is not a target: the hub runs no project itself.
    await storage.projects.create({ id: "p2", name: "local-proj", path: "/tmp/p2" });
    targets = await listSearchTargets(storage);
    expect(targets.map((t) => t.targetId)).toEqual([serverId]);
  });

  it("listSearchTargets: reads every project's machines in one query", async () => {
    const second = await storage.remoteServers.create({ name: "W2", url: "http://w2" });
    for (const id of ["p2", "p3"]) {
      await storage.projects.create({ id, name: id, path: null });
      await storage.projectRemotes.add({ project_id: id, remote_server_id: second.id, remote_path: `/${id}` });
    }
    await storage.projectRemotes.add({ project_id: "p2", remote_server_id: serverId, remote_path: "/p2-w1", sort_order: 1 });
    const list = vi.spyOn(storage.projectRemotes, "listByProjects");
    const single = vi.spyOn(storage.projectRemotes, "getByProject");

    const targets = await listSearchTargets(storage);

    expect(list).toHaveBeenCalledTimes(1);
    expect(single).not.toHaveBeenCalled();
    const projectOrder = (await storage.projects.getAll()).map((p) => p.id);
    expect([...new Set(targets.map((t) => t.projectId))]).toEqual(projectOrder);
    expect(targets.filter((t) => t.projectId === "p2").map((t) => t.remote.remotePath)).toEqual(["/p2", "/p2-w1"]);
    expect(targets).toHaveLength(4);
  });

  it("fetches due targets and applies snapshots", async () => {
    const fetched: string[] = [];
    const refresher = createSearchRefresher({
      storage,
      fetchRemoteCatalog: async (t) => { fetched.push(t.targetId); return emptySnap; },
    });
    await refresher.refreshAll();
    expect(fetched).toEqual([serverId]);
    const states = await storage.searchCache.getSyncStates(["p1"]);
    expect(states[0].last_success_at).toBeGreaterThan(0);
  });

  it("a session created while its target's fetch is in flight survives the snapshot apply", async () => {
    // The fetch takes 50ms; mid-flight a create write-through lands. The
    // snapshot (collected at fetch start, without the new session) must not
    // sweep it — refreshTarget passes the fetch start time as collectedAt.
    const refresher = createSearchRefresher({
      storage,
      fetchRemoteCatalog: async () => { await wait(50); return emptySnap; },
    });
    const refreshing = refresher.refreshAll();
    await wait(20);
    await storage.searchCache.noteSessionCreated({
      localSessionId: "remote-w1-p1-mid", projectId: "p1", targetId: serverId, branch: null,
    });
    await refreshing;
    const res = await storage.searchCache.search({ query: "", limitPerGroup: 10 });
    expect(res.sessions.map((s) => s.sessionId)).toContain("remote-w1-p1-mid");
  });

  it("TTL: a fresh target is not refetched", async () => {
    let calls = 0;
    const refresher = createSearchRefresher({
      storage,
      fetchRemoteCatalog: async () => { calls++; return emptySnap; },
      ttlMs: 60_000,
    });
    await refresher.refreshAll();
    await refresher.refreshAll();
    expect(calls).toBe(1);
  });

  it("singleflight: concurrent refreshes coalesce per target", async () => {
    let calls = 0;
    const refresher = createSearchRefresher({
      storage,
      fetchRemoteCatalog: async () => { calls++; await wait(50); return emptySnap; },
      ttlMs: 0, // always due
    });
    await Promise.all([refresher.refreshAll(), refresher.refreshAll()]);
    expect(calls).toBe(1);
  });

  it("a failing fetch records the failure and does not throw", async () => {
    const refresher = createSearchRefresher({
      storage,
      fetchRemoteCatalog: async () => { throw new Error("boom"); },
    });
    await expect(refresher.refreshAll()).resolves.toBeUndefined();
    const states = await storage.searchCache.getSyncStates(["p1"]);
    expect(states[0].last_error).toBe("boom");
    expect(states[0].last_success_at ?? null).toBeNull();
  });

  it("deadline: refreshAll returns even while a slow fetch is still running", async () => {
    const refresher = createSearchRefresher({
      storage,
      fetchRemoteCatalog: async () => { await wait(1_000); return emptySnap; },
      deadlineMs: 50,
    });
    const started = Date.now();
    await refresher.refreshAll();
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("drain waits for the underlying refresh after a deadline wrapper returns", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const refresher = createSearchRefresher({
      storage,
      fetchRemoteCatalog: async () => { await blocked; return emptySnap; },
      deadlineMs: 1,
    });
    await refresher.refreshAll();
    let drained = false;
    const draining = refresher.drain().then(() => { drained = true; });
    await wait(10);
    expect(drained).toBe(false);
    release();
    await draining;
    expect(drained).toBe(true);
  });

  it("computeCacheState: cold until every target has succeeded, fresh within TTL, stale after", () => {
    const now = 100_000;
    expect(computeCacheState([], [], now)).toBe("fresh");
    expect(computeCacheState([], [{ projectId: "p1", targetId: "t" }], now)).toBe("cold");
    expect(computeCacheState(
      [{ project_id: "p1", target_id: "t", last_success_at: now - 1_000, last_attempt_at: now, last_error: null }],
      [{ projectId: "p1", targetId: "t" }], now,
    )).toBe("fresh");
    expect(computeCacheState(
      [{ project_id: "p1", target_id: "t", last_success_at: now - 90_000, last_attempt_at: now, last_error: null }],
      [{ projectId: "p1", targetId: "t" }], now,
    )).toBe("stale");
    expect(computeCacheState(
      [{ project_id: "p1", target_id: "t", last_success_at: now - 1_000, last_attempt_at: now, last_error: null }],
      [{ projectId: "p1", targetId: "t" }, { projectId: "p1", targetId: "t2" }], now,
    )).toBe("cold");
  });

  it("computeCacheState: a leftover row for a since-unlinked target is ignored — does not force permanent staleness", () => {
    const now = 100_000;
    const states = [
      // expected target: fresh
      { project_id: "p1", target_id: "t", last_success_at: now - 1_000, last_attempt_at: now, last_error: null },
      // leftover row for a target no longer in `targets` (e.g. an unlinked remote), long stale
      { project_id: "p1", target_id: "gone", last_success_at: now - 999_999, last_attempt_at: now, last_error: null },
    ];
    expect(computeCacheState(states, [{ projectId: "p1", targetId: "t" }], now)).toBe("fresh");
  });

  it("computeCacheState: a leftover row's success cannot mask a never-synced expected target as cold", () => {
    const now = 100_000;
    const states = [
      // leftover row for a target no longer in `targets`, but it DID succeed —
      // must not be counted toward the expected target's success.
      { project_id: "p1", target_id: "gone", last_success_at: now - 1_000, last_attempt_at: now, last_error: null },
    ];
    expect(computeCacheState(states, [{ projectId: "p1", targetId: "t" }], now)).toBe("cold");
  });
});
