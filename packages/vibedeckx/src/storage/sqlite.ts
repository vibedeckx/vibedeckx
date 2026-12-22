import Database from "better-sqlite3";
import type { Database as BetterSqlite3Database } from "better-sqlite3";
import { Kysely, SqliteDialect } from "kysely";
import { mkdir } from "fs/promises";
import path from "path";
import crypto from "crypto";
import type { Storage } from "./types.js";
import type { DB } from "./schema.js";
import {
  isCorruptionError,
  maintainHeadBackup,
  quarantineCorruptDatabase,
  restoreLatestHeadBackup,
} from "./head-backup.js";
import { sqliteHelpers } from "./dialect.js";
import { DatabaseTooNewError, SCHEMA_GENERATION } from "./schema-generation.js";

export { DatabaseTooNewError, EXIT_DATABASE_TOO_NEW, SCHEMA_GENERATION } from "./schema-generation.js";
import { registerContentMatchFunction } from "../session-content-search.js";
import { sessionUrlAlias } from "../remote-ids.js";
import { createScheduledRepos } from "./repositories/scheduled.js";
import { createCoreRepos } from "./repositories/core.js";
import { createRemoteServerRepos } from "./repositories/remote-servers.js";
import { createExecutorRepos } from "./repositories/executors.js";
import { createAgentSessionRepos } from "./repositories/agent-sessions.js";
import { createWorkspaceRepos } from "./repositories/workspace.js";
import { createCrossRemoteAuditRepo } from "./repositories/cross-remote-audit.js";
import { createLlmUsageRepo } from "./repositories/llm-usage.js";
import { createWorkerRolloutRepo } from "./repositories/worker-rollout.js";
import { createSessionRemoteGrantRepo } from "./repositories/session-remote-grants.js";
import { createPreviewLinkRepo } from "./repositories/preview-links.js";
import { createSessionRemoteTouchRepo } from "./repositories/session-remote-touches.js";
import { createSessionRetentionHoldRepo } from "./repositories/session-retention-holds.js";
import { createMergeTargetsRepo } from "./repositories/merge-targets.js";
import { createSearchCacheRepos } from "./repositories/search-cache.js";
import { createWorkflowRunRepos } from "./repositories/workflow-runs.js";
import { createTurnSnapshotRepos } from "./repositories/turn-snapshots.js";
import { createWorkflowRunStepRepos } from "./repositories/workflow-run-steps.js";
import { createNotificationRepos } from "./repositories/notifications.js";
import { createProjectChatRepos } from "./repositories/project-chat.js";
import { createWorkspaceRegistryRepo } from "./repositories/workspace-registry.js";

/** Rows whose `workspace_checkout_id` points at a checkout that no longer exists. */
export interface DanglingCheckoutReport {
  sessions: number;
  mappings: number;
}

export const countDanglingCheckoutBindings = (db: BetterSqlite3Database): DanglingCheckoutReport => {
  const scalar = (sql: string) => Number((db.prepare(sql).get() as { count: number }).count);
  return {
    sessions: scalar(`SELECT count(*) AS count FROM agent_sessions s
      LEFT JOIN workspace_checkouts c ON c.id = s.workspace_checkout_id
      WHERE s.workspace_checkout_id IS NOT NULL AND c.id IS NULL`),
    mappings: scalar(`SELECT count(*) AS count FROM remote_session_mappings m
      LEFT JOIN workspace_checkouts c ON c.id = m.workspace_checkout_id
      WHERE m.workspace_checkout_id IS NOT NULL AND c.id IS NULL`),
  };
};

/**
 * Phase 7: promote `workspace_checkout_id` from a convention to a real foreign
 * key on both session tables.
 *
 * Three properties this migration must preserve, each of which dictates part of
 * the shape below:
 *
 * 1. **It refuses rather than destroys.** A dangling binding cannot be made
 *    valid by a schema change, and nulling it would silently discard the only
 *    record of where a session ran. The preflight reports and leaves the
 *    database on the pre-FK schema; reads keep working through the legacy
 *    snapshot fallback either way.
 * 2. **The new table is built before the old one is dropped.** `ALTER TABLE
 *    ... RENAME` rewrites REFERENCES clauses in *other* tables, so renaming
 *    `agent_sessions` out of the way would silently re-point its three child
 *    tables (entries, instruction deliveries, turn snapshots) at the temporary
 *    table. Creating the replacement first and renaming it into place leaves
 *    those children pointing at the name they always referenced.
 * 3. **The key is deferred.** Deleting a project cascades to `agent_sessions`
 *    *and*, by a separate path, to `workspaces` → `workspace_checkouts`. With
 *    an immediate key the outcome would depend on which cascade SQLite happens
 *    to run first; deferring the check to COMMIT makes it depend only on the
 *    end state, where both sides are gone.
 *
 * `workspace_checkout_id` stays nullable on purpose — see the plan's Phase 7
 * decision: legacy snapshot fallback is permanently supported, so a row that
 * cannot be bound is expected, not a defect.
 */
const tightenWorkspaceCheckoutForeignKeys = (db: BetterSqlite3Database): void => {
  const ddl = (table: string) => (db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(table) as { sql: string } | undefined)?.sql ?? "";
  const bound = (table: string) => /REFERENCES\s+workspace_checkouts/i.test(ddl(table));
  if (bound("agent_sessions") && bound("remote_session_mappings")) return;

  /**
   * Dropping a table drops its indexes with it, including ones added by later
   * migration steps this function knows nothing about. Replaying the captured
   * DDL keeps the rebuild correct as indexes are added over time, instead of
   * silently losing whichever ones a hard-coded list forgot.
   */
  const indexDdl = (table: string) => (db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL",
  ).all(table) as { sql: string }[]).map((row) => row.sql);

  const dangling = countDanglingCheckoutBindings(db);
  if (dangling.sessions > 0 || dangling.mappings > 0) {
    console.warn(
      "[Storage] Refusing to add the workspace_checkout foreign key: "
      + `${dangling.sessions} session(s) and ${dangling.mappings} remote mapping(s) reference a checkout that no longer exists. `
      + "Resolve or clear those bindings, then restart to complete the migration.",
    );
    return;
  }

  const sessionIndexes = indexDdl("agent_sessions");
  const mappingIndexes = indexDdl("remote_session_mappings");

  db.transaction(() => {
    if (!bound("agent_sessions")) {
      // Columns are copied by name, from the intersection of what the old
      // table actually has and what the new DDL declares: a column a later
      // migration added (the lifecycle set below) must survive this rebuild
      // with its data, and the replayed index DDL must find it. Columns the
      // new DDL declares but the old table lacks simply take their defaults.
      const newDdlColumns = [
        "id", "project_id", "branch", "workspace_checkout_id", "status", "permission_mode", "agent_type",
        "title", "model", "created_at", "updated_at", "activity_at", "last_user_message_at",
        "last_completed_at", "favorited_at", "native_session_id", "history_epoch",
        "branched_from_session_id", "branched_from_entry_index",
        "lifecycle_state", "purpose", "owner_kind", "owner_id", "prepare_operation_id",
        "pending_expires_at", "activated_at", "expired_reason", "expired_at",
        "activation_key", "activation_content_hash", "activation_content_json",
        "activation_lease_owner", "activation_lease_expires_at", "activation_attempt",
        "activation_user_entry_index", "activation_error_code",
      ];
      const existing = new Set((db.prepare("PRAGMA table_info(agent_sessions)").all() as { name: string }[]).map((c) => c.name));
      const copied = newDdlColumns.filter((c) => existing.has(c)).join(", ");
      db.exec(`
        CREATE TABLE agent_sessions_fk_new (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          branch TEXT NOT NULL DEFAULT '',
          workspace_checkout_id TEXT DEFAULT NULL,
          status TEXT NOT NULL DEFAULT 'running',
          permission_mode TEXT DEFAULT 'edit',
          agent_type TEXT DEFAULT 'claude-code',
          title TEXT DEFAULT NULL,
          model TEXT DEFAULT NULL,
          created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
          updated_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
          activity_at INTEGER DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)),
          last_user_message_at INTEGER DEFAULT NULL,
          last_completed_at INTEGER DEFAULT NULL,
          favorited_at INTEGER DEFAULT NULL,
          native_session_id TEXT DEFAULT NULL,
          history_epoch INTEGER NOT NULL DEFAULT 0,
          branched_from_session_id TEXT DEFAULT NULL,
          branched_from_entry_index INTEGER DEFAULT NULL,
          lifecycle_state TEXT NOT NULL DEFAULT 'active',
          purpose TEXT NOT NULL DEFAULT 'interactive',
          owner_kind TEXT DEFAULT NULL,
          owner_id TEXT DEFAULT NULL,
          prepare_operation_id TEXT DEFAULT NULL,
          pending_expires_at INTEGER DEFAULT NULL,
          activated_at INTEGER DEFAULT NULL,
          expired_reason TEXT DEFAULT NULL,
          expired_at INTEGER DEFAULT NULL,
          activation_key TEXT DEFAULT NULL,
          activation_content_hash TEXT DEFAULT NULL,
          activation_content_json TEXT DEFAULT NULL,
          activation_lease_owner TEXT DEFAULT NULL,
          activation_lease_expires_at INTEGER DEFAULT NULL,
          activation_attempt INTEGER NOT NULL DEFAULT 0,
          activation_user_entry_index INTEGER DEFAULT NULL,
          activation_error_code TEXT DEFAULT NULL,
          FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
          FOREIGN KEY (workspace_checkout_id) REFERENCES workspace_checkouts(id)
            DEFERRABLE INITIALLY DEFERRED
        );
        INSERT INTO agent_sessions_fk_new (${copied})
          SELECT ${copied} FROM agent_sessions;
        DROP TABLE agent_sessions;
        ALTER TABLE agent_sessions_fk_new RENAME TO agent_sessions;
      `);
      for (const sql of sessionIndexes) db.exec(sql);
    }

    if (!bound("remote_session_mappings")) {
      db.exec(`
        CREATE TABLE remote_session_mappings_fk_new (
          local_session_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          remote_server_id TEXT NOT NULL,
          remote_session_id TEXT NOT NULL,
          branch TEXT,
          workspace_checkout_id TEXT DEFAULT NULL,
          title_resolved INTEGER NOT NULL DEFAULT 0,
          notification_sync_start TEXT NOT NULL DEFAULT 'from_now',
          notification_watch_until INTEGER,
          FOREIGN KEY (workspace_checkout_id) REFERENCES workspace_checkouts(id)
            DEFERRABLE INITIALLY DEFERRED
        );
        INSERT INTO remote_session_mappings_fk_new
          (local_session_id, project_id, remote_server_id, remote_session_id, branch,
           workspace_checkout_id, title_resolved, notification_sync_start, notification_watch_until)
          SELECT local_session_id, project_id, remote_server_id, remote_session_id, branch,
                 workspace_checkout_id, title_resolved, notification_sync_start, notification_watch_until
            FROM remote_session_mappings;
        DROP TABLE remote_session_mappings;
        ALTER TABLE remote_session_mappings_fk_new RENAME TO remote_session_mappings;
      `);
      for (const sql of mappingIndexes) db.exec(sql);
    }
  })();

  console.log("[Storage] workspace_checkout foreign keys are now enforced.");
};

export const readSchemaGeneration = (db: BetterSqlite3Database): number =>
  db.pragma("user_version", { simple: true }) as number;

const createDatabase = (dbPath: string): BetterSqlite3Database => {
  const db = new Database(dbPath);
  try {
    // Before any migration touches it.
    const generation = readSchemaGeneration(db);
    if (generation > SCHEMA_GENERATION) {
      throw new DatabaseTooNewError(dbPath, generation, SCHEMA_GENERATION);
    }
    initializeSchema(db);
    if (generation < SCHEMA_GENERATION) db.pragma(`user_version = ${SCHEMA_GENERATION}`);
    return db;
  } catch (err) {
    // Close before rethrowing so the corruption self-heal in
    // createSqliteStorage can rename the file (an open handle blocks the
    // rename on Windows).
    try { db.close(); } catch { /* already unusable */ }
    throw err;
  }
};

