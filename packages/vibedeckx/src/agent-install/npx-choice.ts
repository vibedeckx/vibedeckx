/**
 * The user's "run with npx instead" choice, per agent, stored on the worker
 * (one machine = one worker data dir), so every launch path on the machine
 * reads it locally and nothing crosses the tunnel per launch.
 */
import { isAgentType, type AgentType } from "../agent-types.js";
import { npxFallbackAllowed } from "../protocol/agent-install.js";
import { getInstallSpec } from "../protocol/install-specs.js";
import type { Storage } from "../storage/types.js";

export const NPX_CHOICE_SETTING_KEY = "agent-install.npx-choice";

type Choices = Partial<Record<AgentType, boolean>>;

function parse(raw: string | undefined): Choices {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") return {};
    const out: Choices = {};
    for (const [k, v] of Object.entries(value)) if (isAgentType(k) && v === true) out[k] = true;
    return out;
  } catch {
    return {};
  }
}

/** A process without storage (route tests) has no choices: nothing was ever chosen there. */
export async function isNpxChosen(storage: Storage | undefined, agentType: AgentType): Promise<boolean> {
  if (!storage) return false;
  return parse(await storage.settings.get(NPX_CHOICE_SETTING_KEY))[agentType] === true;
}

export async function setNpxChoice(storage: Storage, agentType: AgentType, chosen: boolean): Promise<void> {
  await storage.settings.update(NPX_CHOICE_SETTING_KEY, (current) => {
    const next = parse(current);
    if (chosen) next[agentType] = true;
    else delete next[agentType];
    return JSON.stringify(next);
  });
}

/** With no native binary on this machine, may the agent run through npx? */
export async function mayRunViaNpx(
  storage: Storage,
  agentType: AgentType,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const spec = getInstallSpec(agentType);
  if (!spec.npxPackage) return false;
  return npxFallbackAllowed(spec, platform, await isNpxChosen(storage, agentType));
}
