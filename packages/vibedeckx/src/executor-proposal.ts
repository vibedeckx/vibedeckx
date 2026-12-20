import { z } from "zod";
import { EXECUTOR_PRESETS, findExecutorPreset } from "./executor-presets.js";
import type { ExecutorLifecycle, ExecutorType } from "./storage/types.js";

/**
 * An executor Commander proposes and the user confirms. The proposal is what
 * the confirmation card shows and what gets created: nothing is stored until
 * the user approves it, and they may edit it on the card first.
 */
export interface ExecutorProposal {
  name: string;
  command: string;
  executorType: ExecutorType;
  lifecycle: ExecutorLifecycle;
  /** Directory to run in, relative to the workspace root (or absolute); null = the root. */
  cwd: string | null;
  pty: boolean;
  /** The preset it started from, if any — shown on the card. */
  preset: string | null;
}

const MAX_NAME_LENGTH = 80;
const MAX_COMMAND_LENGTH = 8000;

const presetIds = EXECUTOR_PRESETS.map((preset) => preset.id) as [string, ...string[]];

/** What the model passes to createExecutor. */
export const createExecutorInputSchema = z.object({
  preset: z.enum(presetIds).optional().describe(
    "Start from a preset by id. Its name, command and settings are used unless you override them here.",
  ),
  name: z.string().optional().describe("Short display name, unique in this workspace (e.g. \"Test\", \"Dev Server\"). Required without a preset."),
  command: z.string().optional().describe(
    "For type \"command\": the shell command, exactly as it should run from the workspace root (or from cwd). For type \"prompt\": the instruction handed to a coding agent. Required without a preset.",
  ),
  type: z.enum(["command", "prompt"]).optional().describe("\"command\" (default) runs a shell command; \"prompt\" hands the text to a coding agent."),
  lifecycle: z.enum(["oneshot", "service"]).optional().describe(
    "\"service\" for a process that keeps running until stopped (dev server, watcher); \"oneshot\" (default) for one that ends by itself (build, test, script).",
  ),
  cwd: z.string().optional().describe("Directory to run in, relative to the workspace root. Omit for the root."),
});
export type CreateExecutorInput = z.infer<typeof createExecutorInputSchema>;

/** What the confirmation card sends back when the user changed the proposal. */
const proposalEditsSchema = z.object({
  name: z.string(),
  command: z.string(),
  lifecycle: z.enum(["oneshot", "service"]),
  cwd: z.string().nullable(),
}).partial();

type Resolved = { ok: true; proposal: ExecutorProposal } | { ok: false; message: string };

function finish(fields: Omit<ExecutorProposal, "cwd"> & { cwd: string | null | undefined }): Resolved {
  const name = fields.name.trim();
  const command = fields.command.trim();
  if (!name) return { ok: false, message: "An executor needs a name." };
  if (name.length > MAX_NAME_LENGTH) return { ok: false, message: `The name is too long (max ${MAX_NAME_LENGTH} characters).` };
  if (!command) return { ok: false, message: "An executor needs a command." };
  if (command.length > MAX_COMMAND_LENGTH) return { ok: false, message: `The command is too long (max ${MAX_COMMAND_LENGTH} characters).` };
  const prompt = fields.executorType === "prompt";
  return {
    ok: true,
    proposal: {
      ...fields,
      name,
      command,
      cwd: fields.cwd?.trim() || null,
      // Only a command can be a long-running service; a prompt run always ends.
      lifecycle: prompt ? "oneshot" : fields.lifecycle,
    },
  };
}

/** Turn the model's tool input into the full proposal, filling in from the preset. */
export function resolveExecutorProposal(input: CreateExecutorInput): Resolved {
  const preset = input.preset ? findExecutorPreset(input.preset) : undefined;
  if (input.preset && !preset) {
    return { ok: false, message: `Unknown preset "${input.preset}". Presets: ${presetIds.join(", ")}.` };
  }
  const name = input.name ?? preset?.name;
  const command = input.command ?? preset?.command;
  if (!name?.trim() || !command?.trim()) {
    return { ok: false, message: "Give a name and a command, or a preset to take them from." };
  }
  const executorType = input.type ?? preset?.executor_type ?? "command";
  return finish({
    name,
    command,
    executorType,
    lifecycle: input.lifecycle ?? preset?.lifecycle ?? "oneshot",
    cwd: input.cwd,
    // A prompt run always gets a terminal (as in the Add Executor dialog).
    pty: executorType === "prompt" ? true : preset?.pty ?? true,
    preset: preset?.id ?? null,
  });
}

/**
 * Apply what the user changed on the card. The type is not editable there: a
 * shell command turned into an agent prompt (or back) is a different proposal.
 */
export function applyProposalEdits(proposal: ExecutorProposal, edits: unknown): Resolved {
  const parsed = proposalEditsSchema.safeParse(edits);
  if (!parsed.success) return { ok: false, message: "Invalid executor fields." };
  const { name, command, lifecycle, cwd } = parsed.data;
  return finish({
    ...proposal,
    ...(name !== undefined ? { name } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(lifecycle !== undefined ? { lifecycle } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  });
}

/** The preset list as the tool description shows it to the model. */
export function describePresets(): string {
  return EXECUTOR_PRESETS.map((preset) =>
    preset.executor_type === "command"
      ? `${preset.id} (command: \`${preset.command}\`${preset.lifecycle === "service" ? ", service" : ""})`
      : `${preset.id} (prompt: ${preset.description})`,
  ).join("; ");
}
