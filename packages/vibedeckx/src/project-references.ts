/**
 * Where the user's OTHER projects live, as seen from one agent session — the
 * data behind both ways a session learns about another project:
 *
 * - the composer's "Reference project" chip, where the user picks one and the
 *   message carries a `<vprojects>` block (apps/vibedeckx-ui/lib/project-references.ts);
 * - the `list_projects` session tool, for when the user just names a project
 *   in prose and the agent has to look it up.
 *
 * A project can be linked to several machines. An agent reads files with its
 * own tools only on the machine it runs on, so a link on that machine always
 * wins; otherwise the project is reachable only through the cross-remote
 * gateway, which needs that machine's tier to be on and a session grant.
 */
import type { CrossRemoteAccess, Storage } from "./storage/types.js";

/**
 * How the session can read the project:
 * - `local`: linked on the session's own machine — an ordinary path.
 * - `cross_remote`: on another machine this session is already granted.
 * - `needs_grant`: on another machine the user could grant (tier is on).
 * - `unavailable`: only on machines the session cannot be given — their
 *   cross-remote access is off, or this server offers no session grants.
 */
export type ProjectReferenceAccess = "local" | "cross_remote" | "needs_grant" | "unavailable";

export interface ProjectReference {
  id: string;
  name: string;
  path: string;
  machine: string;
  machine_id: string;
  same_machine: boolean;
  access: ProjectReferenceAccess;
  /** The machine's cross-remote tier; what a grant on it would allow. */
  machine_access: CrossRemoteAccess;
  machine_online: boolean;
}

interface Location {
  machine_id: string;
  machine: string;
  path: string;
  online: boolean;
  tier: CrossRemoteAccess;
}

/**
 * The one link to report for a project. Same machine first. Among the others,
 * a machine that is online before one that is not — an offline copy cannot be
 * read however well it is granted — and within each, one the session already
 * holds a grant on (so a reference never asks for a second machine when one in
 * hand will do). Within a rank the project's own order (primary first) decides.
 */
function pickLocation(
  locations: Location[],
  sourceServerId: string | undefined,
  grantedIds: ReadonlySet<string>,
  grantsSupported: boolean,
): { location: Location; access: ProjectReferenceAccess } | null {
  const same = locations.find((l) => l.machine_id === sourceServerId);
  if (same) return { location: same, access: "local" };
  const rank = (l: Location): number => {
    if (l.tier === "off") return 4;
    return (l.online ? 0 : 2) + (grantedIds.has(l.machine_id) ? 0 : 1);
  };
  let best: Location | null = null;
  for (const l of locations) if (!best || rank(l) < rank(best)) best = l;
  if (!best) return null;
  const access = best.tier === "off" || !grantsSupported
    ? "unavailable"
    : grantedIds.has(best.machine_id) ? "cross_remote" : "needs_grant";
  return { location: best, access };
}

export async function listProjectReferences(
  storage: Pick<Storage, "projects" | "projectRemotes" | "remoteServers">,
  opts: {
    /** Owner scope; undefined on a solo hub, where projects are ownerless. */
    userId: string | undefined;
    /** The session's own project, left out of the list. */
    excludeProjectId?: string;
    /** The machine the session runs on. */
    sourceServerId?: string;
    /** Machines the session is (or, for a draft, will be) granted. */
    grantedServerIds?: Iterable<string>;
    /**
     * False on a server that offers no session grants (server.ts
     * `crossRemoteSessionGrants`): nothing on another machine can be granted,
     * so it is reported `unavailable` rather than `needs_grant`. Default true.
     */
    grantsSupported?: boolean;
    /** Case-insensitive match on the project name. */
    query?: string;
  },
): Promise<ProjectReference[]> {
  const term = opts.query?.trim().toLowerCase();
  const projects = (await storage.projects.getAll(opts.userId))
    .filter((p) => p.id !== opts.excludeProjectId)
    .filter((p) => !term || p.name.toLowerCase().includes(term));
  if (projects.length === 0) return [];

  const [links, servers] = await Promise.all([
    storage.projectRemotes.listByProjects(projects.map((p) => p.id)),
    storage.remoteServers.getAll(opts.userId),
  ]);
  // Only machines the caller can see: a link to a server outside their scope
  // names nothing they could grant or read.
  const serverById = new Map(servers.map((s) => [s.id, s]));
  const byProject = new Map<string, Location[]>();
  for (const link of links) {
    const server = serverById.get(link.remote_server_id);
    if (!server) continue;
    const list = byProject.get(link.project_id) ?? [];
    list.push({
      machine_id: server.id,
      machine: server.name,
      path: link.remote_path,
      online: server.status === "online",
      tier: server.cross_remote_access,
    });
    byProject.set(link.project_id, list);
  }

  const granted = new Set(opts.grantedServerIds ?? []);
  const refs: ProjectReference[] = [];
  for (const project of projects) {
    const picked = pickLocation(byProject.get(project.id) ?? [], opts.sourceServerId, granted, opts.grantsSupported !== false);
    // Linked to no machine (or none the caller can see): there is no path to give.
    if (!picked) continue;
    refs.push({
      id: project.id,
      name: project.name,
      path: picked.location.path,
      machine: picked.location.machine,
      machine_id: picked.location.machine_id,
      same_machine: picked.access === "local",
      access: picked.access,
      machine_access: picked.location.tier,
      machine_online: picked.location.online,
    });
  }
  return refs.sort((a, b) => a.name.localeCompare(b.name));
}
