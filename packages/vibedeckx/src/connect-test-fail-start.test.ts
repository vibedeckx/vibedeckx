import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { applyTestFailStart, readTestFailStart, TEST_FAIL_START_FILE } from "./connect-test-fail-start.js";
import { SCHEMA_GENERATION } from "./storage/schema-generation.js";

const dirs: string[] = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vdx-fail-start-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("test-fail-start hook", () => {
  it("is off without the file", () => {
    expect(readTestFailStart(tmp(), "0.3.66")).toBeUndefined();
  });

  it("only targets the named version", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, TEST_FAIL_START_FILE), "v0.3.66-rc.2\n");
    expect(readTestFailStart(dir, "0.3.66-rc.1")).toBeUndefined();
    expect(readTestFailStart(dir, "0.3.66-rc.2")).toEqual({ migrate: false });
  });

  it("migrate mode raises the schema generation before failing", () => {
    const dir = tmp();
    const dbPath = path.join(dir, "data.sqlite");
    new Database(dbPath).close();
    expect(() => applyTestFailStart({ migrate: true }, dbPath)).toThrow(/destructive migration/);
    const db = new Database(dbPath);
    expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_GENERATION + 1);
    db.close();
  });
});
