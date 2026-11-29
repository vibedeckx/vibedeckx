import { describe, expect, it, vi } from "vitest";
import type { Storage } from "../storage/types.js";
import { isLegacyMachineAlias, resolveProjectAgentMachine, withResolvedMachineModes } from "./project-machine.js";

function storageWith(remoteIds: string[]) {
  const update = vi.fn(async () => undefined);
  const storage = {
    projectRemotes: { getByProject: async () => remoteIds.map((id) => ({ remote_server_id: id })) },
    projects: { update },
  } as unknown as Storage;
  return { storage, update };
}

describe("resolveProjectAgentMachine", () => {
  it("keeps an agent_mode that names a machine", async () => {
    const { storage, update } = storageWith(["a", "b"]);
    expect(await resolveProjectAgentMachine(storage, { id: "p", agent_mode: "b" }, { persist: true })).toBe("b");
    expect(update).not.toHaveBeenCalled();
  });

  it.each(["local", "remote"])("resolves the legacy %s alias to the primary machine", async (alias) => {
    const { storage, update } = storageWith(["a", "b"]);
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await resolveProjectAgentMachine(storage, { id: "p", agent_mode: alias })).toBe("a");
    expect(update).not.toHaveBeenCalled();
    expect(await resolveProjectAgentMachine(storage, { id: "p", agent_mode: alias }, { persist: true })).toBe("a");
    expect(update).toHaveBeenCalledWith("p", { agent_mode: "a" });
  });

  it("leaves an alias alone when the project has no machine", async () => {
    const { storage } = storageWith([]);
    expect(await resolveProjectAgentMachine(storage, { id: "p", agent_mode: "local" })).toBe("local");
  });

  it("knows which values are aliases", () => {
    expect([isLegacyMachineAlias("local"), isLegacyMachineAlias("remote"), isLegacyMachineAlias("srv")]).toEqual([true, true, false]);
  });
});

describe("withResolvedMachineModes", () => {
  it("resolves and persists both legacy aliases", async () => {
    const { storage, update } = storageWith(["a", "b"]);
    const project = { id: "p", agent_mode: "local", executor_mode: "remote", name: "n" };
    expect(await withResolvedMachineModes(storage, project)).toEqual({ ...project, agent_mode: "a", executor_mode: "a" });
    expect(update).toHaveBeenCalledWith("p", { agent_mode: "a", executor_mode: "a" });
  });

  it("returns a project that already names machines untouched", async () => {
    const { storage, update } = storageWith(["a"]);
    const project = { id: "p", agent_mode: "b", executor_mode: "a" };
    expect(await withResolvedMachineModes(storage, project)).toBe(project);
    expect(update).not.toHaveBeenCalled();
  });

  it("keeps aliases on a project with no machine", async () => {
    const { storage, update } = storageWith([]);
    const project = { id: "p", agent_mode: "local", executor_mode: "local" };
    expect(await withResolvedMachineModes(storage, project)).toBe(project);
    expect(update).not.toHaveBeenCalled();
  });
});
