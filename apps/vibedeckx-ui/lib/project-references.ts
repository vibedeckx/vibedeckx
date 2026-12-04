import type { ContentPart } from "@/hooks/use-agent-session";
import type { ProjectReference, ProjectReferenceAccess } from "@/lib/api";
import { RESPONSE_LANGUAGE_HINT } from "./response-language-hint";

/**
 * The composer's Reference project: other projects of the user's that the next
 * message talks about ("do it the way foo does"). Sent as a `<vprojects>` block
 * appended to the message, naming each project's directory and the machine it
 * is on — resolved by the hub relative to the machine this session runs on
 * (packages/vibedeckx/src/project-references.ts) — so the user never has to
 * look a path up and the agent never has to hunt for one. The transcript shows
 * the block as a header meta, and the hub strips it from titles
 * (utils/conversation-title.ts).
 *
 * The same lookup is available to the agent as the `list_projects` session
 * tool, for a project the user only names in prose.
 */
export const VPROJECTS_MARKER_RE = /<vprojects(?:\s[^>]*)?>[\s\S]*?<\/vprojects>/g;

const INTRO = "Other projects of the user's that this message refers to, and where each one lives:";

const GUIDANCE: Record<Exclude<ProjectReferenceAccess, "unavailable">, string> = {
  local: 'access="local": a directory on the machine you are running on. Read it with your own file tools.',
  cross_remote: 'access="cross_remote": on another machine, which this session is granted. Read the path there with the'
    + " cross-remote MCP tools, addressing the machine by its machine_id.",
  needs_grant: 'access="needs_grant": on another machine this session is not granted, so you cannot read it. Tell the'
    + " user to grant that machine from the composer's + menu (Remote access).",
};

const READ_ONLY =
  "These projects are reference material: read them to answer or to follow their approach, and make changes only in the"
  + " current workspace unless the user explicitly asks you to change one of them.";

const escapeAttr = (value: string) => value.replace(/[\r\n]+/g, " ").replace(/[&<>"]/g, (c) => (
  c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&quot;"
));
const unescapeAttr = (value: string) =>
  value.replace(/&(amp|lt|gt|quot);/g, (_m, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"' })[e]!);

/** A picked project as the block needs it. */
export type ReferencedProject = Pick<ProjectReference, "id" | "name" | "path" | "machine" | "machine_id" | "same_machine">;

/**
 * How the session reaches a picked project when the message goes out. Judged
 * at send time against the grant chips then on screen: the pick itself adds the
 * machine's chip, but the user may have removed it since.
 */
export function referenceAccessAtSend(
  project: ReferencedProject,
  grantedServerIds: readonly string[],
): Exclude<ProjectReferenceAccess, "unavailable"> {
  if (project.same_machine) return "local";
  return grantedServerIds.includes(project.machine_id) ? "cross_remote" : "needs_grant";
}

export function buildProjectReferencesBlock(projects: ReferencedProject[], grantedServerIds: readonly string[]): string {
  const rows = projects.map((project) => ({ project, access: referenceAccessAtSend(project, grantedServerIds) }));
  const used = (["local", "cross_remote", "needs_grant"] as const).filter((a) => rows.some((r) => r.access === a));
  return [
    "<vprojects>",
    INTRO,
    ...rows.map(({ project, access }) => (
      `<project name="${escapeAttr(project.name)}" path="${escapeAttr(project.path)}" machine="${escapeAttr(project.machine)}"`
      + (access === "local" ? "" : ` machine_id="${escapeAttr(project.machine_id)}"`)
      + ` access="${access}" />`
    )),
    ...used.map((access) => GUIDANCE[access]),
    READ_ONLY,
    RESPONSE_LANGUAGE_HINT,
    "</vprojects>",
  ].join("\n");
}

/** Append the block to composed message content, after any text and markers. */
export function appendProjectReferences(
  content: string | ContentPart[],
  projects: ReferencedProject[],
  grantedServerIds: readonly string[],
): string | ContentPart[] {
  if (projects.length === 0) return content;
  const block = buildProjectReferencesBlock(projects, grantedServerIds);
  if (typeof content === "string") return content.length > 0 ? `${content}\n\n${block}` : block;
  return [...content, { type: "text", text: block }];
}

export interface ReferencedProjectRef {
  name: string;
  path: string;
  machine: string;
  local: boolean;
}

/** Pull the block out of message text; `refs` lists the projects it named, null when there was none. */
export function takeProjectReferencesMarker(text: string): { text: string; refs: ReferencedProjectRef[] | null } {
  let refs: ReferencedProjectRef[] | null = null;
  const stripped = text.replace(new RegExp(VPROJECTS_MARKER_RE.source, "g"), (block) => {
    refs ??= [];
    for (const m of block.matchAll(/<project name="([^"]*)" path="([^"]*)" machine="([^"]*)"[^>]*? access="([^"]*)" \/>/g)) {
      refs.push({ name: unescapeAttr(m[1]), path: unescapeAttr(m[2]), machine: unescapeAttr(m[3]), local: m[4] === "local" });
    }
    return "";
  });
  return refs === null ? { text, refs: null } : { text: stripped.trimEnd(), refs };
}
