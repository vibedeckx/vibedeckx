import type { Project, Storage } from "../storage/types.js";

/**
 * `agent_mode` / `executor_mode` values that name no machine: "local" (from
 * when the hub ran projects itself) and "remote" (the single remote before a
 * project could have several). Both mean the project's primary machine.
 */
export function isLegacyMachineAlias(mode: string | null | undefined): boolean {
  return mode === "local" || mode === "remote";
}

/**
 * The machine a project's agent sessions run on: `agent_mode`, with a legacy
 * alias resolved to the primary (first-linked) machine. With `persist`, the
 * resolved id is written back so later requests skip the lookup.
 *
 * A legacy alias on a project with no machine stays as it is; callers then fail
 * to find a remote config for it, which is the right answer — there is nowhere
 * to run.
 */
export async function resolveProjectAgentMachine(
  storage: Storage,
  project: Pick<Project, "id" | "agent_mode">,
  opts: { persist?: boolean } = {},
): Promise<string> {
  if (!isLegacyMachineAlias(project.agent_mode)) return project.agent_mode;
  const remotes = await storage.projectRemotes.getByProject(project.id);
  if (remotes.length === 0) return project.agent_mode;
  const primary = remotes[0].remote_server_id;
  if (opts.persist) {
    await storage.projects.update(project.id, { agent_mode: primary });
    console.log(`[API] Auto-resolved agent_mode from '${project.agent_mode}' to '${primary}' (legacy value)`);
  }
  return primary;
}
