import crypto from "crypto";
import { sql, type Kysely, type Selectable, type Transaction } from "kysely";
import type { DB, RemoteServersTable, ProjectRemotesTable } from "../schema.js";
import { fromDbBool, type DialectHelpers } from "../dialect.js";
import { parseInstallMode, sanitizeWorkerUpgradeReport } from "../../worker-upgrade-report.js";
import type {
  Storage,
  RemoteServer,
  RemoteServerStatus,
  CrossRemoteAccess,
  ProjectRemote,
  ProjectRemoteWithServer,
  RemoteUsage,
  UpgradeChannel,
  WorkerUpgradeRequest,
} from "../types.js";

const mapRemoteServer = (row: Selectable<RemoteServersTable>): RemoteServer => ({
  id: row.id,
  name: row.name,
  connect_token: row.connect_token ?? undefined,
  connect_token_created_at: row.connect_token_created_at ?? undefined,
  status: (row.status as RemoteServerStatus) ?? "unknown",
  last_connected_at: row.last_connected_at ?? undefined,
  cross_remote_access: (row.cross_remote_access as CrossRemoteAccess) ?? "off",
  worker_version: row.worker_version ?? undefined,
  worker_capabilities: parseWorkerCapabilities(row.worker_capabilities),
  worker_version_reported_at: row.worker_version_reported_at ?? undefined,
  worker_install_mode: parseInstallMode(row.worker_install_mode),
  worker_upgrade_state: sanitizeWorkerUpgradeReport(parseJson(row.worker_upgrade_state)),
  auto_upgrade: row.auto_upgrade === undefined || row.auto_upgrade === null ? true : fromDbBool(row.auto_upgrade),
  upgrade_channel: row.upgrade_channel === "canary" ? "canary" : "stable",
  upgrade_request: parseUpgradeRequest(row.upgrade_request),
  created_at: row.created_at,
  updated_at: row.updated_at,
});

function parseWorkerCapabilities(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((c): c is string => typeof c === "string") : undefined;
  } catch {
    return undefined;
  }
}

function parseJson(raw: string | null | undefined): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

const positiveNumber = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;

export function parseUpgradeRequest(json: string | null | undefined): WorkerUpgradeRequest | undefined {
  const raw = parseJson(json);
  if (typeof raw !== "object" || raw === null) return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.targetVersion !== "string" || value.targetVersion.length === 0) return undefined;
  const request: WorkerUpgradeRequest = { targetVersion: value.targetVersion };
  const requestedAt = positiveNumber(value.requestedAt);
  if (requestedAt) request.requestedAt = requestedAt;
  if (value.retry === true) request.retry = true;
  const activateRequestedAt = positiveNumber(value.activateRequestedAt);
  if (activateRequestedAt) request.activateRequestedAt = activateRequestedAt;
  return request;
}

const UPGRADE_CHANNELS: readonly UpgradeChannel[] = ["canary", "stable"];

const mapProjectRemote = (row: Selectable<ProjectRemotesTable>): ProjectRemote => ({
  id: row.id,
  project_id: row.project_id,
  remote_server_id: row.remote_server_id,
  remote_path: row.remote_path,
  sort_order: row.sort_order,
  worktrees_synced_at: row.worktrees_synced_at,
});

type ProjectRemoteJoinedRow = Selectable<ProjectRemotesTable> & {
  server_name: string;
};

const mapProjectRemoteWithServer = (row: ProjectRemoteJoinedRow): ProjectRemoteWithServer => ({
  ...mapProjectRemote(row),
  server_name: row.server_name,
});

async function orderedProjectRemoteIds(
  db: Kysely<DB> | Transaction<DB>,
  projectId: string,
): Promise<string[]> {
  const rows = await db.selectFrom("project_remotes")
    .select("id")
    .where("project_id", "=", projectId)
    .orderBy("sort_order", "asc")
    .orderBy("id", "asc")
    .execute();
  return rows.map((row) => row.id);
}