const initializeSchema = (db: BetterSqlite3Database): void => {
  db.pragma("journal_mode = WAL");
  // Disable FK enforcement during schema creation/migration to avoid errors
  // when DROP TABLE + recreate migrations run on existing databases with FK references
  db.pragma("foreign_keys = OFF");
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT,
      remote_path TEXT,
      is_remote INTEGER DEFAULT 0,
      remote_url TEXT,
      remote_api_key TEXT,
      remote_project_id TEXT,
      user_id TEXT NOT NULL DEFAULT 'local',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      branch TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('creating', 'ready', 'deleting', 'error', 'archived')),
      error TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      UNIQUE(project_id, branch),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS workspace_checkouts (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      worktree_path TEXT NOT NULL,
      path_source TEXT NOT NULL DEFAULT 'local' CHECK (path_source IN ('local', 'reported', 'conventional')),
      expected_branch TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('creating', 'ready', 'deleting', 'error')),
      error TEXT,
      deleted_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_workspaces_project_status
      ON workspaces(project_id, status, branch);
    CREATE INDEX IF NOT EXISTS idx_workspace_checkouts_workspace_status
      ON workspace_checkouts(workspace_id, status, target_id);

    CREATE TABLE IF NOT EXISTS project_chat_threads (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      title TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      archived_at INTEGER,
      create_request_id TEXT,
      create_payload_hash TEXT,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_project_chat_threads_project_user_updated_id
      ON project_chat_threads(project_id, user_id, updated_at DESC, id DESC);

    DROP INDEX IF EXISTS idx_project_chat_threads_project_user_updated;

    CREATE TABLE IF NOT EXISTS project_chat_messages (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      type TEXT NOT NULL CHECK (type IN (
        'user', 'assistant', 'system', 'tool_use', 'tool_result',
        'tool_approval_request', 'operation', 'error', 'turn_end'
      )),
      content TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(thread_id, sequence),
      FOREIGN KEY (thread_id) REFERENCES project_chat_threads(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS project_chat_work_items (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      user_message_id TEXT NOT NULL UNIQUE,
      content TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN (
        'accepted', 'running', 'completed', 'stopped', 'failed'
      )),
      attempt INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (thread_id) REFERENCES project_chat_threads(id) ON DELETE CASCADE,
      FOREIGN KEY (user_message_id) REFERENCES project_chat_messages(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_project_chat_work_items_thread_status_created_id
      ON project_chat_work_items(thread_id, status, created_at, id);

    CREATE INDEX IF NOT EXISTS idx_project_chat_work_items_recovery
      ON project_chat_work_items(status, created_at, id, thread_id);

    CREATE TABLE IF NOT EXISTS project_chat_context_refs (
      thread_id TEXT NOT NULL,
      entity_type TEXT NOT NULL CHECK (entity_type IN (
        'task', 'workspace', 'agent_session', 'schedule', 'schedule_run'
      )),
      entity_id TEXT NOT NULL,
      last_referenced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (thread_id, entity_type, entity_id),
      FOREIGN KEY (thread_id) REFERENCES project_chat_threads(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_project_chat_context_refs_thread_recency
      ON project_chat_context_refs(thread_id, last_referenced_at DESC, entity_type, entity_id);

    CREATE TABLE IF NOT EXISTS project_chat_operations (
      id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 512),
      thread_id TEXT NOT NULL CHECK (length(thread_id) BETWEEN 1 AND 512),
      project_id TEXT NOT NULL CHECK (length(project_id) BETWEEN 1 AND 512),
      user_id TEXT NOT NULL CHECK (length(user_id) BETWEEN 1 AND 512),
      kind TEXT NOT NULL CHECK (kind IN (
        'task_create', 'task_update', 'agent_session_create',
        'agent_instruction', 'schedule_run', 'workspace_selection'
      )),
      payload_version INTEGER NOT NULL CHECK (payload_version = 1),
      status TEXT NOT NULL CHECK (status IN (
        'pending', 'resolving', 'running', 'completed', 'failed'
      )),
      entity_type TEXT CHECK (entity_type IS NULL OR entity_type IN (
        'task', 'workspace', 'agent_session', 'schedule', 'schedule_run'
      )),
      entity_id TEXT CHECK (entity_id IS NULL OR length(entity_id) BETWEEN 1 AND 512),
      idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 512),
      payload TEXT NOT NULL CHECK (
        length(payload) <= 32768 AND json_valid(payload)
        AND coalesce(json_type(payload, '$.version') = 'integer', 0)
        AND coalesce(json_type(payload, '$.kind') = 'text', 0)
        AND json_extract(payload, '$.version') = payload_version
        AND json_extract(payload, '$.kind') = kind
      ),
      error TEXT CHECK (error IS NULL OR length(error) <= 1024),
      retry_count INTEGER NOT NULL DEFAULT 0,
      next_retry_at INTEGER,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(thread_id, idempotency_key),
      FOREIGN KEY (thread_id) REFERENCES project_chat_threads(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_project_chat_operations_thread_status_created_id
      ON project_chat_operations(thread_id, status, created_at, id);

    CREATE TABLE IF NOT EXISTS executors (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      name TEXT NOT NULL,
      command TEXT NOT NULL,
      executor_type TEXT DEFAULT 'command',
      prompt_provider TEXT,
      cwd TEXT,
      pty INTEGER DEFAULT 1,
      position INTEGER DEFAULT 0,
      disabled_targets TEXT DEFAULT '[]',
      lifecycle TEXT NOT NULL DEFAULT 'oneshot',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS executor_processes (
      id TEXT PRIMARY KEY,
      executor_id TEXT NOT NULL,
      pid INTEGER,
      status TEXT NOT NULL DEFAULT 'running',
      exit_code INTEGER,
      started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      finished_at TIMESTAMP,
      FOREIGN KEY (executor_id) REFERENCES executors(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS remote_executor_processes (
      local_process_id TEXT PRIMARY KEY,
      remote_server_id TEXT NOT NULL,
      remote_url TEXT NOT NULL,
      remote_api_key TEXT NOT NULL,
      remote_process_id TEXT NOT NULL,
      executor_id TEXT NOT NULL,
      project_id TEXT,
      branch TEXT,
      started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS machine_identity (
      machine_id TEXT PRIMARY KEY,
      public_key TEXT NOT NULL,
      user_id TEXT NOT NULL DEFAULT 'local',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      last_seen_at TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS agent_sessions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      branch TEXT NOT NULL DEFAULT '',
      workspace_checkout_id TEXT DEFAULT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      title TEXT DEFAULT NULL,
      -- Per-session agent model, e.g. 'opus' or 'gpt-5.6-sol'. NULL = use the
      -- CLI's own default (no flag is passed). Never validated: an unknown
      -- name is passed to the CLI and fails there.
      model TEXT DEFAULT NULL,
      -- Millisecond-precision timestamps. CURRENT_TIMESTAMP is seconds-only,
      -- which lets two sessions tie on updated_at within the same second and
      -- corrupts the ordering used by getLatestByBranch. The 'YYYY-MM-DD
      -- HH:MM:SS.fff' format remains lex-sortable (and lex-comparable with
      -- existing seconds-only rows, which correctly sort earlier).
      created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      activity_at INTEGER DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)),
      -- Branch activity tracking (epoch ms). NULL = event has not occurred.
      -- Drives the workspace-status derivation; see plans/branch-activity-refactor.md.
      last_user_message_at INTEGER DEFAULT NULL,
      last_completed_at INTEGER DEFAULT NULL,
      history_epoch INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS agent_instruction_deliveries (
      session_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 512),
      content_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'sent')),
      claim_token TEXT,
      owner_token TEXT,
      lease_expires_at INTEGER,
      created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      PRIMARY KEY (session_id, idempotency_key),
      FOREIGN KEY (session_id) REFERENCES agent_sessions(id) ON DELETE CASCADE
    );
    -- Note: idx_agent_sessions_project_branch and idx_agent_sessions_updated_at
    -- are created AFTER the agent_sessions column migrations (see below), so
    -- existing databases that predate the updated_at column don't fail here.

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL DEFAULT 'todo',
      priority TEXT NOT NULL DEFAULT 'medium',
      position INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS rules (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      branch TEXT,
      name TEXT NOT NULL,
      content TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      position INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS commands (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      branch TEXT,
      name TEXT NOT NULL,
      content TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS global_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS remote_servers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT UNIQUE,
      api_key TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS project_remotes (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      remote_server_id TEXT NOT NULL REFERENCES remote_servers(id),
      remote_path TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      UNIQUE(project_id, remote_server_id)
    );

    -- Persists the in-memory remoteSessionMap so server restarts don't break
    -- existing remote-prefixed session URLs. URL/api key are NOT stored here —
    -- always derived from project_remotes(project_id, remote_server_id) at
    -- hydration time, so rotating an api key in project_remotes naturally
    -- propagates without needing to update this table.
    CREATE TABLE IF NOT EXISTS remote_session_mappings (
      local_session_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      remote_server_id TEXT NOT NULL,
      remote_session_id TEXT NOT NULL,
      branch TEXT,
      workspace_checkout_id TEXT DEFAULT NULL,
      title_resolved INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS remote_session_creation_intents (
      local_session_id TEXT PRIMARY KEY,
      remote_session_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      remote_server_id TEXT NOT NULL,
      branch TEXT,
      remote_path TEXT NOT NULL,
      permission_mode TEXT NOT NULL CHECK (permission_mode IN ('plan', 'edit')),
      agent_type TEXT,
      model TEXT,
      force INTEGER NOT NULL DEFAULT 0,
      user_id TEXT,
      operation_kind TEXT NOT NULL DEFAULT 'new' CHECK (operation_kind IN ('new', 'branch')),
      source_remote_session_id TEXT,
      up_to_entry_index INTEGER,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed')),
      error TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      UNIQUE(remote_server_id, remote_session_id),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_remote_session_creation_intents_pending
      ON remote_session_creation_intents(status, remote_server_id, updated_at);

    -- Per-session cross-remote allowlist. The machine tier
    -- (remote_servers.cross_remote_access) is the ceiling; this table is what
    -- the agent of one session may actually reach. No FK on session_id:
    -- remote- prefixed sessions live only in remote_session_mappings /
    -- creation intents, so half the keys would have nothing to point at.
    CREATE TABLE IF NOT EXISTS agent_session_remote_grants (
      session_id TEXT NOT NULL,
      remote_server_id TEXT NOT NULL REFERENCES remote_servers(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL,
      granted_at TEXT NOT NULL,
      PRIMARY KEY (session_id, remote_server_id)
    );

    CREATE INDEX IF NOT EXISTS idx_session_remote_grants_session
      ON agent_session_remote_grants(session_id);

    -- Who owned a deleted remote server. A worker still pinned to that remote
    -- may follow a new token of the SAME owner without --force; with no row
    -- (or another owner) the pin keeps blocking. Written by
    -- remoteServers.delete in repository code.
    CREATE TABLE IF NOT EXISTS remote_server_tombstones (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      deleted_at TEXT NOT NULL
    );

    -- Preview links (docs/preview-links-design.md): the slug is the hostname
    -- label that serves localhost:<port> of target_id ("local" or a remote
    -- server id; no FK so the local sentinel fits — remoteServers.delete
    -- removes a machine's rows in repository code).
    CREATE TABLE IF NOT EXISTS preview_links (
      slug TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      target_id TEXT NOT NULL,
      port INTEGER NOT NULL,
      user_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      UNIQUE (project_id, target_id, port)
    );

    CREATE TABLE IF NOT EXISTS remote_reviewer_creation_intents (
      local_reviewer_session_id TEXT PRIMARY KEY,
      remote_reviewer_session_id TEXT NOT NULL,
      remote_run_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      remote_server_id TEXT NOT NULL,
      branch TEXT,
      remote_path TEXT NOT NULL,
      source_remote_session_id TEXT NOT NULL,
      review_focus TEXT,
      source_turn_end_index INTEGER,
      review_span TEXT NOT NULL CHECK (review_span IN ('this_turn', 'session_start')),
      review_context_mode TEXT CHECK (review_context_mode IN ('briefed', 'blind')),
      loop_max_rounds INTEGER,
      agent_type TEXT NOT NULL,
      intent_brief TEXT,
      user_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed')),
      error TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      UNIQUE(remote_server_id, remote_reviewer_session_id),
      UNIQUE(remote_server_id, remote_run_id),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_remote_reviewer_creation_intents_pending
      ON remote_reviewer_creation_intents(status, remote_server_id, updated_at);

    -- Audit trail for cross-remote MCP gateway calls (one remote diagnosing
    -- another through the server-side gateway). No FK to remote_servers:
    -- audit rows must outlive deletion of the remote they describe. seq is
    -- the sort key (not created_at) because datetime('now') has one-second
    -- resolution and audit rows can be inserted multiple times per second.
    CREATE TABLE IF NOT EXISTS cross_remote_audit (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      source_remote_id TEXT,
      target_remote_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      args_summary TEXT NOT NULL,
      exit_code INTEGER,
      duration_ms INTEGER NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_cross_remote_audit_target ON cross_remote_audit(target_remote_id, seq);

    -- One row per hub-side model call (usage/ meters every model the chat
    -- registry hands out). The authoritative ledger for usage limits and,
    -- later, billing — Langfuse traces are observability only. cost_nanousd
    -- is integer USD×1e9 so sums stay exact; NULL when the provider reported
    -- no cost and no price is known. cost_source: 'actual' (provider-billed,
    -- e.g. AI Gateway) | 'estimated' (local price table).
    CREATE TABLE IF NOT EXISTS llm_usage (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL,
      feature TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      resolved_provider TEXT,
      key_source TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      cached_input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      reasoning_tokens INTEGER NOT NULL,
      cost_nanousd INTEGER,
      cost_source TEXT,
      generation_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_llm_usage_user_time ON llm_usage(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_llm_usage_time ON llm_usage(created_at);

    -- What happened to worker rollouts (operator only, /api/admin/worker-rollout):
    -- rollbacks workers reported, halts, and stable confirmations. seq is the
    -- cursor external alerting reads from. The machine's name is a snapshot and
    -- there is no FK: the history outlives a removed machine.
    CREATE TABLE IF NOT EXISTS worker_rollout_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      version TEXT NOT NULL,
      server_id TEXT,
      server_name TEXT,
      rolled_back_at INTEGER,
      detail TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_worker_rollout_events_kind ON worker_rollout_events(kind, version, server_id);

    -- Briefly served "which machines has this session touched?" before that
    -- moved to agent_session_remote_touches; the audit is time-pruned now and
    -- no longer read by session.
    DROP INDEX IF EXISTS idx_cross_remote_audit_session;

    -- Which machines a session's calls actually ran on through the cross-remote
    -- gateway: one row per (session, machine), refreshed on every call. The
    -- grants table above says where the agent MAY go; this says where it WENT,
    -- which is where its artifacts (a screenshot in another box's /tmp) live —
    -- artifact-read-targets.ts reads it on every artifact hover. Kept apart from
    -- cross_remote_audit because the lifetimes differ: the audit is pruned by
    -- age, while this lives exactly as long as its session (every session
    -- delete path calls deleteSessionSideRows). No FK on session_id, for the
    -- same reason as the grants table.
    CREATE TABLE IF NOT EXISTS agent_session_remote_touches (
      session_id TEXT NOT NULL,
      remote_server_id TEXT NOT NULL REFERENCES remote_servers(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL,
      last_used_at TEXT NOT NULL,
      PRIMARY KEY (session_id, remote_server_id)
    );

    -- What keeps a session out of the retention sweep besides a star: one row
    -- per (session, holder) — today a schedule proposed from that session.
    -- Owned by the machine the session lives on (the hub pushes the whole set
    -- to a worker), since retention runs there. Retention-only: a manual
    -- delete still goes through and removes the rows via deleteSessionSideRows.
    -- No FK on session_id, for the same reason as the grants table.
    CREATE TABLE IF NOT EXISTS agent_session_retention_holds (
      session_id TEXT NOT NULL,
      holder_kind TEXT NOT NULL,
      holder_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (session_id, holder_kind, holder_id)
    );
  `);

  // The original registry schema made (target_id, worktree_path) globally
  // unique. The same physical checkout can legitimately be represented by
  // multiple project aliases, so that constraint caused the second project to
  // fail permanently. SQLite cannot drop a table constraint in place; rebuild
  // only databases that still carry the old declaration.
  const workspaceCheckoutsTable = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_checkouts'",
  ).get() as { sql: string } | undefined;
  if (/UNIQUE\s*\(\s*target_id\s*,\s*worktree_path\s*\)/i.test(workspaceCheckoutsTable?.sql ?? "")) {
    db.transaction(() => db.exec(`
      ALTER TABLE workspace_checkouts RENAME TO workspace_checkouts_global_path_unique;
      CREATE TABLE workspace_checkouts (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        expected_branch TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('creating', 'ready', 'deleting', 'error')),
        error TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
        UNIQUE(workspace_id, target_id),
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );
      INSERT INTO workspace_checkouts
        (id, workspace_id, target_id, worktree_path, expected_branch, status, error, created_at, updated_at)
      SELECT id, workspace_id, target_id, worktree_path, expected_branch, status, error, created_at, updated_at
        FROM workspace_checkouts_global_path_unique;
      DROP TABLE workspace_checkouts_global_path_unique;
      CREATE INDEX idx_workspace_checkouts_workspace_status
        ON workspace_checkouts(workspace_id, status, target_id);
    `))();
  }

  // Workspace checkout lifecycle migration: explicit deletion leaves a
  // tombstone, and recreating the same workspace/target gets a new checkout
  // identity. Rebuild both tables together because SQLite cannot alter either
  // CHECK constraints or table-level UNIQUE constraints in place.
  const workspaceTable = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspaces'",
  ).get() as { sql: string } | undefined;
  const checkoutTable = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_checkouts'",
  ).get() as { sql: string } | undefined;
  const checkoutColumns = db.prepare("PRAGMA table_info(workspace_checkouts)").all() as { name: string }[];
  const hasCheckoutDeletedAt = checkoutColumns.some((column) => column.name === "deleted_at");
  const hasCheckoutPathSource = checkoutColumns.some((column) => column.name === "path_source");
  const needsWorkspaceLifecycleMigration = !/['\"]archived['\"]/i.test(workspaceTable?.sql ?? "")
    || !hasCheckoutDeletedAt
    || /UNIQUE\s*\(\s*workspace_id\s*,\s*target_id\s*\)/i.test(checkoutTable?.sql ?? "");
  if (needsWorkspaceLifecycleMigration) {
    const copyDeletedAt = hasCheckoutDeletedAt ? "deleted_at" : "NULL";
    const copyPathSource = hasCheckoutPathSource
      ? "path_source"
      : "CASE WHEN target_id = 'local' THEN 'local' ELSE 'conventional' END";
    db.transaction(() => db.exec(`
      ALTER TABLE workspace_checkouts RENAME TO workspace_checkouts_lifecycle_legacy;
      ALTER TABLE workspaces RENAME TO workspaces_lifecycle_legacy;
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        branch TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK (status IN ('creating', 'ready', 'deleting', 'error', 'archived')),
        error TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
        UNIQUE(project_id, branch),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
      CREATE TABLE workspace_checkouts (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        path_source TEXT NOT NULL DEFAULT 'local' CHECK (path_source IN ('local', 'reported', 'conventional')),
        expected_branch TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('creating', 'ready', 'deleting', 'error')),
        error TEXT,
        deleted_at TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );
      INSERT INTO workspaces (id, project_id, branch, status, error, created_at, updated_at)
        SELECT id, project_id, branch, status, error, created_at, updated_at
        FROM workspaces_lifecycle_legacy;
      INSERT INTO workspace_checkouts
        (id, workspace_id, target_id, worktree_path, path_source, expected_branch, status, error, deleted_at, created_at, updated_at)
        SELECT id, workspace_id, target_id, worktree_path, ${copyPathSource}, expected_branch, status, error,
               ${copyDeletedAt}, created_at, updated_at
        FROM workspace_checkouts_lifecycle_legacy;
      DROP TABLE workspace_checkouts_lifecycle_legacy;
      DROP TABLE workspaces_lifecycle_legacy;
      CREATE INDEX idx_workspaces_project_status
        ON workspaces(project_id, status, branch);
      CREATE INDEX idx_workspace_checkouts_workspace_status
        ON workspace_checkouts(workspace_id, status, target_id);
      CREATE UNIQUE INDEX idx_workspace_checkouts_active_target
        ON workspace_checkouts(workspace_id, target_id) WHERE deleted_at IS NULL;
    `))();
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_checkouts_active_target
      ON workspace_checkouts(workspace_id, target_id) WHERE deleted_at IS NULL;
  `);
  const checkoutPathSourceColumns = db.prepare("PRAGMA table_info(workspace_checkouts)").all() as { name: string }[];
  if (!checkoutPathSourceColumns.some((column) => column.name === "path_source")) {
    db.exec("ALTER TABLE workspace_checkouts ADD COLUMN path_source TEXT NOT NULL DEFAULT 'local' CHECK (path_source IN ('local', 'reported', 'conventional'))");
    db.exec("UPDATE workspace_checkouts SET path_source = 'conventional' WHERE target_id <> 'local'");
  }

  // Migration: project_remotes.worktrees_synced_at — evidence that the hub has
  // seen a remote's complete worktree list (see workspace-health.ts).
  const projectRemoteColumns = db.prepare("PRAGMA table_info(project_remotes)").all() as { name: string }[];
  if (!projectRemoteColumns.some((column) => column.name === "worktrees_synced_at")) {
    db.exec("ALTER TABLE project_remotes ADD COLUMN worktrees_synced_at TEXT DEFAULT NULL");
  }

  const remoteCreationIntentColumns = db.prepare("PRAGMA table_info(remote_session_creation_intents)").all() as { name: string }[];
  if (!remoteCreationIntentColumns.some((column) => column.name === "operation_kind")) {
    db.exec("ALTER TABLE remote_session_creation_intents ADD COLUMN operation_kind TEXT NOT NULL DEFAULT 'new' CHECK (operation_kind IN ('new', 'branch'))");
  }
  if (!remoteCreationIntentColumns.some((column) => column.name === "source_remote_session_id")) {
    db.exec("ALTER TABLE remote_session_creation_intents ADD COLUMN source_remote_session_id TEXT");
  }
  if (!remoteCreationIntentColumns.some((column) => column.name === "up_to_entry_index")) {
    db.exec("ALTER TABLE remote_session_creation_intents ADD COLUMN up_to_entry_index INTEGER");
  }
  // Prepared-session lifecycle (design §9.2): hub-side durable intent keyed by
  // the caller's operation id, so a lost response replays the same local and
  // remote ids instead of minting a second session.
  if (!remoteCreationIntentColumns.some((column) => column.name === "prepare_operation_id")) {
    db.exec("ALTER TABLE remote_session_creation_intents ADD COLUMN prepare_operation_id TEXT DEFAULT NULL");
    db.exec("ALTER TABLE remote_session_creation_intents ADD COLUMN prepared_at INTEGER DEFAULT NULL");
  }
  // Cross-remote session grants: the frozen first-turn context block (see the
  // column doc in schema.ts).
  if (!remoteCreationIntentColumns.some((column) => column.name === "first_turn_grant_context")) {
    db.exec("ALTER TABLE remote_session_creation_intents ADD COLUMN first_turn_grant_context TEXT DEFAULT NULL");
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_remote_session_creation_intents_prepare_operation
      ON remote_session_creation_intents(prepare_operation_id)
      WHERE prepare_operation_id IS NOT NULL;
  `);

  const instructionDeliveryCols = db.prepare("PRAGMA table_info(agent_instruction_deliveries)").all() as { name: string }[];
  if (!instructionDeliveryCols.some((c) => c.name === "owner_token")) {
    db.exec("ALTER TABLE agent_instruction_deliveries ADD COLUMN owner_token TEXT");
  }
  if (!instructionDeliveryCols.some((c) => c.name === "lease_expires_at")) {
    db.exec("ALTER TABLE agent_instruction_deliveries ADD COLUMN lease_expires_at INTEGER");
  }

  // Project Chat mutation journal v2: persist immutable scope and an
  // independently constrained payload version. Task 5 intermediate databases
  // had neither column, so rebuild and backfill from the authoritative thread.
  const projectChatOperationInfo = db.prepare("PRAGMA table_info(project_chat_operations)").all() as { name: string }[];
  if (!projectChatOperationInfo.some((column) => column.name === "project_id")) {
    db.transaction(() => db.exec(`
      DROP INDEX IF EXISTS idx_project_chat_operations_entity_correlation;
      DROP INDEX IF EXISTS idx_project_chat_operations_thread_status_created_id;
      ALTER TABLE project_chat_operations RENAME TO project_chat_operations_v1;
      CREATE TABLE project_chat_operations (
        id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 512),
        thread_id TEXT NOT NULL CHECK (length(thread_id) BETWEEN 1 AND 512),
        project_id TEXT NOT NULL CHECK (length(project_id) BETWEEN 1 AND 512),
        user_id TEXT NOT NULL CHECK (length(user_id) BETWEEN 1 AND 512),
        kind TEXT NOT NULL CHECK (kind IN (
          'task_create', 'task_update', 'agent_session_create',
          'agent_instruction', 'schedule_run', 'workspace_selection'
        )),
        payload_version INTEGER NOT NULL CHECK (payload_version = 1),
        status TEXT NOT NULL CHECK (status IN (
          'pending', 'resolving', 'running', 'completed', 'failed'
        )),
        entity_type TEXT CHECK (entity_type IS NULL OR entity_type IN (
          'task', 'workspace', 'agent_session', 'schedule', 'schedule_run'
        )),
        entity_id TEXT CHECK (entity_id IS NULL OR length(entity_id) BETWEEN 1 AND 512),
        idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 512),
        payload TEXT NOT NULL CHECK (
          length(payload) <= 32768 AND json_valid(payload)
          AND coalesce(json_type(payload, '$.version') = 'integer', 0)
          AND coalesce(json_type(payload, '$.kind') = 'text', 0)
          AND json_extract(payload, '$.version') = payload_version
          AND json_extract(payload, '$.kind') = kind
        ),
        error TEXT CHECK (error IS NULL OR length(error) <= 1024),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(thread_id, idempotency_key),
        FOREIGN KEY (thread_id) REFERENCES project_chat_threads(id) ON DELETE CASCADE
      );
      INSERT INTO project_chat_operations
        (id, thread_id, project_id, user_id, kind, payload_version, status,
         entity_type, entity_id, idempotency_key, payload, error, created_at, updated_at)
      SELECT operation.id, operation.thread_id, thread.project_id, thread.user_id,
             operation.kind, 1, operation.status, operation.entity_type,
             operation.entity_id, operation.idempotency_key, operation.payload,
             operation.error, operation.created_at, operation.updated_at
        FROM project_chat_operations_v1 operation
        JOIN project_chat_threads thread ON thread.id = operation.thread_id;
      DROP TABLE project_chat_operations_v1;
      CREATE INDEX idx_project_chat_operations_entity_correlation
        ON project_chat_operations(project_id, entity_type, entity_id, status, id);
      CREATE INDEX idx_project_chat_operations_thread_status_created_id
        ON project_chat_operations(thread_id, status, created_at, id);
    `))();
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_project_chat_operations_entity_correlation
      ON project_chat_operations(project_id, entity_type, entity_id, status, id);
    DROP TRIGGER IF EXISTS project_chat_operations_scope_insert;
    DROP TRIGGER IF EXISTS project_chat_operations_scope_update;
    DROP TRIGGER IF EXISTS project_chat_operations_immutable;
    CREATE TRIGGER project_chat_operations_scope_insert
      BEFORE INSERT ON project_chat_operations
      WHEN NOT EXISTS (
        SELECT 1 FROM project_chat_threads thread
         WHERE thread.id = NEW.thread_id
           AND thread.project_id = NEW.project_id
           AND thread.user_id = NEW.user_id
      )
      BEGIN SELECT RAISE(ABORT, 'project chat operation scope mismatch'); END;
    CREATE TRIGGER project_chat_operations_scope_update
      BEFORE UPDATE ON project_chat_operations
      WHEN NOT EXISTS (
        SELECT 1 FROM project_chat_threads thread
         WHERE thread.id = NEW.thread_id
           AND thread.project_id = NEW.project_id
           AND thread.user_id = NEW.user_id
      )
      BEGIN SELECT RAISE(ABORT, 'project chat operation scope mismatch'); END;
    CREATE TRIGGER project_chat_operations_immutable
      BEFORE UPDATE ON project_chat_operations
      WHEN OLD.id != NEW.id OR OLD.thread_id != NEW.thread_id
        OR OLD.project_id != NEW.project_id OR OLD.user_id != NEW.user_id
        OR OLD.kind != NEW.kind OR OLD.payload_version != NEW.payload_version
        OR OLD.idempotency_key != NEW.idempotency_key
      BEGIN SELECT RAISE(ABORT, 'project chat operation immutable fields changed'); END;
  `);
  const projectChatOperationCols = db.prepare("PRAGMA table_info(project_chat_operations)").all() as { name: string }[];
  if (!projectChatOperationCols.some((c) => c.name === "retry_count")) {
    db.exec("ALTER TABLE project_chat_operations ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0");
  }
  if (!projectChatOperationCols.some((c) => c.name === "next_retry_at")) {
    db.exec("ALTER TABLE project_chat_operations ADD COLUMN next_retry_at INTEGER");
  }

  const projectChatThreadInfo = db.prepare("PRAGMA table_info(project_chat_threads)").all() as { name: string }[];
  if (!projectChatThreadInfo.some((column) => column.name === "create_request_id")) {
    db.exec("ALTER TABLE project_chat_threads ADD COLUMN create_request_id TEXT");
  }
  if (!projectChatThreadInfo.some((column) => column.name === "create_payload_hash")) {
    db.exec("ALTER TABLE project_chat_threads ADD COLUMN create_payload_hash TEXT");
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_project_chat_threads_create_request
      ON project_chat_threads(project_id, user_id, create_request_id)
      WHERE create_request_id IS NOT NULL;
  `);

  const projectChatWorkInfo = db.prepare("PRAGMA table_info(project_chat_work_items)").all() as { name: string }[];
  if (!projectChatWorkInfo.some((column) => column.name === "attempt")) {
    db.exec("ALTER TABLE project_chat_work_items ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0");
  }

  // Migration: add title_resolved flag to remote_session_mappings so the
  // local-side AI title generator only fires once per remote session, even
  // across server restarts. Pre-existing rows are marked resolved so we
  // don't retroactively overwrite snippet titles produced by older code.
  const remoteMappingInfo = db.prepare("PRAGMA table_info(remote_session_mappings)").all() as { name: string }[];
  if (!remoteMappingInfo.some(col => col.name === "title_resolved")) {
    db.exec("ALTER TABLE remote_session_mappings ADD COLUMN title_resolved INTEGER NOT NULL DEFAULT 0");
    db.exec("UPDATE remote_session_mappings SET title_resolved = 1");
  }

  // Migration: add pty column to existing executors table if not present
  const tableInfo = db.prepare("PRAGMA table_info(executors)").all() as { name: string }[];
  const hasPtyColumn = tableInfo.some((col) => col.name === "pty");
  if (!hasPtyColumn) {
    db.exec("ALTER TABLE executors ADD COLUMN pty INTEGER DEFAULT 1");
  }

  // Migration: add position column to existing executors table if not present
  const hasPositionColumn = tableInfo.some((col) => col.name === "position");
  if (!hasPositionColumn) {
    db.exec("ALTER TABLE executors ADD COLUMN position INTEGER DEFAULT 0");
    // Initialize positions based on created_at order
    db.exec(`
      UPDATE executors SET position = (
        SELECT COUNT(*) FROM executors e2
        WHERE e2.project_id = executors.project_id
        AND e2.created_at <= executors.created_at
      ) - 1
    `);
  }

  // Migration: add executor_type column to executors table
  const hasExecutorTypeColumn = tableInfo.some((col) => col.name === "executor_type");
  if (!hasExecutorTypeColumn) {
    db.exec("ALTER TABLE executors ADD COLUMN executor_type TEXT DEFAULT 'command'");
  }

  // Migration: add prompt_provider column to executors table
  const hasPromptProviderColumn = tableInfo.some((col) => col.name === "prompt_provider");
  if (!hasPromptProviderColumn) {
    db.exec("ALTER TABLE executors ADD COLUMN prompt_provider TEXT DEFAULT NULL");
  }

  // Migration: add remote project columns to existing projects table if not present
  const projectTableInfo = db.prepare("PRAGMA table_info(projects)").all() as { name: string }[];
  const hasIsRemoteColumn = projectTableInfo.some((col) => col.name === "is_remote");
  if (!hasIsRemoteColumn) {
    db.exec("ALTER TABLE projects ADD COLUMN is_remote INTEGER DEFAULT 0");
    db.exec("ALTER TABLE projects ADD COLUMN remote_url TEXT");
    db.exec("ALTER TABLE projects ADD COLUMN remote_api_key TEXT");
    db.exec("ALTER TABLE projects ADD COLUMN remote_project_id TEXT");
  }

  // Migration: add remote_path column and migrate existing remote projects
  const hasRemotePathColumn = projectTableInfo.some((col) => col.name === "remote_path");
  if (!hasRemotePathColumn) {
    db.exec("ALTER TABLE projects ADD COLUMN remote_path TEXT");
    // Migrate existing remote projects: move path to remote_path, clear path
    db.exec("UPDATE projects SET remote_path = path, path = NULL WHERE is_remote = 1");
  }

  // Migration: add agent_mode and executor_mode columns
  const hasAgentModeColumn = projectTableInfo.some((col) => col.name === "agent_mode");
  if (!hasAgentModeColumn) {
    db.exec("ALTER TABLE projects ADD COLUMN agent_mode TEXT DEFAULT 'local'");
    db.exec("ALTER TABLE projects ADD COLUMN executor_mode TEXT DEFAULT 'local'");
    db.exec("UPDATE projects SET agent_mode = 'local' WHERE agent_mode IS NULL");
    db.exec("UPDATE projects SET executor_mode = 'local' WHERE executor_mode IS NULL");
  }

  // Migration: add user_id column for Clerk authentication
  const hasUserIdColumn = projectTableInfo.some((col) => col.name === "user_id");
  if (!hasUserIdColumn) {
    db.exec("ALTER TABLE projects ADD COLUMN user_id TEXT NOT NULL DEFAULT 'local'");
    db.exec("CREATE INDEX IF NOT EXISTS idx_projects_user_id ON projects(user_id)");
  }
  // Solo-mode projects created before Project Chat used the empty-string owner
  // sentinel. Project Chat uses the non-empty "local" principal, so normalize
  // those legacy rows once at open rather than weakening scoped authorization.
  db.exec("UPDATE projects SET user_id = 'local' WHERE user_id = ''");

  // Migration: add assigned_branch column to tasks table
  const taskTableInfo = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
  const hasAssignedBranchColumn = taskTableInfo.some((col) => col.name === "assigned_branch");
  if (!hasAssignedBranchColumn) {
    db.exec("ALTER TABLE tasks ADD COLUMN assigned_branch TEXT DEFAULT NULL");
  }

  // Migration: add archived_at column to tasks table
  const taskArchivedInfo = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
  const hasArchivedAtColumn = taskArchivedInfo.some((col) => col.name === "archived_at");
  if (!hasArchivedAtColumn) {
    db.exec("ALTER TABLE tasks ADD COLUMN archived_at INTEGER DEFAULT NULL");
  }

  // Migration: provenance of an agent-proposed task (propose_task card).
  // source_item_index picks the item within one multi-task proposal.
  const taskSourceInfo = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
  if (!taskSourceInfo.some((col) => col.name === "source_session_id")) {
    db.exec("ALTER TABLE tasks ADD COLUMN source_session_id TEXT");
  }
  if (!taskSourceInfo.some((col) => col.name === "source_tool_use_id")) {
    db.exec("ALTER TABLE tasks ADD COLUMN source_tool_use_id TEXT");
  }
  if (!taskSourceInfo.some((col) => col.name === "source_item_index")) {
    db.exec("ALTER TABLE tasks ADD COLUMN source_item_index INTEGER");
  }

  // Migration: task hierarchy (sub-tasks).
  const taskParentInfo = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
  if (!taskParentInfo.some((col) => col.name === "parent_id")) {
    db.exec("ALTER TABLE tasks ADD COLUMN parent_id TEXT DEFAULT NULL");
  }
  if (!taskParentInfo.some((col) => col.name === "source_reported_at")) {
    db.exec("ALTER TABLE tasks ADD COLUMN source_reported_at INTEGER DEFAULT NULL");
    // Tasks confirmed before this column existed count as reported: otherwise
    // the next message in each old session would list all of them at once.
    db.prepare("UPDATE tasks SET source_reported_at = ? WHERE source_session_id IS NOT NULL").run(Date.now());
  }

  // Migration: rename worktree_path to branch in agent_sessions
  const sessionTableInfo = db.prepare("PRAGMA table_info(agent_sessions)").all() as { name: string }[];
  const hasWorktreePathColumn = sessionTableInfo.some((col) => col.name === "worktree_path");
  if (hasWorktreePathColumn) {
    // Sessions are ephemeral - clear stale rows and recreate table
    db.exec("DROP TABLE agent_sessions");
    db.exec(`
      CREATE TABLE agent_sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        branch TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'running',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(project_id, branch),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      )
    `);
  }

  // Migration: add permission_mode column to agent_sessions
  const sessionInfo2 = db.prepare("PRAGMA table_info(agent_sessions)").all() as { name: string }[];
  if (!sessionInfo2.some(col => col.name === "permission_mode")) {
    db.exec("ALTER TABLE agent_sessions ADD COLUMN permission_mode TEXT DEFAULT 'edit'");
  }

  // Migration: add agent_type column to agent_sessions
  if (!sessionInfo2.some(col => col.name === "agent_type")) {
    db.exec("ALTER TABLE agent_sessions ADD COLUMN agent_type TEXT DEFAULT 'claude-code'");
  }

  // Migration: drop UNIQUE(project_id, branch) on agent_sessions (multi-session support)
  const sessionInfoV3 = db.prepare("PRAGMA table_info(agent_sessions)").all() as { name: string }[];
  const hasUpdatedAtColumn = sessionInfoV3.some(col => col.name === "updated_at");
  if (!hasUpdatedAtColumn) {
    db.exec(`
      BEGIN;
      CREATE TABLE agent_sessions_new (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        branch TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'running',
        permission_mode TEXT DEFAULT 'edit',
        agent_type TEXT DEFAULT 'claude-code',
        created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
        updated_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
      INSERT INTO agent_sessions_new (id, project_id, branch, status, permission_mode, agent_type, created_at, updated_at)
        SELECT id, project_id, branch, status, permission_mode, agent_type, created_at, created_at
        FROM agent_sessions;
      DROP TABLE agent_sessions;
      ALTER TABLE agent_sessions_new RENAME TO agent_sessions;
      COMMIT;
    `);
  }

  // Migration: add title column to agent_sessions (Phase 2 Task 2.1)
  const sessionInfoV4 = db.prepare("PRAGMA table_info(agent_sessions)").all() as { name: string }[];
  if (!sessionInfoV4.some(col => col.name === "title")) {
    db.exec("ALTER TABLE agent_sessions ADD COLUMN title TEXT DEFAULT NULL");
  }

  // Migration: add branch-activity timestamp columns (epoch ms).
  // See plans/branch-activity-refactor.md Phase 1.
  const sessionInfoV5 = db.prepare("PRAGMA table_info(agent_sessions)").all() as { name: string }[];
  if (!sessionInfoV5.some(col => col.name === "last_user_message_at")) {
    db.exec("ALTER TABLE agent_sessions ADD COLUMN last_user_message_at INTEGER DEFAULT NULL");
  }
  if (!sessionInfoV5.some(col => col.name === "last_completed_at")) {
    db.exec("ALTER TABLE agent_sessions ADD COLUMN last_completed_at INTEGER DEFAULT NULL");
  }

  // Migration: add favorited_at column for session bookmarking (epoch ms; NULL = not favorited).
  const sessionInfoV6 = db.prepare("PRAGMA table_info(agent_sessions)").all() as { name: string }[];
  if (!sessionInfoV6.some(col => col.name === "favorited_at")) {
    db.exec("ALTER TABLE agent_sessions ADD COLUMN favorited_at INTEGER DEFAULT NULL");
  }

  // Migration: add model column to agent_sessions (per-session agent model;
  // NULL = CLI default).
  const sessionInfoV7 = db.prepare("PRAGMA table_info(agent_sessions)").all() as { name: string }[];
  if (!sessionInfoV7.some(col => col.name === "model")) {
    db.exec("ALTER TABLE agent_sessions ADD COLUMN model TEXT DEFAULT NULL");
  }

  // Migration: record the agent CLI's own session identity (Claude Code
  // `system/init` session_id; Codex `thread/start` thread.id, which is also
  // the uuid in its rollout filename). The CLI's on-disk transcript is the
  // only copy of a conversation that survives a vibedeckx DB loss — this
  // column is what joins a session to it.
  const sessionInfoNativeId = db.prepare("PRAGMA table_info(agent_sessions)").all() as { name: string }[];
  if (!sessionInfoNativeId.some(col => col.name === "native_session_id")) {
    db.exec("ALTER TABLE agent_sessions ADD COLUMN native_session_id TEXT DEFAULT NULL");
  }

  // Version the entry-index namespace. A destructive session restart clears
  // entries and reuses index 0; cached windows from the prior namespace must
  // never be spliced into the new conversation.
  const sessionHistoryEpochInfo = db.prepare("PRAGMA table_info(agent_sessions)").all() as { name: string }[];
  if (!sessionHistoryEpochInfo.some(col => col.name === "history_epoch")) {
    db.exec("ALTER TABLE agent_sessions ADD COLUMN history_epoch INTEGER NOT NULL DEFAULT 0");
  }

  // Phase 2: bind sessions to an immutable checkout incarnation. The foreign
  // key is intentionally deferred until all legacy rows have been backfilled.
  const sessionCheckoutInfo = db.prepare("PRAGMA table_info(agent_sessions)").all() as { name: string }[];
  if (!sessionCheckoutInfo.some(col => col.name === "workspace_checkout_id")) {
    db.exec("ALTER TABLE agent_sessions ADD COLUMN workspace_checkout_id TEXT DEFAULT NULL");
  }

  // Persist the semantic max used by Project Activity so its bounded lists
  // can use an index instead of sorting every session in a project. Legacy
  // rows are backfilled from all four historical activity sources.
  const sessionInfoV8 = db.prepare("PRAGMA table_info(agent_sessions)").all() as { name: string }[];
  if (!sessionInfoV8.some(col => col.name === "activity_at")) {
    db.exec("ALTER TABLE agent_sessions ADD COLUMN activity_at INTEGER");
    db.exec(`UPDATE agent_sessions SET activity_at = max(
      coalesce(last_user_message_at, 0),
      coalesce(last_completed_at, 0),
      coalesce(cast((julianday(updated_at) - 2440587.5) * 86400000 as integer), 0),
      coalesce(cast((julianday(created_at) - 2440587.5) * 86400000 as integer), 0)
    )`);
  }

  // Send-back pointer: which session this one was branched from and the
  // turn_end entry the copy ended at. Deliberately no FOREIGN KEY — the parent
  // may be reclaimed by session retention, and a dangling pointer must read as
  // "parent unavailable", not block the delete or null itself out.
  const sessionBranchedFromInfo = db.prepare("PRAGMA table_info(agent_sessions)").all() as { name: string }[];
  if (!sessionBranchedFromInfo.some(col => col.name === "branched_from_session_id")) {
    db.exec("ALTER TABLE agent_sessions ADD COLUMN branched_from_session_id TEXT DEFAULT NULL");
    db.exec("ALTER TABLE agent_sessions ADD COLUMN branched_from_entry_index INTEGER DEFAULT NULL");
  }

  // Prepared-session lifecycle (docs/superpowers/specs/2026-08-31-prepared-
  // agent-session-lifecycle-design.md §6). Every pre-existing row is a session
  // that already received its first instruction, so the column default
  // `active` IS the migration — nothing is hidden by the upgrade. Activation
  // bookkeeping lives on the same row (§6.2): one session has exactly one
  // first-instruction activation, so a side table would only add a join.
  const sessionLifecycleInfo = db.prepare("PRAGMA table_info(agent_sessions)").all() as { name: string }[];
  if (!sessionLifecycleInfo.some(col => col.name === "lifecycle_state")) {
    db.exec(`
      ALTER TABLE agent_sessions ADD COLUMN lifecycle_state TEXT NOT NULL DEFAULT 'active';
      ALTER TABLE agent_sessions ADD COLUMN purpose TEXT NOT NULL DEFAULT 'interactive';
      ALTER TABLE agent_sessions ADD COLUMN owner_kind TEXT DEFAULT NULL;
      ALTER TABLE agent_sessions ADD COLUMN owner_id TEXT DEFAULT NULL;
      ALTER TABLE agent_sessions ADD COLUMN prepare_operation_id TEXT DEFAULT NULL;
      ALTER TABLE agent_sessions ADD COLUMN pending_expires_at INTEGER DEFAULT NULL;
      ALTER TABLE agent_sessions ADD COLUMN activated_at INTEGER DEFAULT NULL;
      ALTER TABLE agent_sessions ADD COLUMN expired_reason TEXT DEFAULT NULL;
      ALTER TABLE agent_sessions ADD COLUMN expired_at INTEGER DEFAULT NULL;
      ALTER TABLE agent_sessions ADD COLUMN activation_key TEXT DEFAULT NULL;
      ALTER TABLE agent_sessions ADD COLUMN activation_content_hash TEXT DEFAULT NULL;
      ALTER TABLE agent_sessions ADD COLUMN activation_content_json TEXT DEFAULT NULL;
      ALTER TABLE agent_sessions ADD COLUMN activation_lease_owner TEXT DEFAULT NULL;
      ALTER TABLE agent_sessions ADD COLUMN activation_lease_expires_at INTEGER DEFAULT NULL;
      ALTER TABLE agent_sessions ADD COLUMN activation_attempt INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE agent_sessions ADD COLUMN activation_user_entry_index INTEGER DEFAULT NULL;
      ALTER TABLE agent_sessions ADD COLUMN activation_error_code TEXT DEFAULT NULL;
    `);
  }

  // Ensure agent_sessions indexes exist. Safe to run here because either:
  //  - the fresh-DDL path created the table with all columns, or
  //  - the Task 1.1 rebuild migration above recreated the table with updated_at.
  // Must run AFTER all agent_sessions column migrations so the referenced
  // columns are guaranteed to exist. CREATE INDEX IF NOT EXISTS is idempotent.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_agent_sessions_project_branch
      ON agent_sessions(project_id, branch);
    CREATE INDEX IF NOT EXISTS idx_agent_sessions_updated_at
      ON agent_sessions(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_agent_sessions_project_activity_id
      ON agent_sessions(project_id, activity_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_agent_sessions_workspace_checkout
      ON agent_sessions(workspace_checkout_id, updated_at DESC);
    -- Lifecycle: one row per prepare operation (the replay anchor — a
    -- concurrent duplicate prepare loses on this index, not on a check-then-
    -- act), plus the recover/sweep access path over non-active rows.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_sessions_prepare_operation
      ON agent_sessions(prepare_operation_id)
      WHERE prepare_operation_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_agent_sessions_lifecycle
      ON agent_sessions(lifecycle_state, expired_at, pending_expires_at);
  `);

  // Migration: add pid column to executor_processes
  const processTableInfo = db.prepare("PRAGMA table_info(executor_processes)").all() as { name: string }[];
  if (!processTableInfo.some(col => col.name === "pid")) {
    db.exec("ALTER TABLE executor_processes ADD COLUMN pid INTEGER");
  }

  // Clean up stale "running" processes from previous server instances
  db.exec("UPDATE executor_processes SET status = 'killed', finished_at = CURRENT_TIMESTAMP WHERE status = 'running'");

  // Migration: add status/exit_code/finished_at to remote_executor_processes so
  // rows can survive past a process's lifecycle and back the "Last run" UI.
  // Pre-existing rows default to 'running' and are then swept to 'killed' below
  // (since their owning process can't outlive the previous server instance).
  const remoteProcessTableInfo = db.prepare("PRAGMA table_info(remote_executor_processes)").all() as { name: string }[];
  if (!remoteProcessTableInfo.some(col => col.name === "status")) {
    db.exec("ALTER TABLE remote_executor_processes ADD COLUMN status TEXT NOT NULL DEFAULT 'running'");
  }
  if (!remoteProcessTableInfo.some(col => col.name === "exit_code")) {
    db.exec("ALTER TABLE remote_executor_processes ADD COLUMN exit_code INTEGER");
  }
  if (!remoteProcessTableInfo.some(col => col.name === "finished_at")) {
    db.exec("ALTER TABLE remote_executor_processes ADD COLUMN finished_at TIMESTAMP");
  }
  if (!remoteProcessTableInfo.some(col => col.name === "machine_id")) {
    db.exec("ALTER TABLE remote_executor_processes ADD COLUMN machine_id TEXT");
  }
  // Note: unlike executor_processes, we don't bulk-mark remote 'running' rows
  // as killed here. Remote processes can outlive a local restart, so the
  // shared-services restore logic verifies each row against the remote
  // server's running list and calls markFinished() for those that aren't.

  // Create agent_session_entries table for conversation persistence
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_session_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      entry_index INTEGER NOT NULL,
      data TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(session_id, entry_index),
      FOREIGN KEY (session_id) REFERENCES agent_sessions(id) ON DELETE CASCADE
    );

    -- One vibedeckx session spans MANY native CLI sessions over its life:
    -- every wake/mode-switch/restart spawns a fresh CLI process (claude runs
    -- without --resume; codex re-sends thread/start), each with its own
    -- on-disk transcript. agent_sessions.native_session_id keeps only the
    -- newest; this table keeps them all, so a DB-loss recovery can find every
    -- transcript a session ever wrote. Rows are append-only and tiny (one per
    -- process spawn); included in the relational-head backup like any table.
    CREATE TABLE IF NOT EXISTS agent_session_native_ids (
      session_id TEXT NOT NULL,
      native_session_id TEXT NOT NULL,
      agent_type TEXT NOT NULL,
      created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      PRIMARY KEY (session_id, native_session_id),
      FOREIGN KEY (session_id) REFERENCES agent_sessions(id) ON DELETE CASCADE
    )
  `);

  // Migration: existing remote projects → remote_servers + project_remotes
  // This migrates data from the old single-remote model (remote_url on projects table)
  // into the new multi-remote model (remote_servers + project_remotes tables).
  // Idempotent: checks for existing records before inserting.
  {
    const existingRemotes = db.prepare(
      `SELECT DISTINCT remote_url, remote_api_key FROM projects WHERE remote_url IS NOT NULL AND remote_url != ''`
    ).all() as { remote_url: string; remote_api_key: string | null }[];

    for (const row of existingRemotes) {
      const existing = db.prepare(`SELECT id FROM remote_servers WHERE url = ?`).get(row.remote_url) as { id: string } | undefined;
      if (!existing) {
        let name: string;
        try { name = new URL(row.remote_url).hostname; } catch { name = row.remote_url; }
        const id = crypto.randomUUID();
        db.prepare(
          `INSERT INTO remote_servers (id, name, url, api_key, created_at, updated_at) VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))`
        ).run(id, name, row.remote_url, row.remote_api_key);
      }
    }

    const projectsWithRemote = db.prepare(
      `SELECT id, remote_url, remote_path, agent_mode, executor_mode FROM projects WHERE remote_url IS NOT NULL AND remote_url != ''`
    ).all() as { id: string; remote_url: string; remote_path: string | null; agent_mode: string; executor_mode: string }[];

    for (const proj of projectsWithRemote) {
      const server = db.prepare(`SELECT id FROM remote_servers WHERE url = ?`).get(proj.remote_url) as { id: string } | undefined;
      if (!server) continue;

      const existingLink = db.prepare(
        `SELECT id FROM project_remotes WHERE project_id = ? AND remote_server_id = ?`
      ).get(proj.id, server.id);
      if (!existingLink && proj.remote_path) {
        db.prepare(
          `INSERT INTO project_remotes (id, project_id, remote_server_id, remote_path, sort_order) VALUES (?, ?, ?, ?, 0)`
        ).run(crypto.randomUUID(), proj.id, server.id, proj.remote_path);
      }

      // Update agent_mode/executor_mode from 'remote' to the corresponding remote_server_id
      if (proj.agent_mode === 'remote') {
        db.prepare(`UPDATE projects SET agent_mode = ? WHERE id = ?`).run(server.id, proj.id);
      }
      if (proj.executor_mode === 'remote') {
        db.prepare(`UPDATE projects SET executor_mode = ? WHERE id = ?`).run(server.id, proj.id);
      }
    }
  }

  // Primary remote is represented by sort_order = 0. Older databases could
  // contain tied orders because new links previously defaulted to zero.
  // Normalize deterministically on every startup; the pass is idempotent.
  db.transaction(() => {
    const rows = db.prepare(`
      SELECT id, project_id
      FROM project_remotes
      ORDER BY project_id ASC, sort_order ASC, rowid ASC
    `).all() as { id: string; project_id: string }[];
    const nextOrder = new Map<string, number>();
    const update = db.prepare("UPDATE project_remotes SET sort_order = ? WHERE id = ?");
    for (const row of rows) {
      const sortOrder = nextOrder.get(row.project_id) ?? 0;
      update.run(sortOrder, row.id);
      nextOrder.set(row.project_id, sortOrder + 1);
    }
  })();

  // Migration: executor.lifecycle — 'oneshot' (a run the commander waits to
  // finish) or 'service' (a dev server: started is all the commander waits for).
  // Must precede the executor_groups → workspaces rebuild below, which copies it.
  const execColsForLifecycle = db.prepare("PRAGMA table_info(executors)").all() as { name: string }[];
  if (!execColsForLifecycle.some((c) => c.name === "lifecycle")) {
    db.exec("ALTER TABLE executors ADD COLUMN lifecycle TEXT NOT NULL DEFAULT 'oneshot'");
  }

  // Migration: executor.disabled (global bool) → executor.disabled_targets
  // (JSON array of target ids: "local" or a remote_server_id). A disabled
  // executor becomes disabled on every current target of its project, then the
  // old column is dropped. New remotes added later default to enabled.
  const execColsForDisabled = db.prepare("PRAGMA table_info(executors)").all() as { name: string }[];
  if (!execColsForDisabled.some((c) => c.name === "disabled_targets")) {
    db.exec("ALTER TABLE executors ADD COLUMN disabled_targets TEXT DEFAULT '[]'");
  }
  if (execColsForDisabled.some((c) => c.name === "disabled")) {
    // ADD COLUMN stays outside the transaction below; the txn does only the
    // idempotent data backfill + DROP. If a crash lands between them, the next
    // startup finds disabled_targets already present (skips ADD) but disabled
    // still present (re-runs the deterministic backfill) — safe to re-enter.
    const migrateDisabled = db.transaction(() => {
      const disabledRows = db
        .prepare("SELECT id, project_id FROM executors WHERE disabled = 1")
        .all() as { id: string; project_id: string }[];
      for (const row of disabledRows) {
        const remotes = db
          .prepare("SELECT remote_server_id FROM project_remotes WHERE project_id = ?")
          .all(row.project_id) as { remote_server_id: string }[];
        const targets = ["local", ...remotes.map((r) => r.remote_server_id)];
        db.prepare("UPDATE executors SET disabled_targets = @dt WHERE id = @id").run({
          dt: JSON.stringify(targets),
          id: row.id,
        });
      }
      db.exec("ALTER TABLE executors DROP COLUMN disabled");
    });
    migrateDisabled();
  }

  // Migration: add reverse-connect columns to remote_servers
  const remoteServerTableInfo = db.prepare("PRAGMA table_info(remote_servers)").all() as { name: string }[];
  if (!remoteServerTableInfo.some(col => col.name === "connection_mode")) {
    db.exec("ALTER TABLE remote_servers ADD COLUMN connection_mode TEXT NOT NULL DEFAULT 'outbound'");
    db.exec("ALTER TABLE remote_servers ADD COLUMN connect_token TEXT");
    db.exec("ALTER TABLE remote_servers ADD COLUMN connect_token_created_at TEXT");
    db.exec("ALTER TABLE remote_servers ADD COLUMN status TEXT NOT NULL DEFAULT 'unknown'");
    db.exec("ALTER TABLE remote_servers ADD COLUMN last_connected_at TEXT");
  }

  // Migration: add user_id column and change UNIQUE(url) to UNIQUE(url, user_id) for multi-user isolation
  const remoteServerTableInfoV2 = db.prepare("PRAGMA table_info(remote_servers)").all() as { name: string }[];
  if (!remoteServerTableInfoV2.some(col => col.name === "user_id")) {
    db.exec(`
      BEGIN;
      ALTER TABLE remote_servers ADD COLUMN user_id TEXT NOT NULL DEFAULT 'local';
      CREATE TABLE remote_servers_new (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT,
        api_key TEXT,
        connection_mode TEXT NOT NULL DEFAULT 'outbound',
        connect_token TEXT,
        connect_token_created_at TEXT,
        status TEXT NOT NULL DEFAULT 'unknown',
        last_connected_at TEXT,
        user_id TEXT NOT NULL DEFAULT 'local',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(url, user_id)
      );
      INSERT INTO remote_servers_new SELECT
        id, name, url, api_key, connection_mode, connect_token, connect_token_created_at,
        status, last_connected_at, user_id, created_at, updated_at
      FROM remote_servers;
      DROP TABLE remote_servers;
      ALTER TABLE remote_servers_new RENAME TO remote_servers;
      CREATE INDEX IF NOT EXISTS idx_remote_servers_user_id ON remote_servers(user_id);
      COMMIT;
    `);
  }

  // Migration: make url nullable in remote_servers (allows multiple inbound servers with NULL url)
  {
    const rsInfo = db.prepare("PRAGMA table_info(remote_servers)").all() as { name: string; notnull: number }[];
    const urlCol = rsInfo.find(col => col.name === "url");
    if (urlCol && urlCol.notnull === 1) {
      db.exec(`
        BEGIN;
        CREATE TABLE remote_servers_new (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          url TEXT,
          api_key TEXT,
          connection_mode TEXT NOT NULL DEFAULT 'outbound',
          connect_token TEXT,
          connect_token_created_at TEXT,
          status TEXT NOT NULL DEFAULT 'unknown',
          last_connected_at TEXT,
          user_id TEXT NOT NULL DEFAULT 'local',
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE(url, user_id)
        );
        INSERT INTO remote_servers_new SELECT
          id, name, url, api_key, connection_mode, connect_token, connect_token_created_at,
          status, last_connected_at, user_id, created_at, updated_at
        FROM remote_servers;
        DROP TABLE remote_servers;
        ALTER TABLE remote_servers_new RENAME TO remote_servers;
        UPDATE remote_servers SET url = NULL WHERE url = '';
        CREATE INDEX IF NOT EXISTS idx_remote_servers_user_id ON remote_servers(user_id);
        COMMIT;
      `);
    }
  }

  // Migration: per-remote cross-remote access tier ('off' | 'read' | 'exec')
  // Placed after the user_id and url-nullable rebuild migrations above (not immediately
  // after the reverse-connect block) because those rebuilds recreate remote_servers via
  // CREATE TABLE remote_servers_new + an explicit INSERT INTO ... SELECT column list. On
  // a brand-new database both of those migrations always run (a fresh CREATE TABLE has
  // neither user_id nor a NOT NULL url), and neither rebuild's column list mentions
  // cross_remote_access, so a column added before them would be silently dropped.
  const remoteServerAccessInfo = db.prepare("PRAGMA table_info(remote_servers)").all() as { name: string }[];
  if (!remoteServerAccessInfo.some(col => col.name === "cross_remote_access")) {
    db.exec("ALTER TABLE remote_servers ADD COLUMN cross_remote_access TEXT NOT NULL DEFAULT 'off'");
  }

  // Canonicalize solo-mode ownership. Older schemas defaulted user_id to the
  // empty string, which both made browser routes accidentally unscoped and
  // prevented a local project from associating its local remote server. Rebuild
  // transactionally so the column default is fixed as well as existing rows;
  // the PRAGMA/data predicate makes this safe to run on every open.
  {
    const ownerInfo = db.prepare("PRAGMA table_info(remote_servers)").all() as {
      name: string;
      dflt_value: string | null;
    }[];
    const ownerColumn = ownerInfo.find((column) => column.name === "user_id");
    const hasBlankOwner = !!db.prepare(
      "SELECT 1 FROM remote_servers WHERE user_id = '' LIMIT 1",
    ).get();
    if (ownerColumn?.dflt_value !== "'local'" || hasBlankOwner) {
      db.exec(`
        BEGIN;
        CREATE TABLE remote_servers_local_owner (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          url TEXT,
          api_key TEXT,
          connection_mode TEXT NOT NULL DEFAULT 'outbound',
          connect_token TEXT,
          connect_token_created_at TEXT,
          status TEXT NOT NULL DEFAULT 'unknown',
          last_connected_at TEXT,
          user_id TEXT NOT NULL DEFAULT 'local',
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          cross_remote_access TEXT NOT NULL DEFAULT 'off',
          UNIQUE(url, user_id)
        );
        INSERT INTO remote_servers_local_owner (
          id, name, url, api_key, connection_mode, connect_token,
          connect_token_created_at, status, last_connected_at, user_id,
          created_at, updated_at, cross_remote_access
        )
        SELECT
          id, name, url, api_key, connection_mode, connect_token,
          connect_token_created_at, status, last_connected_at,
          CASE WHEN user_id = '' THEN 'local' ELSE user_id END,
          created_at, updated_at, cross_remote_access
        FROM remote_servers;
        DROP TABLE remote_servers;
        ALTER TABLE remote_servers_local_owner RENAME TO remote_servers;
        CREATE INDEX IF NOT EXISTS idx_remote_servers_user_id ON remote_servers(user_id);
        COMMIT;
      `);
    }
  }

  // Machine identity ownership must use the same solo sentinel as the remote
  // server token that authenticates the connection. A legacy blank pin paired
  // with a migrated local server would otherwise fail the signed ownership
  // challenge. Rebuild fixes both existing data and the column default; the
  // predicate plus transaction makes repeated opens a no-op.
  {
    const ownerInfo = db.prepare("PRAGMA table_info(machine_identity)").all() as {
      name: string;
      dflt_value: string | null;
    }[];
    const ownerColumn = ownerInfo.find((column) => column.name === "user_id");
    const hasBlankOwner = !!db.prepare(
      "SELECT 1 FROM machine_identity WHERE user_id = '' LIMIT 1",
    ).get();
    if (ownerColumn?.dflt_value !== "'local'" || hasBlankOwner) {
      db.exec(`
        BEGIN;
        CREATE TABLE machine_identity_local_owner (
          machine_id TEXT PRIMARY KEY,
          public_key TEXT NOT NULL,
          user_id TEXT NOT NULL DEFAULT 'local',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          last_seen_at TIMESTAMP
        );
        INSERT INTO machine_identity_local_owner (
          machine_id, public_key, user_id, created_at, last_seen_at
        )
        SELECT
          machine_id, public_key,
          CASE WHEN user_id = '' THEN 'local' ELSE user_id END,
          created_at, last_seen_at
        FROM machine_identity;
        DROP TABLE machine_identity;
        ALTER TABLE machine_identity_local_owner RENAME TO machine_identity;
        COMMIT;
      `);
    }
  }

  // Migration: worker version reporting (docs/server-worker-compat-design.md §2
  // Phase 1). Placed after every remote_servers table rebuild above — a column
  // added before them would be silently dropped by their explicit
  // CREATE TABLE ... INSERT INTO ... SELECT column lists. NULL = the worker has
  // never reported a version (pre-reporting release), deliberately distinct
  // from any real version string.
  {
    // Guarded per column: a crash between the ALTERs must not leave the later
    // columns permanently skipped on the next startup.
    const workerVersionInfo = db.prepare("PRAGMA table_info(remote_servers)").all() as { name: string }[];
    for (const column of ["worker_version", "worker_capabilities", "worker_version_reported_at"]) {
      if (!workerVersionInfo.some((col) => col.name === column)) {
        db.exec(`ALTER TABLE remote_servers ADD COLUMN ${column} TEXT`);
      }
    }
  }

  // Migration: worker auto-upgrade (.dev/worker-auto-upgrade-design.md §3).
  // Additive (no schema-generation bump): an older build never reads these.
  // After every remote_servers rebuild for the same reason as the block above.
  // NULL report columns = the worker never reported them.
  {
    const upgradeInfo = db.prepare("PRAGMA table_info(remote_servers)").all() as { name: string }[];
    const columns: Array<[string, string]> = [
      ["worker_install_mode", "TEXT"],
      ["worker_upgrade_state", "TEXT"],
      ["auto_upgrade", "INTEGER NOT NULL DEFAULT 1"],
      ["upgrade_channel", "TEXT NOT NULL DEFAULT 'stable'"],
      ["upgrade_request", "TEXT"],
    ];
    for (const [column, definition] of columns) {
      if (!upgradeInfo.some((col) => col.name === column)) {
        db.exec(`ALTER TABLE remote_servers ADD COLUMN ${column} ${definition}`);
      }
    }
  }

  // Reset stale 'online' status for inbound remote_servers from previous server instances.
  // status='online' is only flipped to 'offline' by the WS close handler; if the host crashes
  // before the handler runs, the row stays online forever and the UI shows a green dot for an
  // unreachable remote. Real connections will re-flip to 'online' on reconnect.
  db.exec("UPDATE remote_servers SET status = 'offline' WHERE status = 'online'");

  // Migration: drop old UNIQUE(path, is_remote, remote_url) constraint on projects
  // Commit b4ef7b5 removed it from CREATE TABLE but existing databases still have it,
  // causing UNIQUE constraint failures when creating pseudo-project rows.
  {
    const oldIndex = db.prepare(
      `SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='projects' AND sql LIKE '%path%is_remote%remote_url%'`
    ).get() as { name: string } | undefined;
    if (oldIndex) {
      db.exec(`
        BEGIN;
        CREATE TABLE projects_new (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          path TEXT,
          remote_path TEXT,
          is_remote INTEGER DEFAULT 0,
          remote_url TEXT,
          remote_api_key TEXT,
          remote_project_id TEXT,
          user_id TEXT NOT NULL DEFAULT 'local',
          agent_mode TEXT DEFAULT 'local',
          executor_mode TEXT DEFAULT 'local',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO projects_new SELECT
          id, name, path, remote_path, is_remote, remote_url, remote_api_key, remote_project_id,
          user_id, agent_mode, executor_mode, created_at
        FROM projects;
        DROP TABLE projects;
        ALTER TABLE projects_new RENAME TO projects;
        CREATE INDEX IF NOT EXISTS idx_projects_user_id ON projects(user_id);
        COMMIT;
      `);
    }
  }

  // Scheduled tasks (cron-triggered executor-like runs) + their run history
  db.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      cron_expr TEXT NOT NULL,
      timezone TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT 'local',
      enabled INTEGER NOT NULL DEFAULT 1,
      run_type TEXT NOT NULL DEFAULT 'command',
      prompt_provider TEXT,
      content TEXT NOT NULL,
      cwd_mode TEXT NOT NULL DEFAULT 'branch',
      branch TEXT,
      directory TEXT,
      timeout_seconds INTEGER NOT NULL DEFAULT 1800,
      next_run_at TEXT,
      source_session_id TEXT,
      source_tool_use_id TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS scheduled_task_runs (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL,
      project_id TEXT,
      status TEXT NOT NULL DEFAULT 'running',
      exit_code INTEGER,
      output TEXT,
      report TEXT,
      process_id TEXT,
      started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      finished_at TIMESTAMP,
      FOREIGN KEY (schedule_id) REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_schedule ON scheduled_task_runs(schedule_id);

    CREATE TABLE IF NOT EXISTS scheduled_task_execution_claims (
      schedule_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL UNIQUE,
      process_id TEXT NOT NULL,
      owner_token TEXT NOT NULL DEFAULT '',
      lease_expires_at INTEGER NOT NULL DEFAULT 0,
      effect_fingerprint TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (schedule_id) REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
      FOREIGN KEY (run_id) REFERENCES scheduled_task_runs(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS scheduled_task_run_requests (
      request_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL,
      schedule_id TEXT NOT NULL,
      source_run_id TEXT,
      terminal_status TEXT,
      terminal_finished_at TIMESTAMP,
      terminal_exit_code INTEGER,
      terminal_error TEXT,
      terminal_response_status INTEGER,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      FOREIGN KEY (schedule_id) REFERENCES scheduled_tasks(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_scheduled_task_run_requests_schedule
      ON scheduled_task_run_requests(schedule_id, created_at DESC);
  `);

  const scheduleRequestCols = db.prepare("PRAGMA table_info(scheduled_task_run_requests)").all() as { name: string }[];
  for (const [name, declaration] of [
    ["terminal_status", "TEXT"],
    ["terminal_finished_at", "TIMESTAMP"],
    ["terminal_exit_code", "INTEGER"],
    ["terminal_error", "TEXT"],
    ["terminal_response_status", "INTEGER"],
  ] as const) {
    if (!scheduleRequestCols.some((column) => column.name === name)) {
      db.exec(`ALTER TABLE scheduled_task_run_requests ADD COLUMN ${name} ${declaration}`);
    }
  }

  db.exec(`
    DROP TRIGGER IF EXISTS trg_scheduled_task_run_requests_validate_scope;
    DROP TRIGGER IF EXISTS trg_scheduled_task_run_requests_immutable;
    CREATE TRIGGER trg_scheduled_task_run_requests_validate_scope
    BEFORE INSERT ON scheduled_task_run_requests
    WHEN NOT EXISTS (
      SELECT 1 FROM scheduled_tasks
      WHERE id = NEW.schedule_id AND project_id = NEW.project_id
    )
    BEGIN
      SELECT RAISE(ABORT, 'manual run request scope mismatch');
    END;
    CREATE TRIGGER trg_scheduled_task_run_requests_immutable
    BEFORE UPDATE ON scheduled_task_run_requests
    WHEN OLD.request_id IS NOT NEW.request_id
      OR OLD.run_id IS NOT NEW.run_id
      OR OLD.project_id IS NOT NEW.project_id
      OR OLD.schedule_id IS NOT NEW.schedule_id
      OR OLD.source_run_id IS NOT NEW.source_run_id
      OR OLD.created_at IS NOT NEW.created_at
      OR OLD.terminal_status IS NOT NULL
      OR NEW.terminal_status IS NULL
      OR NEW.terminal_status NOT IN ('completed', 'failed', 'timeout', 'killed', 'skipped')
      OR NEW.terminal_finished_at IS NULL
      OR NEW.terminal_response_status IS NULL
      OR NEW.terminal_response_status < 200
      OR NEW.terminal_response_status > 599
      OR LENGTH(COALESCE(NEW.terminal_error, '')) > 1000
    BEGIN
      SELECT RAISE(ABORT, 'manual run request is immutable');
    END;
  `);

  const scheduleClaimCols = db.prepare("PRAGMA table_info(scheduled_task_execution_claims)").all() as { name: string }[];
  if (!scheduleClaimCols.some((c) => c.name === "owner_token")) {
    db.exec("ALTER TABLE scheduled_task_execution_claims ADD COLUMN owner_token TEXT NOT NULL DEFAULT ''");
  }
  if (!scheduleClaimCols.some((c) => c.name === "lease_expires_at")) {
    db.exec("ALTER TABLE scheduled_task_execution_claims ADD COLUMN lease_expires_at INTEGER NOT NULL DEFAULT 0");
  }
  if (!scheduleClaimCols.some((c) => c.name === "effect_fingerprint")) {
    db.exec("ALTER TABLE scheduled_task_execution_claims ADD COLUMN effect_fingerprint TEXT NOT NULL DEFAULT ''");
  }

  // Claimed runs remain recoverable after their owner's lease expires. Merely
  // opening another connection must not mutate a live owner's running row.
  db.exec(`UPDATE scheduled_task_runs SET status = 'killed', finished_at = CURRENT_TIMESTAMP
    WHERE status = 'running' AND id NOT IN (SELECT run_id FROM scheduled_task_execution_claims)`);
  // Compactly preserve any legacy/manual result that terminalized before the
  // outcome columns existed (including orphaned runs killed by startup fixup).
  // The immutable trigger permits this single NULL -> terminal transition.
  db.exec(`UPDATE scheduled_task_run_requests AS request SET
      terminal_status = (SELECT status FROM scheduled_task_runs WHERE id = request.run_id),
      terminal_finished_at = (SELECT COALESCE(finished_at, CURRENT_TIMESTAMP) FROM scheduled_task_runs WHERE id = request.run_id),
      terminal_exit_code = (SELECT exit_code FROM scheduled_task_runs WHERE id = request.run_id),
      terminal_error = (SELECT CASE
        WHEN status = 'skipped' THEN 'A run is already in progress'
        WHEN status = 'failed' AND process_id IS NULL AND exit_code IS NULL
          THEN SUBSTR(COALESCE(output, 'Schedule run failed to start'), 1, 1000)
        ELSE NULL END FROM scheduled_task_runs WHERE id = request.run_id),
      terminal_response_status = (SELECT CASE
        WHEN status = 'skipped' THEN 409
        WHEN status = 'failed' AND process_id IS NULL AND exit_code IS NULL THEN 400
        ELSE 200 END FROM scheduled_task_runs WHERE id = request.run_id)
    WHERE terminal_status IS NULL AND EXISTS (
      SELECT 1 FROM scheduled_task_runs
      WHERE id = request.run_id AND status NOT IN ('starting', 'running')
    )`);
  db.exec(`DELETE FROM scheduled_task_execution_claims
    WHERE run_id IN (SELECT id FROM scheduled_task_runs WHERE status NOT IN ('starting', 'running'))`);

  // Add scheduled_tasks.target for DBs created before remote-schedule support.
  const scheduledTaskCols = db.prepare("PRAGMA table_info(scheduled_tasks)").all() as { name: string }[];
  if (!scheduledTaskCols.some((c) => c.name === "target")) {
    db.exec("ALTER TABLE scheduled_tasks ADD COLUMN target TEXT NOT NULL DEFAULT 'local'");
  }
  if (!scheduledTaskCols.some((c) => c.name === "prompt_provider")) {
    db.exec("ALTER TABLE scheduled_tasks ADD COLUMN prompt_provider TEXT DEFAULT NULL");
  }
  if (!scheduledTaskCols.some((c) => c.name === "next_run_at")) {
    db.exec("ALTER TABLE scheduled_tasks ADD COLUMN next_run_at TEXT");
  }
  // Provenance of an agent-proposed schedule (propose_schedule tool).
  if (!scheduledTaskCols.some((c) => c.name === "source_session_id")) {
    db.exec("ALTER TABLE scheduled_tasks ADD COLUMN source_session_id TEXT");
  }
  if (!scheduledTaskCols.some((c) => c.name === "source_tool_use_id")) {
    db.exec("ALTER TABLE scheduled_tasks ADD COLUMN source_tool_use_id TEXT");
  }

  // Add scheduled_task_runs.report for DBs created before run reports.
  const scheduledRunCols = db.prepare("PRAGMA table_info(scheduled_task_runs)").all() as { name: string }[];
  if (!scheduledRunCols.some((c) => c.name === "report")) {
    db.exec("ALTER TABLE scheduled_task_runs ADD COLUMN report TEXT DEFAULT NULL");
  }
  if (!scheduledRunCols.some((c) => c.name === "project_id")) {
    db.exec("ALTER TABLE scheduled_task_runs ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE CASCADE");
  }
  db.exec(`
    UPDATE scheduled_task_runs
    SET project_id = (
      SELECT scheduled_tasks.project_id
      FROM scheduled_tasks
      WHERE scheduled_tasks.id = scheduled_task_runs.schedule_id
    )
    WHERE project_id IS NULL;

    DROP TRIGGER IF EXISTS trg_scheduled_task_runs_validate_project_insert;
    DROP TRIGGER IF EXISTS trg_scheduled_task_runs_fill_project_insert;
    DROP TRIGGER IF EXISTS trg_scheduled_task_runs_immutable_scope;
    DROP TRIGGER IF EXISTS trg_scheduled_tasks_project_immutable_with_runs;

    CREATE TRIGGER trg_scheduled_task_runs_validate_project_insert
    BEFORE INSERT ON scheduled_task_runs
    WHEN NEW.project_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM scheduled_tasks
      WHERE id = NEW.schedule_id AND project_id = NEW.project_id
    )
    BEGIN
      SELECT RAISE(ABORT, 'scheduled run project does not match schedule');
    END;

    CREATE TRIGGER trg_scheduled_task_runs_fill_project_insert
    AFTER INSERT ON scheduled_task_runs
    WHEN NEW.project_id IS NULL
    BEGIN
      UPDATE scheduled_task_runs
      SET project_id = (SELECT project_id FROM scheduled_tasks WHERE id = NEW.schedule_id)
      WHERE id = NEW.id;
    END;

    CREATE TRIGGER trg_scheduled_task_runs_immutable_scope
    BEFORE UPDATE OF schedule_id, project_id ON scheduled_task_runs
    WHEN NEW.schedule_id IS NOT OLD.schedule_id
      OR (OLD.project_id IS NOT NULL AND NEW.project_id IS NOT OLD.project_id)
    BEGIN
      SELECT RAISE(ABORT, 'scheduled run scope is immutable');
    END;

    CREATE TRIGGER trg_scheduled_tasks_project_immutable_with_runs
    BEFORE UPDATE OF project_id ON scheduled_tasks
    WHEN NEW.project_id IS NOT OLD.project_id
      AND EXISTS (SELECT 1 FROM scheduled_task_runs WHERE schedule_id = OLD.id)
    BEGIN
      SELECT RAISE(ABORT, 'schedule project is immutable after runs exist');
    END;
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS branch_merge_targets (
      project_id TEXT NOT NULL,
      branch TEXT NOT NULL,
      target TEXT NOT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (project_id, branch),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    -- Search caches: server-side searchable copies of worker catalogs.
    -- remote_session_mappings stays routing-only; these tables are reconciled
    -- from full catalog snapshots (generation-based) and rows are soft-deleted,
    -- so wiping them never breaks existing remote session URLs.
    CREATE TABLE IF NOT EXISTS session_search_cache (
      local_session_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      branch TEXT NOT NULL DEFAULT '',
      title TEXT,
      last_active_at INTEGER,
      favorited_at INTEGER,
      entry_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'unknown',
      agent_type TEXT,
      model TEXT,
      last_user_message_at INTEGER,
      last_completed_at INTEGER,
      generation INTEGER NOT NULL,
      deleted_at INTEGER,
      written_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_session_search_cache_project
      ON session_search_cache(project_id, target_id);

    CREATE TABLE IF NOT EXISTS workspace_search_cache (
      project_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      branch TEXT NOT NULL,
      generation INTEGER NOT NULL,
      deleted_at INTEGER,
      PRIMARY KEY (project_id, target_id, branch)
    );

    CREATE TABLE IF NOT EXISTS search_catalog_sync_state (
      project_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      last_success_at INTEGER,
      last_attempt_at INTEGER,
      snapshot_generation INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      PRIMARY KEY (project_id, target_id)
    );

    CREATE TABLE IF NOT EXISTS workflow_runs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      branch TEXT,
      source_session_id TEXT NOT NULL,
      source_turn_end_index INTEGER NOT NULL,
      reviewer_session_id TEXT,
      review_focus TEXT,
      review_target TEXT,
      review_span TEXT NOT NULL DEFAULT 'this_turn',
      feedback_snapshot TEXT,
      status TEXT NOT NULL DEFAULT 'waiting_reviewer',
      error TEXT,
      prepared_context TEXT,
      loop_id TEXT,
      round INTEGER NOT NULL DEFAULT 1,
      max_rounds INTEGER,
      loop_manual INTEGER NOT NULL DEFAULT 0,
      verdict TEXT,
      kind TEXT NOT NULL DEFAULT 'review',
      params TEXT,
      outcome_status TEXT,
      awaiting_dismissal INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    -- getActive (panel poll, every 5s per open workspace) and
    -- listReviewedSourceSessions (same request) both scope by project+branch
    -- and differ only in the status filter.
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_project_branch_status
      ON workflow_runs(project_id, branch, status);

    -- One row per logical dispatch from the workflow engine to a session: the
    -- identity a turn completion is attributed to. Growth: a handful of rows
    -- per run (one per reviewer prompt / final-verdict request / feedback
    -- send), deleted with the run. No FK on session_id: like workflow_runs and
    -- notification_outbox, a step must outlive deletion of its session.
    CREATE TABLE IF NOT EXISTS workflow_run_steps (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      round INTEGER NOT NULL,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      session_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'dispatched',
      user_entry_index INTEGER,
      turn_end_index INTEGER,
      output_snapshot TEXT,
      error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (run_id) REFERENCES workflow_runs(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_run_steps_open ON workflow_run_steps(session_id, status);
    CREATE INDEX IF NOT EXISTS idx_workflow_run_steps_run ON workflow_run_steps(run_id, round);
    -- At most one open dispatch per (run, kind): a retry reuses it.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_run_steps_one_open
      ON workflow_run_steps(run_id, kind) WHERE status = 'dispatched';

    CREATE TABLE IF NOT EXISTS turn_snapshots (
      session_id TEXT NOT NULL,
      turn_end_index INTEGER NOT NULL,
      head TEXT NOT NULL,
      dirty TEXT NOT NULL,
      captured_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, turn_end_index),
      FOREIGN KEY (session_id) REFERENCES agent_sessions(id) ON DELETE CASCADE
    );

    -- Durable attention-milestone outbox of THIS server. Written in the same
    -- transaction as the state that proves the milestone (a turn_end entry, a
    -- workflow status transition), so a crash can never leave a completed turn
    -- without its notification. Deliberately carries no title/body: the
    -- user-facing server generates copy at import time from its own session
    -- mapping, so a stale worker-side title never enters the wire protocol.
    -- No FK to agent_sessions: an outbox row must outlive deletion of the
    -- session it describes (deleting a session mid-sync must not silently drop
    -- an already-produced milestone). seq is the cursor, not created_at.
    CREATE TABLE IF NOT EXISTS notification_outbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      project_id TEXT NOT NULL,
      branch TEXT,
      session_id TEXT NOT NULL,
      workflow_run_id TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_notification_outbox_session_seq
      ON notification_outbox(session_id, seq);

    -- User-scoped notification inbox of the user-facing server. The id is the
    -- deterministic milestone id (remote rows namespaced
    -- remote:{serverId}:{outboxEventId}), which is what makes replay after a
    -- crash-before-cursor-advance a no-op instead of a duplicate ding.
    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      project_id TEXT NOT NULL,
      branch TEXT,
      session_id TEXT,
      workflow_run_id TEXT,
      title TEXT NOT NULL,
      body TEXT,
      created_at INTEGER NOT NULL,
      read_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_notifications_user_created
      ON notifications(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS notification_sync_cursors (
      remote_server_id TEXT NOT NULL,
      remote_session_id TEXT NOT NULL,
      last_seq INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (remote_server_id, remote_session_id)
    );
  `);

  // Composite access paths used by bounded, deterministic Project Commander lists.
  db.exec(`
    -- Idempotency for agent-proposed tasks, one row per proposed item; same
    -- reasoning as idx_scheduled_tasks_source. Also serves the retention-hold
    -- lookup by source session.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_source
      ON tasks(source_session_id, source_tool_use_id, source_item_index)
      WHERE source_tool_use_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_tasks_parent
      ON tasks(parent_id)
      WHERE parent_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_tasks_project_archived_position_id
      ON tasks(project_id, archived_at, position ASC, id ASC);
    CREATE INDEX IF NOT EXISTS idx_tasks_project_archived_status_position_id
      ON tasks(project_id, archived_at, status, position ASC, id ASC);
    CREATE INDEX IF NOT EXISTS idx_tasks_project_archived_status_priority_position_id
      ON tasks(project_id, archived_at, status, priority, position ASC, id ASC);
    CREATE INDEX IF NOT EXISTS idx_agent_sessions_project_updated_id
      ON agent_sessions(project_id, updated_at DESC, id ASC);
    CREATE INDEX IF NOT EXISTS idx_remote_session_mappings_project_local
      ON remote_session_mappings(project_id, local_session_id ASC);
    CREATE INDEX IF NOT EXISTS idx_workspace_search_cache_project_target_branch
      ON workspace_search_cache(project_id, deleted_at, target_id ASC, branch ASC);
    CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_project_created_id
      ON scheduled_tasks(project_id, created_at ASC, id ASC);
    CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_project_enabled_next_run
      ON scheduled_tasks(project_id, enabled, next_run_at ASC);
    -- Idempotency for agent-proposed schedules: confirming the same proposal
    -- twice (double click, two tabs) can only ever produce one row. Partial so
    -- ordinary schedules — both columns NULL — stay unconstrained explicitly,
    -- rather than relying on a dialect's NULL-distinctness rules. Doubles as
    -- the lookup index for the card's state recovery.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_scheduled_tasks_source
      ON scheduled_tasks(source_session_id, source_tool_use_id)
      WHERE source_tool_use_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_schedule_started_id
      ON scheduled_task_runs(schedule_id, started_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_project_started_id
      ON scheduled_task_runs(project_id, started_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_project_status
      ON scheduled_task_runs(project_id, status);
    CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_project_attention_finished_id
      ON scheduled_task_runs(
        project_id,
        coalesce(finished_at, started_at) DESC,
        id DESC
      ) WHERE status IN ('failed', 'timeout');
  `);

  // Migration: per-mapping notification sync provenance + watch window.
  // Existing mappings default to 'from_now' ON PURPOSE — an upgrade (or a
  // rebuilt front database attached to a long-lived worker) must not backfill
  // months of historical worker milestones as new unread notifications and a
  // sound storm. Only sessions this front newly creates get 'from_start'.
  const remoteMappingNotifyInfo = db.prepare("PRAGMA table_info(remote_session_mappings)").all() as { name: string }[];
  if (!remoteMappingNotifyInfo.some((col) => col.name === "notification_sync_start")) {
    db.exec("ALTER TABLE remote_session_mappings ADD COLUMN notification_sync_start TEXT NOT NULL DEFAULT 'from_now'");
  }
  if (!remoteMappingNotifyInfo.some((col) => col.name === "notification_watch_until")) {
    db.exec("ALTER TABLE remote_session_mappings ADD COLUMN notification_watch_until INTEGER");
  }
  if (!remoteMappingNotifyInfo.some((col) => col.name === "workspace_checkout_id")) {
    db.exec("ALTER TABLE remote_session_mappings ADD COLUMN workspace_checkout_id TEXT DEFAULT NULL");
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_remote_session_mappings_workspace_checkout
    ON remote_session_mappings(workspace_checkout_id)`);

  tightenWorkspaceCheckoutForeignKeys(db);

  // Migration: `?session=` URL aliases. Added after the checkout-FK rebuild
  // above, whose copy list names columns explicitly, so the rebuild can never
  // drop it. The alias is a pure function of the id, so existing rows are
  // backfilled here once; every insert writes it from then on.
  const remoteMappingAliasInfo = db.prepare("PRAGMA table_info(remote_session_mappings)").all() as { name: string }[];
  if (!remoteMappingAliasInfo.some((col) => col.name === "url_alias")) {
    db.exec("ALTER TABLE remote_session_mappings ADD COLUMN url_alias TEXT");
  }
  const unaliased = db.prepare("SELECT local_session_id FROM remote_session_mappings WHERE url_alias IS NULL").all() as { local_session_id: string }[];
  if (unaliased.length > 0) {
    const setAlias = db.prepare("UPDATE remote_session_mappings SET url_alias = ? WHERE local_session_id = ?");
    db.transaction(() => {
      for (const row of unaliased) setAlias.run(sessionUrlAlias(row.local_session_id), row.local_session_id);
    })();
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_remote_session_mappings_url_alias
    ON remote_session_mappings(url_alias)`);

  // Migration: add written_at to session_search_cache — the timestamp of the
  // last out-of-band write-through (session create/delete/title transiting the
  // server). Snapshot reconciliation only overrides rows whose write-through
  // is older than the snapshot's collection time.
  const sessionSearchCacheInfo = db.prepare("PRAGMA table_info(session_search_cache)").all() as { name: string }[];
  if (!sessionSearchCacheInfo.some((col) => col.name === "written_at")) {
    db.exec("ALTER TABLE session_search_cache ADD COLUMN written_at INTEGER");
  }
  if (!sessionSearchCacheInfo.some((col) => col.name === "status")) {
    db.exec("ALTER TABLE session_search_cache ADD COLUMN status TEXT NOT NULL DEFAULT 'unknown'");
  }
  if (!sessionSearchCacheInfo.some((col) => col.name === "agent_type")) {
    db.exec("ALTER TABLE session_search_cache ADD COLUMN agent_type TEXT");
  }
  if (!sessionSearchCacheInfo.some((col) => col.name === "model")) {
    db.exec("ALTER TABLE session_search_cache ADD COLUMN model TEXT");
  }
  if (!sessionSearchCacheInfo.some((col) => col.name === "last_user_message_at")) {
    db.exec("ALTER TABLE session_search_cache ADD COLUMN last_user_message_at INTEGER");
  }
  if (!sessionSearchCacheInfo.some((col) => col.name === "last_completed_at")) {
    db.exec("ALTER TABLE session_search_cache ADD COLUMN last_completed_at INTEGER");
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_session_search_cache_project_activity
    ON session_search_cache(project_id, deleted_at, last_active_at DESC, local_session_id ASC, target_id)`);

  // Migration: add review_span to workflow_runs — the review-scope span
  // (this_turn default, or session_start). Existing rows default to this_turn.
  const workflowRunsInfo = db.prepare("PRAGMA table_info(workflow_runs)").all() as { name: string }[];
  if (!workflowRunsInfo.some((col) => col.name === "review_span")) {
    db.exec("ALTER TABLE workflow_runs ADD COLUMN review_span TEXT NOT NULL DEFAULT 'this_turn'");
  }
  // Prepared-session lifecycle §10.4: the reviewer prompt inputs captured at
  // prepare survive a restart, so activation never rebuilds them from a
  // source conversation that kept moving.
  if (!workflowRunsInfo.some((col) => col.name === "prepared_context")) {
    db.exec("ALTER TABLE workflow_runs ADD COLUMN prepared_context TEXT");
  }
  // Review loop (Phase 2 cut 1): loop identity, round, cap and the parsed
  // verdict. Existing rows are single-pass reviews: loop_id NULL, round 1.
  for (const [name, ddl] of [
    ["loop_id", "loop_id TEXT"],
    ["round", "round INTEGER NOT NULL DEFAULT 1"],
    ["max_rounds", "max_rounds INTEGER"],
    ["verdict", "verdict TEXT"],
    // Repeat-until-done loops: every earlier row is a review.
    ["kind", "kind TEXT NOT NULL DEFAULT 'review'"],
    ["params", "params TEXT"],
    ["outcome_status", "outcome_status TEXT"],
    // Unattended review loops: set once the user steps in.
    ["loop_manual", "loop_manual INTEGER NOT NULL DEFAULT 0"],
    // A finished loop's card stays in Main Chat until the user closes it.
    // Earlier rows default to 0: no card resurfaces for an old loop.
    ["awaiting_dismissal", "awaiting_dismissal INTEGER NOT NULL DEFAULT 0"],
  ] as const) {
    if (!workflowRunsInfo.some((col) => col.name === name)) {
      db.exec(`ALTER TABLE workflow_runs ADD COLUMN ${ddl}`);
    }
  }
  // One repeat loop per workspace, enforced where a check-then-insert cannot
  // race: two loops would put two edit-mode sessions in one worktree. A loop
  // has exactly one active run at any time (settling N and inserting N+1 is
  // one transaction, the UPDATE first), so "one active repeat run per
  // (project, branch)" is the same statement. Created here, after the ALTERs:
  // the index names `kind`.
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_runs_one_repeat_loop
    ON workflow_runs(project_id, ifnull(branch, ''))
    WHERE kind = 'repeat' AND status IN ('preparing', 'running_task', 'waiting_resume')
  `);

  // Migration: add review_context_mode to the reviewer-creation durable
  // intents — blind review must survive a replay as blind, not silently
  // regain the context the user asked to withhold. Null = briefed (legacy).
  const reviewerIntentsInfo = db.prepare("PRAGMA table_info(remote_reviewer_creation_intents)").all() as { name: string }[];
  if (!reviewerIntentsInfo.some((col) => col.name === "review_context_mode")) {
    db.exec("ALTER TABLE remote_reviewer_creation_intents ADD COLUMN review_context_mode TEXT CHECK (review_context_mode IN ('briefed', 'blind'))");
  }
  // Review loop: a replayed creation must create the run as the loop the user
  // asked for, not silently as a single-pass review. Null = single-pass.
  if (!reviewerIntentsInfo.some((col) => col.name === "loop_max_rounds")) {
    db.exec("ALTER TABLE remote_reviewer_creation_intents ADD COLUMN loop_max_rounds INTEGER");
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS user_settings (
      user_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (user_id, key)
    );
  `);

  // Migrate legacy user-level settings out of global_settings. These three
  // keys used to be server-global; in SaaS multi-user mode that meant every
  // tenant shared one row (including chat_provider API keys). Copy them to
  // the "local" pseudo-user (the row no-auth mode reads), then delete the
  // global rows so no shared secret lingers. Under Clerk auth the "local"
  // rows are inert — real users start from defaults, which is intentional:
  // the old shared chat_provider key must not fall back to every tenant.
  // INSERT OR IGNORE keeps this idempotent and never clobbers a newer
  // user_settings row.
  const migrateUserSettings = db.transaction(() => {
    const USER_LEVEL_KEYS = ["terminal", "conversation", "chat_provider"];
    const placeholders = USER_LEVEL_KEYS.map(() => "?").join(", ");
    db.prepare(
      `INSERT OR IGNORE INTO user_settings (user_id, key, value)
       SELECT 'local', key, value FROM global_settings WHERE key IN (${placeholders})`,
    ).run(...USER_LEVEL_KEYS);
    db.prepare(`DELETE FROM global_settings WHERE key IN (${placeholders})`).run(...USER_LEVEL_KEYS);
  });
  migrateUserSettings();

  // Migration: executors hang off the workspace registry instead of the
  // removed executor_groups table. A group was keyed UNIQUE(project_id,
  // branch) — exactly the key `workspaces` uses — so this is a 1:1 remap of
  // the same scope, not a merge: no executor changes which branch it belongs
  // to and positions stay within their original bucket.
  //
  // Deliberately last in the migration chain: it copies every executor column,
  // so each earlier ALTER that adds one (pty/position/executor_type/
  // prompt_provider above, disabled_targets and lifecycle further up) must
  // already have run.
  const executorColsForWorkspace = db.prepare("PRAGMA table_info(executors)").all() as { name: string }[];
  if (executorColsForWorkspace.some((col) => col.name === "group_id")) {
    db.transaction(() => {
      const ensureWorkspace = db.prepare(
        `INSERT INTO workspaces (id, project_id, branch, status, error)
         VALUES (@id, @project_id, @branch, 'archived', NULL)
         ON CONFLICT(project_id, branch) DO NOTHING`,
      );

      // Every group that owns executors needs its workspace to exist. Most
      // already do (the registry registers one per worktree); the rest get an
      // "archived" row — no live checkout — which recomputeWorkspace promotes
      // to ready the first time a real checkout is registered for it.
      const groups = db.prepare(`
        SELECT DISTINCT g.project_id AS project_id, g.branch AS branch
          FROM executor_groups g
          JOIN executors e ON e.group_id = g.id
          JOIN projects p ON p.id = g.project_id
      `).all() as { project_id: string; branch: string }[];
      for (const group of groups) {
        ensureWorkspace.run({ id: crypto.randomUUID(), project_id: group.project_id, branch: group.branch });
      }

      // Executors whose group_id is NULL or dangling (the column was nullable,
      // and a group deleted while FK enforcement was off could orphan its rows)
      // land in the project's main workspace rather than being dropped by the
      // join below.
      const orphanProjects = db.prepare(`
        SELECT DISTINCT e.project_id AS project_id
          FROM executors e
          JOIN projects p ON p.id = e.project_id
         WHERE e.group_id IS NULL
            OR NOT EXISTS (SELECT 1 FROM executor_groups g WHERE g.id = e.group_id)
      `).all() as { project_id: string }[];
      for (const { project_id } of orphanProjects) {
        ensureWorkspace.run({ id: crypto.randomUUID(), project_id, branch: "" });
      }

      db.exec(`
        CREATE TABLE executors_workspace_new (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          name TEXT NOT NULL,
          command TEXT NOT NULL,
          executor_type TEXT DEFAULT 'command',
          prompt_provider TEXT,
          cwd TEXT,
          pty INTEGER DEFAULT 1,
          position INTEGER DEFAULT 0,
          disabled_targets TEXT DEFAULT '[]',
          lifecycle TEXT NOT NULL DEFAULT 'oneshot',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
          FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
        );

        INSERT INTO executors_workspace_new
          (id, project_id, workspace_id, name, command, executor_type,
           prompt_provider, cwd, pty, position, disabled_targets, lifecycle, created_at)
        SELECT e.id, e.project_id, w.id, e.name, e.command, e.executor_type,
               e.prompt_provider, e.cwd, e.pty,
               ROW_NUMBER() OVER (
                 PARTITION BY w.id ORDER BY e.position, e.created_at, e.id
               ) - 1,
               e.disabled_targets, e.lifecycle, e.created_at
          FROM executors e
          LEFT JOIN executor_groups g ON g.id = e.group_id
          JOIN workspaces w
            ON w.project_id = e.project_id AND w.branch = COALESCE(g.branch, '');
      `);

      // Renumbering above is per workspace, so orphans merging into an already
      // populated main workspace can't collide on position.
      const dropped = (db.prepare(
        "SELECT COUNT(*) AS n FROM executors WHERE id NOT IN (SELECT id FROM executors_workspace_new)",
      ).get() as { n: number }).n;
      if (dropped > 0) {
        // Only reachable for rows whose project row itself is gone — already
        // unreachable through every route. Logged rather than dropped silently.
        console.warn(`[storage] executor→workspace migration skipped ${dropped} executor(s) with no surviving project`);
      }

      db.exec(`
        DROP TABLE executors;
        ALTER TABLE executors_workspace_new RENAME TO executors;
        DROP TABLE IF EXISTS executor_groups;
      `);
    })();
  }

  // Created here rather than in the DDL block above: on a pre-migration
  // database that block runs while `executors` still has group_id and no
  // workspace_id, so indexing the new column there would throw at open.
  db.exec("CREATE INDEX IF NOT EXISTS idx_executors_workspace ON executors(workspace_id, position)");

  // Re-enable FK enforcement for runtime operations
  db.pragma("foreign_keys = ON");
};

export const createSqliteStorage = async (dbPath: string): Promise<Storage> => {
  await mkdir(path.dirname(dbPath), { recursive: true });

  // Best-effort head backup BEFORE the database is opened for real: what it
  // captures is the last state a known-good binary left behind, so this
  // binary's own migrations can't poison today's backup on the way in.
  // A backup failure must never block startup.
  try {
    maintainHeadBackup(dbPath);
  } catch (err) {
    console.warn(`[Storage] head backup failed (continuing without): ${err}`);
  }

  let db: BetterSqlite3Database;
  try {
    db = createDatabase(dbPath); // legacy DDL/migrations, kept verbatim
  } catch (err) {
    if (!isCorruptionError(err)) throw err;
    // The file can no longer be trusted. Preserve it for post-mortem, put
    // the newest head backup in place, and open that instead. Conversation
    // entries are not part of the head backup — the table comes back empty;
    // native_session_id still points at the CLI-side transcripts.
    const quarantined = quarantineCorruptDatabase(dbPath);
    const restored = restoreLatestHeadBackup(dbPath);
    console.error(
      `[Storage] DATABASE CORRUPT (${(err as Error).message}). `
      + `Moved the damaged file to ${quarantined}. `
      + (restored
        ? `Restored projects/sessions/executors/settings from ${restored}; conversation entries could not be restored.`
        : "No head backup was found — starting with an empty database."),
    );
    db = createDatabase(dbPath);
  }
  // Kysely wraps the same better-sqlite3 handle. Every repository group
  // (see storage/repositories/*.ts) consumes kdb/h via a factory function
  // spread into the returned object below — the query layer is fully on
  // Kysely; this file now only owns the legacy DDL (createDatabase) and
  // this assembly.
  registerContentMatchFunction(db);
  const kdb = new Kysely<DB>({ dialect: new SqliteDialect({ database: db }) });
  const h = sqliteHelpers;

  // Worker daemons run for weeks without a restart, so a startup-only backup
  // would go stale. Re-check on a sub-daily cadence: maintainHeadBackup is
  // a no-op when today's file already exists, so the tick is nearly free and
  // each new calendar day gets its backup within hours. unref() keeps the
  // timer from holding a finished process (or a test run) alive.
  const backupTimer = setInterval(() => {
    try {
      maintainHeadBackup(dbPath);
    } catch (err) {
      console.warn(`[Storage] periodic head backup failed (will retry): ${err}`);
    }
  }, 6 * 60 * 60 * 1000);
  backupTimer.unref();

  return {
    ...createCoreRepos(kdb, h),
    ...createWorkspaceRegistryRepo(kdb, h),
    ...createRemoteServerRepos(kdb, h),
    ...createExecutorRepos(kdb, h),
    ...createScheduledRepos(kdb, h),
    ...createAgentSessionRepos(kdb, h),
    ...createWorkspaceRepos(kdb, h),
    ...createCrossRemoteAuditRepo(kdb),
    ...createLlmUsageRepo(kdb),
    ...createWorkerRolloutRepo(kdb),
    ...createSessionRemoteGrantRepo(kdb),
    ...createPreviewLinkRepo(kdb),
    ...createSessionRemoteTouchRepo(kdb),
    ...createSessionRetentionHoldRepo(kdb),
    ...createMergeTargetsRepo(kdb),
    ...createSearchCacheRepos(kdb, h),
    ...createWorkflowRunRepos(kdb),
    ...createTurnSnapshotRepos(kdb),
    ...createWorkflowRunStepRepos(kdb),
    ...createNotificationRepos(kdb),
    ...createProjectChatRepos(kdb),

    close: async () => {
      clearInterval(backupTimer);
      // kdb.destroy() tears down the Kysely driver, which for SqliteDialect
      // calls db.close() on the wrapped better-sqlite3 handle — no separate
      // db.close() needed (verified against kysely's SqliteDriver.destroy()).
      await kdb.destroy();
    },
  };
};
