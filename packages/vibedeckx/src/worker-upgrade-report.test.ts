import { describe, expect, it } from "vitest";
import { sanitizeWorkerUpgradeReport } from "./worker-upgrade-report.js";
import { WorkerUpgradeState } from "./worker-upgrade-state.js";

describe("upgrade report logPath", () => {
  it("survives the hub's sanitizing", () => {
    expect(sanitizeWorkerUpgradeReport({ state: "rolled-back", targetVersion: "0.3.70", logPath: "/d/logs/vibedeckx.log" }))
      .toEqual({ state: "rolled-back", targetVersion: "0.3.70", logPath: "/d/logs/vibedeckx.log" });
  });

  it("drops a non-string or oversized path", () => {
    expect(sanitizeWorkerUpgradeReport({ state: "idle", logPath: 42 })).toEqual({ state: "idle" });
    expect(sanitizeWorkerUpgradeReport({ state: "idle", logPath: "x".repeat(2000) })).toEqual({ state: "idle" });
  });

  it("is attached to every report the worker sends", () => {
    const state = new WorkerUpgradeState("native-service", { state: "idle" }, "/d/logs/vibedeckx.log");
    state.set({ state: "rolled-back", targetVersion: "0.3.70" });
    expect(state.current()).toEqual({ state: "rolled-back", targetVersion: "0.3.70", logPath: "/d/logs/vibedeckx.log" });
    expect(new WorkerUpgradeState("native-service").current()).toEqual({ state: "idle" });
  });
});