async function renumberProjectRemotes(
  trx: Transaction<DB>,
  projectId: string,
  orderedIds: string[],
): Promise<void> {
  for (const [sortOrder, id] of orderedIds.entries()) {
    await trx.updateTable("project_remotes")
      .set({ sort_order: sortOrder })
      .where("id", "=", id)
      .where("project_id", "=", projectId)
      .execute();
  }
}

/**
 * What one project still has on one remote (see `RemoteUsage` for what
 * counts and why). Each item is one query scoped to
 * `(project_id, remote_server_id)`; both run inside the caller's transaction
 * so the count and the delete that may follow it see the same rows.
 */
async function countRemoteUsage(
  trx: Transaction<DB>,
  projectId: string,
  remoteServerId: string,
): Promise<RemoteUsage> {
  // The main workspace ("") is the repository itself: the reconcile loop in
  // workspace-binding-backfill never tombstones it and workspace-presence
  // treats it as always present. It is not a worktree the unlink leaves
  // behind, and without this exemption no synced remote could ever unlink.
  const checkouts = await trx.selectFrom("workspaces as workspace")
    .innerJoin("workspace_checkouts as checkout", "checkout.workspace_id", "workspace.id")
    .select("workspace.branch")
    .where("workspace.project_id", "=", projectId)
    .where("checkout.target_id", "=", remoteServerId)
    .where("checkout.deleted_at", "is", null)
    .where("workspace.branch", "!=", "")
    .orderBy("workspace.branch", "asc")
    .execute();

  const schedules = await trx.selectFrom("scheduled_tasks")
    .select("name")
    .where("project_id", "=", projectId)
    .where("target", "=", remoteServerId)
    .orderBy("name", "asc")
    .execute();

  return {
    workspaces: checkouts.map((row) => row.branch),
    schedules: schedules.map((row) => row.name),
  };
}

function remoteUsageIsEmpty(usage: RemoteUsage): boolean {
  return usage.workspaces.length === 0 && usage.schedules.length === 0;
}

async function deleteProjectRemoteRow(trx: Transaction<DB>, id: string, projectId: string): Promise<void> {
  await trx.deleteFrom("project_remotes")
    .where("id", "=", id).where("project_id", "=", projectId).execute();
  const orderedIds = await orderedProjectRemoteIds(trx, projectId);
  await renumberProjectRemotes(trx, projectId, orderedIds);
}

/** Owner-scoped row read — undefined when the row is missing or belongs to someone else. */
function readRemoteServerRow(kdb: Kysely<DB>, id: string, userId?: string) {
  let query = kdb.selectFrom("remote_servers").selectAll().where("id", "=", id);
  if (userId !== undefined) query = query.where("user_id", "=", userId);
  return query.executeTakeFirst();
}

/**
 * Persist a freshly minted connect token. With `onlyIfAbsent` the write is a
 * compare-and-set against a NULL token, so two concurrent first-time reads
 * can't hand out two different tokens (only one survives in the row).
 * Returns undefined when the CAS lost.
 */
async function mintConnectToken(
  kdb: Kysely<DB>,
  id: string,
  userId: string | undefined,
  opts: { onlyIfAbsent?: boolean } = {},
): Promise<string | undefined> {
  const token = crypto.randomBytes(32).toString("hex");
  let query = kdb.updateTable("remote_servers").set({
    connect_token: token,
    connect_token_created_at: sql`datetime('now')`,
    updated_at: sql`datetime('now')`,
  }).where("id", "=", id);
  if (userId !== undefined) query = query.where("user_id", "=", userId);
  if (opts.onlyIfAbsent) query = query.where("connect_token", "is", null);
  const result = await query.executeTakeFirst();
  if (opts.onlyIfAbsent && (result?.numUpdatedRows ?? 0n) === 0n) return undefined;
  return token;
}

