import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { createSqliteStorage } from "./storage/sqlite.js";
import type { Storage } from "./storage/types.js";
import {
  parseWorkerRollout,
  readWorkerRollout,
  readWorkerUpgradeEnv,
  resolveUpgradeTarget,
  updateWorkerRollout,
  WORKER_ROLLOUT_SETTING_KEY,
  type UpgradeTargetInput,
} from "./worker-upgrade-target.js";

const base: UpgradeTargetInput = {
  env: { upgradesOff: false },
  channel: "stable",
  npmLatest: "0.3.70",
  rollout: { stableVersion: "0.3.69", haltedVersions: [] },
  workerVersion: "0.3.65",
};
const resolve = (patch: Partial<UpgradeTargetInput>) => resolveUpgradeTarget({ ...base, ...patch });

describe("resolveUpgradeTarget", () => {
  it("stable ring follows the confirmed stableVersion, not npm latest", () => {
    expect(resolve({})).toEqual({ kind: "push", version: "0.3.69", source: "stable" });
  });

  it("canary ring follows npm latest", () => {
    expect(resolve({ channel: "canary" })).toEqual({ kind: "push", version: "0.3.70", source: "canary" });
  });

  it("stable ring pushes nothing without a stableVersion — no fallback to npm latest", () => {
    expect(resolve({ rollout: { haltedVersions: [] } })).toEqual({ kind: "none", reason: "no-stable-version" });
    // …even when npm has a newer release and the worker is far behind.
    expect(resolve({ rollout: { haltedVersions: [] }, npmLatest: "1.0.0", workerVersion: "0.2.0" }).kind).toBe("none");
  });

  it("canary ring pushes nothing while npm latest is unknown", () => {
    expect(resolve({ channel: "canary", npmLatest: undefined })).toEqual({ kind: "none", reason: "latest-unknown" });
    expect(resolve({ channel: "canary", npmLatest: "garbage" })).toEqual({ kind: "none", reason: "latest-unknown" });
  });

  it("VIBEDECKX_WORKER_UPGRADES=off pushes nothing, whatever else is set", () => {
    const off = { upgradesOff: true, overrideVersion: "0.4.0" };
    expect(resolve({ env: off })).toEqual({ kind: "none", reason: "disabled" });
    expect(resolve({ env: off, channel: "canary" })).toEqual({ kind: "none", reason: "disabled" });
  });

  it("the override forces one version on every ring", () => {
    const env = { upgradesOff: false, overrideVersion: "0.3.68" };
    expect(resolve({ env })).toEqual({ kind: "push", version: "0.3.68", source: "override" });
    expect(resolve({ env, channel: "canary" })).toEqual({ kind: "push", version: "0.3.68", source: "override" });
    // …including a stable ring with nothing confirmed.
    expect(resolve({ env, rollout: { haltedVersions: [] } })).toEqual({ kind: "push", version: "0.3.68", source: "override" });
  });

  it("a halted version is not pushed, on any ring or through the override", () => {
    const rollout = { stableVersion: "0.3.69", haltedVersions: ["0.3.69", "0.3.70"] };
    expect(resolve({ rollout })).toEqual({ kind: "none", reason: "halted", version: "0.3.69", source: "stable" });
    expect(resolve({ rollout, channel: "canary" })).toMatchObject({ kind: "none", reason: "halted", version: "0.3.70" });
    expect(resolve({ rollout, env: { upgradesOff: false, overrideVersion: "0.3.70" } })).toMatchObject({ kind: "none", reason: "halted" });
  });

  it("never downgrades and never re-pushes the running version", () => {
    expect(resolve({ workerVersion: "0.3.69" })).toMatchObject({ kind: "none", reason: "up-to-date" });
    expect(resolve({ workerVersion: "0.3.80" })).toMatchObject({ kind: "none", reason: "up-to-date" });
    expect(resolve({ env: { upgradesOff: false, overrideVersion: "0.3.60" } })).toMatchObject({ kind: "none", reason: "up-to-date" });
  });

  it("a release is newer than its own prerelease (a -staging worker gets the release)", () => {
    expect(resolve({ workerVersion: "0.3.69-staging.gabc123" })).toEqual({ kind: "push", version: "0.3.69", source: "stable" });
  });

  it("cannot judge a worker whose version is missing or unparseable", () => {
    expect(resolve({ workerVersion: undefined })).toMatchObject({ kind: "none", reason: "worker-version-unknown" });
    expect(resolve({ workerVersion: "unknown" })).toMatchObject({ kind: "none", reason: "worker-version-unknown" });
  });
});

