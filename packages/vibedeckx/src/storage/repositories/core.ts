import { type Kysely, type Selectable } from "kysely";
import type { DB, ProjectsTable } from "../schema.js";
import { fromDbBool, type DialectHelpers } from "../dialect.js";
import type { Storage, Project, ExecutionMode } from "../types.js";
import { deleteSessionSideRows } from "./session-side-rows.js";

const mapProject = (row: Selectable<ProjectsTable>): Project => ({
  id: row.id,
  name: row.name,
  path: row.path,
  is_remote: fromDbBool(row.is_remote),
  remote_path: row.remote_path ?? undefined,
  agent_mode: (row.agent_mode as ExecutionMode) ?? "local",
  executor_mode: (row.executor_mode as ExecutionMode) ?? "local",
  created_at: row.created_at,
});

export const createCoreRepos = (
  kdb: Kysely<DB>,
  h: DialectHelpers,
): Pick<Storage, "projects" | "settings" | "userSettings"> => ({
  projects: {
    create: async (opts, userId) => {
      await kdb.insertInto("projects").values({
        id: opts.id,
        name: opts.name,
        path: opts.path ?? null,
        remote_path: opts.remote_path ?? null,
        is_remote: h.toDbBool(false),
        // Dead columns: never populated by any current caller (kept only so
        // legacy DDL/back-compat readers relying on their presence don't break).
        // remote_url/remote_api_key are leftovers from the removed direct-URL
        // (outbound) transport — all remote traffic rides reverse-connect now.
        remote_project_id: null,
        agent_mode: opts.agent_mode ?? "local",
        executor_mode: opts.executor_mode ?? "local",
        user_id: userId ?? "local",
      }).execute();

      const row = await kdb.selectFrom("projects").selectAll().where("id", "=", opts.id).executeTakeFirstOrThrow();
      return mapProject(row);
    },

    getAll: async (userId) => {
      // Exclude path:* pseudo-projects: these are bookkeeping rows inserted
      // by /api/path/agent-sessions* to satisfy agent_sessions' FK when this
      // instance is being used as a remote provider. They have no user-facing
      // meaning and should never appear in the project list. getById /
      // getByPath intentionally still see them so FK resolution and remote
      // session list proxying continue to work.
      let query = kdb.selectFrom("projects").selectAll().where("id", "not like", "path:%");
      if (userId) query = query.where("user_id", "=", userId);
      const rows = await query.orderBy("created_at", "desc").execute();
      return rows.map(mapProject);
    },

    getById: async (id, userId) => {
      let query = kdb.selectFrom("projects").selectAll().where("id", "=", id);
      if (userId) query = query.where("user_id", "=", userId);
      const row = await query.executeTakeFirst();
      return row ? mapProject(row) : undefined;
    },

    getByPath: async (projectPath) => {
      const row = await kdb.selectFrom("projects").selectAll().where("path", "=", projectPath).executeTakeFirst();
      return row ? mapProject(row) : undefined;
    },

    update: async (id, opts, userId) => {
      const sets: Record<string, unknown> = {};
      if (opts.name !== undefined) sets.name = opts.name;
      if (opts.path !== undefined) sets.path = opts.path;
      if (opts.remote_path !== undefined) sets.remote_path = opts.remote_path;
      if (opts.agent_mode !== undefined) sets.agent_mode = opts.agent_mode;
      if (opts.executor_mode !== undefined) sets.executor_mode = opts.executor_mode;
      if (Object.keys(sets).length > 0) {
        let query = kdb.updateTable("projects").set(sets).where("id", "=", id);
        if (userId) query = query.where("user_id", "=", userId);
        await query.execute();
      }

      let readQuery = kdb.selectFrom("projects").selectAll().where("id", "=", id);
      if (userId) readQuery = readQuery.where("user_id", "=", userId);
      const row = await readQuery.executeTakeFirst();
      return row ? mapProject(row) : undefined;
    },

    /**
     * Deleting a project cascades down two independent paths: to its sessions,
     * and to `workspaces` → `workspace_checkouts`. `remote_session_mappings`
     * sits on neither — it has no key to `projects` — so once a mapping's
     * checkout is a real foreign key, leaving those rows behind would strand
     * them against a checkout the same statement just deleted.
     *
     * The dependents are therefore removed explicitly, in order, inside one
     * transaction. The scope check happens first so an unauthorized caller
     * cannot delete another tenant's mappings on the way to a no-op.
     */
    delete: async (id, userId) => {
      await kdb.transaction().execute(async (trx) => {
        let scope = trx.selectFrom("projects").select("id").where("id", "=", id);
        if (userId) scope = scope.where("user_id", "=", userId);
        if (!(await scope.executeTakeFirst())) return;

        const mappings = await trx.selectFrom("remote_session_mappings")
          .select(["local_session_id", "remote_server_id", "remote_session_id"])
          .where("project_id", "=", id)
          .execute();
        // Local sessions leave through the FK cascade on `projects` below,
        // which cannot reach their side rows — collect them before it runs.
        const localSessions = await trx.selectFrom("agent_sessions")
          .select("id")
          .where("project_id", "=", id)
          .execute();
        await deleteSessionSideRows(trx, [
          ...localSessions.map((row) => row.id),
          ...mappings.map((row) => row.local_session_id),
        ]);
        for (const mapping of mappings) {
          await trx.deleteFrom("notification_sync_cursors")
            .where("remote_server_id", "=", mapping.remote_server_id)
            .where("remote_session_id", "=", mapping.remote_session_id)
            .execute();
        }
        await trx.deleteFrom("remote_session_mappings").where("project_id", "=", id).execute();
        await trx.deleteFrom("projects").where("id", "=", id).execute();
      });
    },

    detachLocalPath: async (projectId, targetId) => {
      await kdb.transaction().execute(async (trx) => {
        await trx.updateTable("projects").set({ path: null }).where("id", "=", projectId).execute();
        // Only modes that ran here move; one already aimed at another machine stays.
        for (const column of ["agent_mode", "executor_mode"] as const) {
          await trx.updateTable("projects")
            .set({ [column]: targetId })
            .where("id", "=", projectId)
            .where((eb) => eb.or([eb(column, "=", "local"), eb(column, "is", null)]))
            .execute();
        }
        // Checkouts the hub recorded for its own in-process execution. The
        // machine that now owns the directory reports its worktrees afresh, so
        // these are retired rather than re-labelled — sessions bound to them
        // keep pointing at a row that still exists.
        const workspaceIds = trx.selectFrom("workspaces").select("id").where("project_id", "=", projectId);
        await trx.updateTable("workspace_checkouts")
          .set({ deleted_at: h.nowMs(), updated_at: h.nowMs() })
          .where("target_id", "=", "local")
          .where("deleted_at", "is", null)
          .where("workspace_id", "in", workspaceIds)
          .execute();
        await trx.deleteFrom("preview_links")
          .where("project_id", "=", projectId)
          .where("target_id", "=", "local")
          .execute();
        // Schedules run the same command, cwd mode and directory on the machine.
        await trx.updateTable("scheduled_tasks")
          .set({ target: targetId })
          .where("project_id", "=", projectId)
          .where("target", "=", "local")
          .execute();
      });
    },

    // Deliberately unscoped: the notification importer runs without a request
    // context and must DERIVE ownership from the mapped local project rather
    // than trust any worker-supplied tenant id. Legacy blank solo-mode rows are
    // normalized to the canonical "local" owner when storage opens.
    getOwnerId: async (projectId) => {
      const row = await kdb.selectFrom("projects").select("user_id").where("id", "=", projectId).executeTakeFirst();
      return row?.user_id;
    },
  },

  settings: {
    get: async (key) => {
      const row = await kdb.selectFrom("global_settings").select("value").where("key", "=", key).executeTakeFirst();
      return row?.value;
    },

    set: async (key, value) => {
      await kdb.insertInto("global_settings").values({ key, value })
        .onConflict((oc) => oc.column("key").doUpdateSet({ value }))
        .execute();
    },

    delete: async (key) => {
      await kdb.deleteFrom("global_settings").where("key", "=", key).execute();
    },

    getOrCreate: async (key, factory) => {
      const existing = await kdb.selectFrom("global_settings").select("value").where("key", "=", key).executeTakeFirst();
      if (existing) return existing.value;
      const value = factory();
      // INSERT OR IGNORE — the loser of a concurrent race falls through to
      // the re-read below and gets the winner's persisted value.
      await kdb.insertInto("global_settings").values({ key, value })
        .onConflict((oc) => oc.column("key").doNothing())
        .execute();
      const row = await kdb.selectFrom("global_settings").select("value").where("key", "=", key).executeTakeFirstOrThrow();
      return row.value;
    },

    update: async (key, mergeFn) => {
      // MUST run inside a transaction. This method's atomicity promise
      // (types.ts settings.update docstring) comes from read-then-merge-then-
      // write in JS, not from DB-level arbitration. The old inline code was
      // atomic for free — raw better-sqlite3 calls with zero internal awaits
      // ran to completion on one event-loop turn. Every Kysely call is a real
      // Promise, so each await is a microtask yield point EVEN THOUGH the
      // underlying driver is synchronous: two concurrent update() calls can
      // interleave read→read→write→write and silently drop one merge (e.g.
      // two concurrent PUT /api/settings/chat-provider saves losing one
      // user's API-key edit). The transaction serializes the read-modify-
      // write under better-sqlite3 (one connection, transactions execute
      // one-at-a-time).
      //
      // pg-era caveat (see race-audit notes): on postgres a transaction alone
      // does NOT serialize concurrent read-modify-write at default READ
      // COMMITTED isolation — the pg backend will additionally need
      // SELECT ... FOR UPDATE (or equivalent row locking) here.
      return kdb.transaction().execute(async (trx) => {
        const existing = await trx.selectFrom("global_settings").select("value").where("key", "=", key).executeTakeFirst();
        const next = mergeFn(existing?.value);
        await trx.insertInto("global_settings").values({ key, value: next })
          .onConflict((oc) => oc.column("key").doUpdateSet({ value: next }))
          .execute();
        return next;
      });
    },
  },

  userSettings: {
    get: async (userId, key) => {
      const row = await kdb.selectFrom("user_settings").select("value")
        .where("user_id", "=", userId).where("key", "=", key)
        .executeTakeFirst();
      return row?.value;
    },

    set: async (userId, key, value) => {
      await kdb.insertInto("user_settings").values({ user_id: userId, key, value })
        .onConflict((oc) => oc.columns(["user_id", "key"]).doUpdateSet({ value }))
        .execute();
    },

    update: async (userId, key, mergeFn) => {
      // Same transactional read-modify-write as settings.update above (see
      // that method's comment for why the transaction is load-bearing and
      // the pg-era FOR UPDATE caveat).
      return kdb.transaction().execute(async (trx) => {
        const existing = await trx.selectFrom("user_settings").select("value")
          .where("user_id", "=", userId).where("key", "=", key)
          .executeTakeFirst();
        const next = mergeFn(existing?.value);
        await trx.insertInto("user_settings").values({ user_id: userId, key, value: next })
          .onConflict((oc) => oc.columns(["user_id", "key"]).doUpdateSet({ value: next }))
          .execute();
        return next;
      });
    },

    listByKey: async (key) => {
      const rows = await kdb.selectFrom("user_settings").select(["user_id", "value"])
        .where("key", "=", key).execute();
      return rows.map((row) => ({ userId: row.user_id, value: row.value }));
    },

    deleteKeyForAllUsers: async (key) => {
      const result = await kdb.deleteFrom("user_settings").where("key", "=", key).executeTakeFirst();
      return Number(result.numDeletedRows);
    },
  },
});