export const createRemoteServerRepos = (
  kdb: Kysely<DB>,
  h: DialectHelpers,
): Pick<Storage, "remoteServers" | "projectRemotes" | "machineIdentity"> => ({
  remoteServers: {
    create: async (server, userId) => {
      const id = crypto.randomUUID();
      // url / api_key / connection_mode are legacy columns from the removed
      // direct-URL (outbound) transport. Nothing reads them and every server is
      // reverse-connect now, so leave them to their column defaults rather than
      // writing values that only look meaningful.
      await kdb.insertInto("remote_servers").values({
        id,
        name: server.name,
        connect_token: null,
        connect_token_created_at: null,
        last_connected_at: null,
        user_id: userId ?? "local",
      }).execute();

      const row = await kdb.selectFrom("remote_servers").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
      return mapRemoteServer(row);
    },

    getAll: async (userId) => {
      let query = kdb.selectFrom("remote_servers").selectAll();
      if (userId !== undefined) query = query.where("user_id", "=", userId);
      const rows = await query.orderBy("created_at", "desc").execute();
      return rows.map(mapRemoteServer);
    },

    getById: async (id, userId) => {
      let query = kdb.selectFrom("remote_servers").selectAll().where("id", "=", id);
      if (userId !== undefined) query = query.where("user_id", "=", userId);
      const row = await query.executeTakeFirst();
      return row ? mapRemoteServer(row) : undefined;
    },

    getByToken: async (token) => {
      const row = await kdb.selectFrom("remote_servers").selectAll().where("connect_token", "=", token).executeTakeFirst();
      return row ? mapRemoteServer(row) : undefined;
    },

    getOwnerId: async (id) => {
      const row = await kdb.selectFrom("remote_servers").select("user_id").where("id", "=", id).executeTakeFirst();
      return row?.user_id;
    },

    update: async (id, opts, userId) => {
      const sets: Record<string, unknown> = {};
      if (opts.name !== undefined) sets.name = opts.name;
      if (opts.cross_remote_access !== undefined) sets.cross_remote_access = opts.cross_remote_access;
      if (opts.auto_upgrade !== undefined) sets.auto_upgrade = h.toDbBool(opts.auto_upgrade);

      if (Object.keys(sets).length > 0) {
        sets.updated_at = sql`datetime('now')`;
        let query = kdb.updateTable("remote_servers").set(sets).where("id", "=", id);
        if (userId !== undefined) query = query.where("user_id", "=", userId);
        await query.execute();
      }

      let readQuery = kdb.selectFrom("remote_servers").selectAll().where("id", "=", id);
      if (userId !== undefined) readQuery = readQuery.where("user_id", "=", userId);
      const row = await readQuery.executeTakeFirst();
      return row ? mapRemoteServer(row) : undefined;
    },

    updateStatus: async (id, status) => {
      const sets: Record<string, unknown> = { status, updated_at: sql`datetime('now')` };
      if (status === "online") sets.last_connected_at = sql`datetime('now')`;
      await kdb.updateTable("remote_servers").set(sets).where("id", "=", id).execute();
    },

    updateWorkerVersion: async (id, version, capabilities) => {
      await kdb.updateTable("remote_servers").set({
        worker_version: version,
        worker_capabilities: JSON.stringify(capabilities),
        worker_version_reported_at: sql`datetime('now')`,
        updated_at: sql`datetime('now')`,
      }).where("id", "=", id).execute();
    },

    updateWorkerUpgradeReport: async (id, report) => {
      await kdb.updateTable("remote_servers").set({
        worker_install_mode: report.installMode ?? null,
        worker_upgrade_state: report.upgrade ? JSON.stringify(report.upgrade) : null,
        updated_at: sql`datetime('now')`,
      }).where("id", "=", id).execute();
    },

    setUpgradeChannel: async (id, channel) => {
      if (!UPGRADE_CHANNELS.includes(channel)) throw new Error(`Unknown upgrade channel: ${String(channel)}`);
      const result = await kdb.updateTable("remote_servers").set({
        upgrade_channel: channel,
        updated_at: sql`datetime('now')`,
      }).where("id", "=", id).executeTakeFirst();
      return (result?.numUpdatedRows ?? 0n) > 0n;
    },

    setUpgradeRequest: async (id, request, userId) => {
      let query = kdb.updateTable("remote_servers").set({
        upgrade_request: request ? JSON.stringify(request) : null,
        updated_at: sql`datetime('now')`,
      }).where("id", "=", id);
      if (userId !== undefined) query = query.where("user_id", "=", userId);
      const result = await query.executeTakeFirst();
      return (result?.numUpdatedRows ?? 0n) > 0n;
    },

    generateToken: async (id, userId) => {
      const existing = await readRemoteServerRow(kdb, id, userId);
      if (!existing) return undefined;
      // A remote keeps one long-lived connect token: re-opening the token
      // dialog must hand back the same connect command, not silently break
      // the worker already using the old one. Minting a replacement is an
      // explicit act — see rotateToken.
      if (existing.connect_token) return existing.connect_token;

      const minted = await mintConnectToken(kdb, id, userId, { onlyIfAbsent: true });
      if (minted) return minted;
      // A concurrent call minted first — hand back the token that landed.
      return (await readRemoteServerRow(kdb, id, userId))?.connect_token ?? undefined;
    },

    rotateToken: async (id, userId) => {
      const existing = await readRemoteServerRow(kdb, id, userId);
      if (!existing) return undefined;
      return mintConnectToken(kdb, id, userId);
    },

    revokeToken: async (id, userId) => {
      let query = kdb.updateTable("remote_servers").set({
        connect_token: null,
        connect_token_created_at: null,
        updated_at: sql`datetime('now')`,
      }).where("id", "=", id);
      if (userId !== undefined) query = query.where("user_id", "=", userId);
      const result = await query.executeTakeFirst();
      return (result?.numUpdatedRows ?? 0n) > 0n;
    },

    delete: async (id, userId) => {
      return kdb.transaction().execute(async (trx) => {
        let ownerQuery = trx.selectFrom("remote_servers").select("user_id").where("id", "=", id);
        if (userId !== undefined) ownerQuery = ownerQuery.where("user_id", "=", userId);
        const owner = await ownerQuery.executeTakeFirst();
        if (!owner) return false;
        await trx.deleteFrom("remote_servers").where("id", "=", id).execute();
        // Preview links point at the machine by id without an FK (the "local"
        // sentinel shares the column), so they leave with it here.
        await trx.deleteFrom("preview_links").where("target_id", "=", id).execute();
        // Keep the owner so the worker's pin can follow a same-owner
        // replacement (see /api/reverse-connect/identity).
        await trx.insertInto("remote_server_tombstones")
          .values({ id, user_id: owner.user_id, deleted_at: new Date().toISOString() })
          .onConflict((oc) => oc.column("id").doUpdateSet({ user_id: owner.user_id }))
          .execute();
        return true;
      });
    },

    getDeletedOwnerId: async (id) => {
      const row = await kdb.selectFrom("remote_server_tombstones").select("user_id").where("id", "=", id).executeTakeFirst();
      return row?.user_id;
    },
  },

  projectRemotes: {
    getByProject: async (projectId) => {
      const rows = await kdb.selectFrom("project_remotes")
        .innerJoin("remote_servers", "remote_servers.id", "project_remotes.remote_server_id")
        .select([
          "project_remotes.id",
          "project_remotes.project_id",
          "project_remotes.remote_server_id",
          "project_remotes.remote_path",
          "project_remotes.sort_order",
          "project_remotes.worktrees_synced_at",
          "remote_servers.name as server_name",
        ])
        .where("project_remotes.project_id", "=", projectId)
        .orderBy("project_remotes.sort_order", "asc")
        .orderBy("project_remotes.id", "asc")
        .execute();
      return rows.map(mapProjectRemoteWithServer);
    },

    listByProjects: async (projectIds) => {
      if (projectIds.length === 0) return [];
      const rows = await kdb.selectFrom("project_remotes")
        .innerJoin("remote_servers", "remote_servers.id", "project_remotes.remote_server_id")
        .select([
          "project_remotes.id",
          "project_remotes.project_id",
          "project_remotes.remote_server_id",
          "project_remotes.remote_path",
          "project_remotes.sort_order",
          "project_remotes.worktrees_synced_at",
          "remote_servers.name as server_name",
        ])
        .where("project_remotes.project_id", "in", projectIds)
        .orderBy("project_remotes.project_id", "asc")
        .orderBy("project_remotes.sort_order", "asc")
        .orderBy("project_remotes.id", "asc")
        .execute();
      return rows.map(mapProjectRemoteWithServer);
    },

    listProjectIdsByServer: async (remoteServerId) => {
      const rows = await kdb.selectFrom("project_remotes")
        .select("project_id")
        .distinct()
        .where("remote_server_id", "=", remoteServerId)
        .execute();
      return rows.map((r) => r.project_id);
    },

    getByProjectAndServer: async (projectId, remoteServerId) => {
      const row = await kdb.selectFrom("project_remotes")
        .innerJoin("remote_servers", "remote_servers.id", "project_remotes.remote_server_id")
        .select([
          "project_remotes.id",
          "project_remotes.project_id",
          "project_remotes.remote_server_id",
          "project_remotes.remote_path",
          "project_remotes.sort_order",
          "project_remotes.worktrees_synced_at",
          "remote_servers.name as server_name",
        ])
        .where("project_remotes.project_id", "=", projectId)
        .where("project_remotes.remote_server_id", "=", remoteServerId)
        .executeTakeFirst();
      return row ? mapProjectRemoteWithServer(row) : undefined;
    },

    add: async (opts) => {
      const id = crypto.randomUUID();
      return kdb.transaction().execute(async (trx) => {
        const orderedIds = await orderedProjectRemoteIds(trx, opts.project_id);
        const requestedOrder = opts.sort_order ?? orderedIds.length;
        const insertionIndex = Math.max(0, Math.min(requestedOrder, orderedIds.length));

        await trx.insertInto("project_remotes").values({
          id,
          project_id: opts.project_id,
          remote_server_id: opts.remote_server_id,
          remote_path: opts.remote_path,
          sort_order: orderedIds.length,
        }).execute();

        orderedIds.splice(insertionIndex, 0, id);
        await renumberProjectRemotes(trx, opts.project_id, orderedIds);
        const row = await trx.selectFrom("project_remotes").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
        return mapProjectRemote(row);
      });
    },

    update: async (id, opts, projectId) => {
      return kdb.transaction().execute(async (trx) => {
        let existingQuery = trx.selectFrom("project_remotes").selectAll().where("id", "=", id);
        if (projectId) existingQuery = existingQuery.where("project_id", "=", projectId);
        const existing = await existingQuery.executeTakeFirst();
        if (!existing) return undefined;

        const sets: Record<string, unknown> = {};
        if (opts.remote_path !== undefined) sets.remote_path = opts.remote_path;
        if (Object.keys(sets).length > 0) {
          await trx.updateTable("project_remotes").set(sets)
            .where("id", "=", id).where("project_id", "=", existing.project_id).execute();
        }

        if (opts.sort_order !== undefined) {
          const orderedIds = (await orderedProjectRemoteIds(trx, existing.project_id)).filter((remoteId) => remoteId !== id);
          const insertionIndex = Math.max(0, Math.min(opts.sort_order, orderedIds.length));
          orderedIds.splice(insertionIndex, 0, id);
          await renumberProjectRemotes(trx, existing.project_id, orderedIds);
        }

        const row = await trx.selectFrom("project_remotes").selectAll()
          .where("id", "=", id).where("project_id", "=", existing.project_id).executeTakeFirstOrThrow();
        return mapProjectRemote(row);
      });
    },

    setPrimary: async (projectId, remoteId) => kdb.transaction().execute(async (trx) => {
      const orderedIds = await orderedProjectRemoteIds(trx, projectId);
      if (!orderedIds.includes(remoteId)) return false;
      await renumberProjectRemotes(
        trx,
        projectId,
        [remoteId, ...orderedIds.filter((id) => id !== remoteId)],
      );
      return true;
    }),

    remove: async (id, projectId) => kdb.transaction().execute(async (trx) => {
      let existingQuery = trx.selectFrom("project_remotes")
        .select(["id", "project_id"])
        .where("id", "=", id);
      if (projectId) existingQuery = existingQuery.where("project_id", "=", projectId);
      const existing = await existingQuery.executeTakeFirst();
      if (!existing) return false;

      await deleteProjectRemoteRow(trx, id, existing.project_id);
      return true;
    }),

    removeGuarded: async (id, projectId, opts) => kdb.transaction().execute(async (trx) => {
      const existing = await trx.selectFrom("project_remotes")
        .select(["id", "project_id", "remote_server_id"])
        .where("id", "=", id)
        .where("project_id", "=", projectId)
        .executeTakeFirst();
      if (!existing) return { outcome: "not-found" as const };

      if (!opts.force) {
        const usage = await countRemoteUsage(trx, projectId, existing.remote_server_id);
        // Unreachable: the count is the hub's last knowledge, not a fact
        // about the machine now. Hand it back and let the caller decide.
        if (!opts.reachable || !remoteUsageIsEmpty(usage)) {
          return { outcome: "in-use" as const, usage };
        }
      }

      await deleteProjectRemoteRow(trx, id, projectId);
      return { outcome: "removed" as const };
    }),

    markWorktreesSynced: async (projectId, remoteServerId) => {
      await kdb.updateTable("project_remotes")
        .set({ worktrees_synced_at: h.nowMs() })
        .where("project_id", "=", projectId)
        .where("remote_server_id", "=", remoteServerId)
        .execute();
    },
  },

  machineIdentity: {
    get: async (machineId) => {
      const row = await kdb.selectFrom("machine_identity").selectAll().where("machine_id", "=", machineId).executeTakeFirst();
      return row ?? undefined;
    },

    pin: async (machineId, publicKey, userId) => {
      await kdb.insertInto("machine_identity")
        .values({ machine_id: machineId, public_key: publicKey, user_id: userId ?? "local", last_seen_at: null })
        .onConflict((oc) => oc.column("machine_id").doNothing())
        .execute();
    },

    touch: async (machineId) => {
      await kdb.updateTable("machine_identity")
        .set({ last_seen_at: sql`datetime('now')` })
        .where("machine_id", "=", machineId)
        .execute();
    },

    claimOrVerify: async (machineId, publicKey, userId) => {
      const insertResult = await kdb.insertInto("machine_identity")
        .values({ machine_id: machineId, public_key: publicKey, user_id: userId ?? "local", last_seen_at: null })
        .onConflict((oc) => oc.column("machine_id").doNothing())
        .executeTakeFirst();
      const row = await kdb.selectFrom("machine_identity").selectAll().where("machine_id", "=", machineId).executeTakeFirstOrThrow();
      const owned = row.user_id === (userId ?? "local");
      // Only bump last_seen_at for the verified owner — a rejected
      // owner-mismatch claim must not update the machine's liveness
      // timestamp (the pre-push-down code only called touch() after the
      // ownership guard passed).
      if (owned) {
        await kdb.updateTable("machine_identity")
          .set({ last_seen_at: sql`datetime('now')` })
          .where("machine_id", "=", machineId)
          .execute();
      }
      return { owned, ownerId: row.user_id, created: (insertResult?.numInsertedOrUpdatedRows ?? 0n) > 0n };
    },
  },
});
