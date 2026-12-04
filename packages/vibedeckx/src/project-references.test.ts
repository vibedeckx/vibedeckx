import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { createSqliteStorage } from "./storage/sqlite.js";
import type { CrossRemoteAccess, Storage } from "./storage/types.js";
import { listProjectReferences } from "./project-references.js";

describe("listProjectReferences", () => {
  let storage: Storage;
  let dir: string;
  let here: string;
  let other: string;
  let third: string;

  const machine = async (name: string, tier: CrossRemoteAccess, online = true, userId = "user-1") => {
    const server = await storage.remoteServers.create({ name }, userId);
    await storage.remoteServers.update(server.id, { cross_remote_access: tier }, userId);
    if (online) await storage.remoteServers.updateStatus(server.id, "online");
    return server.id;
  };
  const project = async (id: string, name: string, links: Array<[string, string]>, userId = "user-1") => {
    await storage.projects.create({ id, name }, userId);
    for (const [i, [serverId, remotePath]] of links.entries()) {
      await storage.projectRemotes.add({ project_id: id, remote_server_id: serverId, remote_path: remotePath, sort_order: i });
    }
  };
  const list = (opts: { granted?: string[]; query?: string; source?: string | null; grantsSupported?: boolean } = {}) =>
    listProjectReferences(storage, {
      userId: "user-1",
      excludeProjectId: "current",
      sourceServerId: opts.source === null ? undefined : opts.source ?? here,
      grantedServerIds: opts.granted,
      grantsSupported: opts.grantsSupported,
      query: opts.query,
    });

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-projrefs-"));
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    here = await machine("here", "off");
    other = await machine("other", "read");
    third = await machine("third", "exec");
    await project("current", "Current", [[here, "/src/current"]]);
  });

  afterEach(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("leaves out the session's own project", async () => {
    expect(await list()).toEqual([]);
  });

  it("reports a project on the session's machine as a plain local path", async () => {
    await project("foo", "foo", [[here, "/src/foo"]]);
    expect(await list()).toEqual([expect.objectContaining({
      id: "foo", name: "foo", path: "/src/foo", machine: "here", same_machine: true, access: "local",
    })]);
  });

  it("prefers the link on the session's machine over the project's primary machine", async () => {
    await project("foo", "foo", [[other, "/remote/foo"], [here, "/src/foo"]]);
    const [ref] = await list({ granted: [other] });
    expect(ref).toMatchObject({ path: "/src/foo", machine_id: here, access: "local" });
  });

  it("asks for a grant when the project is only on another machine", async () => {
    await project("foo", "foo", [[other, "/remote/foo"]]);
    const [ref] = await list();
    expect(ref).toMatchObject({
      path: "/remote/foo", machine: "other", machine_id: other, same_machine: false,
      access: "needs_grant", machine_access: "read", machine_online: true,
    });
  });

  it("uses a machine the session already holds rather than asking for another", async () => {
    await project("foo", "foo", [[other, "/remote/foo"], [third, "/third/foo"]]);
    expect((await list())[0]).toMatchObject({ machine_id: other, access: "needs_grant" });
    expect((await list({ granted: [third] }))[0]).toMatchObject({ machine_id: third, path: "/third/foo", access: "cross_remote" });
  });

  it("prefers an online machine among those it would have to ask for", async () => {
    const asleep = await machine("asleep", "read", false);
    await project("foo", "foo", [[asleep, "/asleep/foo"], [other, "/remote/foo"]]);
    expect((await list())[0]).toMatchObject({ machine_id: other });
  });

  it("prefers a readable online copy over an offline machine the session already holds", async () => {
    const asleep = await machine("asleep", "read", false);
    await project("foo", "foo", [[asleep, "/asleep/foo"], [other, "/remote/foo"]]);
    // The grant in hand is no use while its machine is offline.
    expect((await list({ granted: [asleep] }))[0]).toMatchObject({ machine_id: other, path: "/remote/foo", access: "needs_grant" });
    // With nothing online, the granted machine is still the one to name.
    await storage.remoteServers.updateStatus(other, "offline");
    expect((await list({ granted: [asleep] }))[0]).toMatchObject({ machine_id: asleep, access: "cross_remote", machine_online: false });
  });

  it("reports other machines unavailable on a server without session grants", async () => {
    await project("near", "near", [[here, "/src/near"]]);
    await project("far", "far", [[other, "/remote/far"]]);
    const refs = await list({ granted: [other], grantsSupported: false });
    expect(refs.find((r) => r.id === "far")).toMatchObject({ access: "unavailable", machine: "other" });
    expect(refs.find((r) => r.id === "near")).toMatchObject({ access: "local" });
  });

  it("marks a project unavailable when its only machines have cross-remote access off", async () => {
    const closed = await machine("closed", "off");
    await project("foo", "foo", [[closed, "/closed/foo"]]);
    // A grant cannot override the machine's tier.
    expect((await list({ granted: [closed] }))[0]).toMatchObject({ access: "unavailable", machine: "closed" });
  });

  it("treats nothing as local when the session's machine is unknown", async () => {
    await project("foo", "foo", [[here, "/src/foo"]]);
    expect((await list({ source: null }))[0]).toMatchObject({ same_machine: false, access: "unavailable" });
  });

  it("skips projects linked to no machine, and other users' projects and machines", async () => {
    await project("orphan", "orphan", []);
    const theirs = await machine("theirs", "read", true, "user-2");
    await project("foreign", "foreign", [[theirs, "/x"]], "user-2");
    // Linked to a machine the caller cannot see: nothing to point at.
    await project("ghost", "ghost", [[theirs, "/y"]]);
    expect(await list()).toEqual([]);
  });

  it("filters by name, case-insensitively, and sorts by name", async () => {
    await project("b", "Beta API", [[here, "/b"]]);
    await project("a", "alpha", [[here, "/a"]]);
    await project("c", "beta-web", [[here, "/c"]]);
    expect((await list()).map((r) => r.name)).toEqual(["alpha", "Beta API", "beta-web"]);
    expect((await list({ query: " BETA " })).map((r) => r.id)).toEqual(["b", "c"]);
  });
});
