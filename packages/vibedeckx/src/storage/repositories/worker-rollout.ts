import { sql, type Kysely, type Selectable } from "kysely";
import type { DB, WorkerRolloutEventsTable } from "../schema.js";
import { parseUpgradeRequest } from "./remote-servers.js";
import type { Storage, WorkerRolloutEvent, WorkerRolloutEventKind } from "../types.js";

const mapEvent = (row: Selectable<WorkerRolloutEventsTable>): WorkerRolloutEvent => ({
  seq: Number(row.seq),
  kind: row.kind as WorkerRolloutEventKind,
  version: row.version,
  serverId: row.server_id ?? undefined,
  serverName: row.server_name ?? undefined,
  rolledBackAt: row.rolled_back_at ?? undefined,
  detail: row.detail ?? undefined,
  createdAt: row.created_at,
});

export const createWorkerRolloutRepo = (kdb: Kysely<DB>): Pick<Storage, "workerRollout"> => ({
  workerRollout: {
    // A transaction for the same reason as settings.update (core.ts), pg caveat included.
    commit: async (settingKey, change) =>
      kdb.transaction().execute(async (trx) => {
        const existing = await trx.selectFrom("global_settings").select("value").where("key", "=", settingKey).executeTakeFirst();
        const { value, events, dropRequestsFor } = change(existing?.value);
        await trx.insertInto("global_settings").values({ key: settingKey, value })
          .onConflict((oc) => oc.column("key").doUpdateSet({ value }))
          .execute();
        const createdAt = new Date().toISOString();
        // One by one: seq must follow the order the events were emitted in.
        for (const event of events) {
          await trx.insertInto("worker_rollout_events").values({
            kind: event.kind,
            version: event.version,
            server_id: event.serverId ?? null,
            server_name: event.serverName ?? null,
            rolled_back_at: event.rolledBackAt ?? null,
            detail: event.detail ?? null,
            created_at: createdAt,
          }).execute();
        }
        if (dropRequestsFor.length > 0) {
          const rows = await trx.selectFrom("remote_servers").select(["id", "upgrade_request"])
            .where("upgrade_request", "is not", null).execute();
          for (const row of rows) {
            const request = parseUpgradeRequest(row.upgrade_request);
            if (!request || !dropRequestsFor.includes(request.targetVersion)) continue;
            await trx.updateTable("remote_servers").set({ upgrade_request: null }).where("id", "=", row.id).execute();
          }
        }
        return value;
      }),

    listEvents: async ({ afterSeq, limit }) => {
      const query = kdb.selectFrom("worker_rollout_events").selectAll().limit(limit);
      if (afterSeq !== undefined) {
        return (await query.where("seq", ">", afterSeq).orderBy("seq", "asc").execute()).map(mapEvent);
      }
      return (await query.orderBy("seq", "desc").execute()).map(mapEvent).reverse();
    },

    rollbackCounts: async () => {
      const rows = await kdb.selectFrom("worker_rollout_events")
        .select(["version", sql<number>`count(*)`.as("rollbacks"), sql<number>`count(distinct server_id)`.as("machines")])
        .where("kind", "=", "rollback")
        .groupBy("version")
        .execute();
      return rows.map((row) => ({ version: row.version, rollbacks: Number(row.rollbacks), machines: Number(row.machines) }));
    },

    rollbacksOf: async (serverId) => {
      const rows = await kdb.selectFrom("worker_rollout_events").select(["version", "rolled_back_at"]).distinct()
        .where("kind", "=", "rollback").where("server_id", "=", serverId)
        .execute();
      return rows.map((row) => ({ version: row.version, rolledBackAt: row.rolled_back_at ?? undefined }));
    },
  },
});
