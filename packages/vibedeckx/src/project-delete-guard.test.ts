import { describe, expect, it } from "vitest";
import { collectExecutorBlockers, findRunningSessions } from "./project-delete-guard.js";
import type { RemoteExecutorInfo } from "./server-types.js";
import type { ProjectRemoteWithServer } from "./storage/types.js";

const remote = (id: string, name: string): ProjectRemoteWithServer => ({
  id: `pr-${id}`, project_id: "p1", remote_server_id: id, remote_path: `/src/${id}`,
  server_name: name,
} as unknown as ProjectRemoteWithServer);

const sources = (map: Array<[string, RemoteExecutorInfo]>, extra: Partial<Parameters<typeof collectExecutorBlockers>[1]> = {}) => ({
  remoteExecutorMap: new Map(map),
  isOnline: () => true,
  runningSchedules: [],
  ...extra,
});

describe("findRunningSessions", () => {
  it("counts only turns in progress, per machine", async () => {
    const sessions = await findRunningSessions([remote("a", "alpha"), remote("b", "beta")], async (r) =>
      r.remote_server_id === "b"
        ? [{ branch: null, title: "Fix bug", status: "running" }, { branch: "x", status: "stopped" }]
        : [{ branch: "dev", title: "idle", status: "stopped" }]);
    expect(sessions).toEqual([{ machine: "beta", branch: null, title: "Fix bug" }]);
  });

  it("treats a machine that cannot answer as idle", async () => {
    const sessions = await findRunningSessions([remote("a", "alpha"), remote("b", "beta")], async (r) => {
      if (r.remote_server_id === "a") throw new Error("offline");
      return null;
    });
    expect(sessions).toEqual([]);
  });
});

describe("collectExecutorBlockers", () => {
  it("lists this project's live executors and scheduled runs with their ids", () => {
    const blockers = collectExecutorBlockers("p1", sources([
      ["x1", { remoteServerId: "a", remoteProcessId: "1", executorId: "e1", projectId: "p1", branch: "dev" }],
      ["x2", { remoteServerId: "a", remoteProcessId: "2", executorId: "schedule-s1", projectId: "p1" }],
      ["x3", { remoteServerId: "a", remoteProcessId: "3", executorId: "e9", projectId: "other" }],
      ["x4", { remoteServerId: "a", remoteProcessId: "4", executorId: "e2", projectId: "p1", stoppedEmitted: true }],
      ["t1", { remoteServerId: "a", remoteProcessId: "5", executorId: "", projectId: "p1" }],
    ]));
    expect(blockers).toEqual([
      { remoteServerId: "a", kind: "executor", id: "e1", branch: "dev" },
      { remoteServerId: "a", kind: "schedule", id: "s1", branch: null },
    ]);
  });

  it("lets nothing on an offline machine block", () => {
    const blockers = collectExecutorBlockers("p1", sources(
      [["x1", { remoteServerId: "gone", remoteProcessId: "1", executorId: "e1", projectId: "p1" }]],
      {
        isOnline: (id) => id !== "gone",
        runningSchedules: [{ id: "s1", target: "gone" }],
      },
    ));
    expect(blockers).toEqual([]);
  });

  it("counts scheduler runs not yet registered, once each", () => {
    const blockers = collectExecutorBlockers("p1", sources(
      [["x2", { remoteServerId: "a", remoteProcessId: "2", executorId: "schedule-s1", projectId: "p1" }]],
      { runningSchedules: [{ id: "s1", target: "a" }, { id: "s2", target: "a" }] },
    ));
    expect(blockers).toEqual([
      { remoteServerId: "a", kind: "schedule", id: "s1", branch: null },
      { remoteServerId: "a", kind: "schedule", id: "s2", branch: null },
    ]);
  });
});