describe("readWorkerUpgradeEnv", () => {
  it("reads the off switch case-insensitively", () => {
    expect(readWorkerUpgradeEnv({ VIBEDECKX_WORKER_UPGRADES: "OFF" }).upgradesOff).toBe(true);
    expect(readWorkerUpgradeEnv({ VIBEDECKX_WORKER_UPGRADES: "on" }).upgradesOff).toBe(false);
    expect(readWorkerUpgradeEnv({}).upgradesOff).toBe(false);
  });

  it("accepts a version override with or without a v, and flags anything else", () => {
    expect(readWorkerUpgradeEnv({ VIBEDECKX_WORKER_TARGET_VERSION: "v0.3.70" }).overrideVersion).toBe("0.3.70");
    expect(readWorkerUpgradeEnv({ VIBEDECKX_WORKER_TARGET_VERSION: " 0.3.70 " }).overrideVersion).toBe("0.3.70");
    const bad = readWorkerUpgradeEnv({ VIBEDECKX_WORKER_TARGET_VERSION: "latest" });
    expect(bad.overrideVersion).toBeUndefined();
    expect(bad.invalidOverride).toBe("latest");
  });
});

describe("worker_rollout setting", () => {
  it("parses tolerantly: malformed input means nothing confirmed, nothing halted", () => {
    expect(parseWorkerRollout(undefined)).toEqual({ haltedVersions: [] });
    expect(parseWorkerRollout("not json")).toEqual({ haltedVersions: [] });
    expect(parseWorkerRollout("[]")).toEqual({ haltedVersions: [] });
    expect(parseWorkerRollout(JSON.stringify({ stableVersion: "nope", haltedVersions: ["0.3.1", 7, "0.3.1", "x"], rolloutPercent: 250 })))
      .toEqual({ haltedVersions: ["0.3.1"] });
    expect(parseWorkerRollout(JSON.stringify({ stableVersion: "0.3.69", haltedVersions: [], rolloutPercent: 10 })))
      .toEqual({ stableVersion: "0.3.69", haltedVersions: [], rolloutPercent: 10 });
  });

  describe("in storage", () => {
    let storage: Storage;
    let dir: string;
    beforeEach(async () => {
      dir = mkdtempSync(path.join(tmpdir(), "vdx-rollout-"));
      storage = await createSqliteStorage(path.join(dir, "test.sqlite"));
    });
    afterEach(async () => {
      await storage.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it("reads an empty rollout when unset, and round-trips updates in the global settings row", async () => {
      expect(await readWorkerRollout(storage)).toEqual({ haltedVersions: [] });
      await updateWorkerRollout(storage, (r) => ({ ...r, stableVersion: "0.3.69" }));
      const next = await updateWorkerRollout(storage, (r) => ({ ...r, haltedVersions: [...r.haltedVersions, "0.3.70"] }));
      expect(next).toEqual({ stableVersion: "0.3.69", haltedVersions: ["0.3.70"] });
      expect(await readWorkerRollout(storage)).toEqual(next);
      expect(JSON.parse((await storage.settings.get(WORKER_ROLLOUT_SETTING_KEY))!)).toEqual(next);
    });

    it("drops invalid values on write instead of persisting them", async () => {
      await updateWorkerRollout(storage, () => ({ stableVersion: "latest", haltedVersions: ["0.3.1", "bad"] }));
      expect(await readWorkerRollout(storage)).toEqual({ haltedVersions: ["0.3.1"] });
    });
  });
});
