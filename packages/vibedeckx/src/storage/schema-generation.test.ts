import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createSqliteStorage,
  DatabaseTooNewError,
  EXIT_DATABASE_TOO_NEW,
  SCHEMA_GENERATION,
} from "./sqlite.js";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vdx-schema-gen-"));
  dbPath = path.join(dir, "data.sqlite");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const userVersion = (): number => {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.pragma("user_version", { simple: true }) as number;
  } finally {
    db.close();
  }
};

describe("schema generation (PRAGMA user_version)", () => {
  it("stamps a new database and one from before generations existed", async () => {
    await (await createSqliteStorage(dbPath)).close();
    expect(userVersion()).toBe(SCHEMA_GENERATION);

    const db = new Database(dbPath);
    db.pragma("user_version = 0");
    db.close();
    await (await createSqliteStorage(dbPath)).close();
    expect(userVersion()).toBe(SCHEMA_GENERATION);
  });

  it("refuses a database from a newer build without touching it", async () => {
    await (await createSqliteStorage(dbPath)).close();
    const db = new Database(dbPath);
    db.pragma(`user_version = ${SCHEMA_GENERATION + 1}`);
    db.exec("CREATE TABLE from_the_future (x)");
    db.close();

    const opened = createSqliteStorage(dbPath);
    await expect(opened).rejects.toBeInstanceOf(DatabaseTooNewError);
    await expect(opened).rejects.toMatchObject({ exitCode: EXIT_DATABASE_TOO_NEW });
    await expect(opened).rejects.toThrow(/newer version of vibedeckx/);
    expect(userVersion()).toBe(SCHEMA_GENERATION + 1);
    // Not mistaken for corruption: the file stays where it is.
    expect(fs.readdirSync(dir).filter((name) => name.includes(".corrupt-"))).toEqual([]);
  });
});
