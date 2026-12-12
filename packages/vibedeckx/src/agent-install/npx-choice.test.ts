import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { createSqliteStorage } from "../storage/sqlite.js";
import type { Storage } from "../storage/types.js";
import { isNpxChosen, mayRunViaNpx, NPX_CHOICE_SETTING_KEY, setNpxChoice } from "./npx-choice.js";

describe("npx choice", () => {
  let dir: string;
  let storage: Storage;
  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "vdx-npx-choice-"));
    storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
  });
  afterEach(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("is per agent, persists, and can be cleared", async () => {
    expect(await isNpxChosen(storage, "codex")).toBe(false);
    await setNpxChoice(storage, "codex", true);
    expect(await isNpxChosen(storage, "codex")).toBe(true);
    expect(await isNpxChosen(storage, "claude-code")).toBe(false);
    await setNpxChoice(storage, "codex", false);
    expect(await isNpxChosen(storage, "codex")).toBe(false);
  });

  it("ignores a malformed stored value", async () => {
    await storage.settings.set(NPX_CHOICE_SETTING_KEY, "{not json");
    expect(await isNpxChosen(storage, "codex")).toBe(false);
    await storage.settings.set(NPX_CHOICE_SETTING_KEY, JSON.stringify({ codex: "yes", nope: true, "claude-code": true }));
    expect(await isNpxChosen(storage, "codex")).toBe(false);
    expect(await isNpxChosen(storage, "claude-code")).toBe(true);
  });

  it("native first: npx only when chosen, or where there is no installer to offer", async () => {
    expect(await mayRunViaNpx(storage, "codex", "linux")).toBe(false);
    expect(await mayRunViaNpx(storage, "codex", "darwin")).toBe(false);
    expect(await mayRunViaNpx(storage, "codex", "win32")).toBe(true);
    // fx has no npm package at all.
    expect(await mayRunViaNpx(storage, "fx", "win32")).toBe(false);
    await setNpxChoice(storage, "codex", true);
    expect(await mayRunViaNpx(storage, "codex", "linux")).toBe(true);
    expect(await mayRunViaNpx(storage, "claude-code", "linux")).toBe(false);
  });

  it("no storage: nothing was ever chosen", async () => {
    expect(await isNpxChosen(undefined, "codex")).toBe(false);
  });
});
