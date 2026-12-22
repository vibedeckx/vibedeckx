import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { SCHEMA_GENERATION } from "./storage/schema-generation.js";

/**
 * Acceptance-test hook for upgrade rollback (worker-auto-upgrade-design §11).
 * Not a user feature and not documented publicly.
 *
 * `<data-dir>/test-fail-start` holds `<version> [migrate]`. When `<version>` is
 * the running build's version, that build fails its start after opening the
 * database and before writing `.verified`, so the launcher counts it and rolls
 * back. Any other build ignores the file, so the rollback target starts fine.
 * With `migrate`, it first raises the schema generation past what any build
 * knows, as a destructive migration would: the rolled-back build only opens
 * the database if the pre-upgrade backup was restored.
 */
export const TEST_FAIL_START_FILE = "test-fail-start";

export interface TestFailStart {
  migrate: boolean;
}

export function readTestFailStart(dataDir: string, runningVersion: string): TestFailStart | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(dataDir, TEST_FAIL_START_FILE), "utf8");
  } catch {
    return undefined;
  }
  const [version, mode] = raw.trim().split(/\s+/);
  if (!version || version.replace(/^v/, "") !== runningVersion) return undefined;
  return { migrate: mode === "migrate" };
}

export function applyTestFailStart(hook: TestFailStart, dbPath: string): never {
  if (hook.migrate) {
    const db = new Database(dbPath);
    try {
      db.exec("CREATE TABLE IF NOT EXISTS test_fail_start_marker (at TEXT)");
      db.prepare("INSERT INTO test_fail_start_marker (at) VALUES (?)").run(new Date().toISOString());
      db.pragma(`user_version = ${SCHEMA_GENERATION + 1}`);
    } finally {
      db.close();
    }
  }
  throw new Error(
    `${TEST_FAIL_START_FILE} asks this build to fail its start${hook.migrate ? " after a destructive migration" : ""}`,
  );
}
