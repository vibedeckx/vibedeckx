import type { AgentType } from "../agent-types.js";
import type { AgentAuthSpec, AuthMethod } from "./agent-auth.js";
import { claudeAuthSpec } from "./claude-code/auth.js";
import { codexAuthSpec } from "./codex/auth.js";
import { fxAuthSpec } from "./fx/auth.js";

const SPECS: Record<AgentType, AgentAuthSpec> = {
  "claude-code": claudeAuthSpec,
  codex: codexAuthSpec,
  fx: fxAuthSpec,
};

export function getAuthSpec(agentType: AgentType): AgentAuthSpec {
  return SPECS[agentType];
}

export function findAuthMethod(agentType: AgentType, methodId: string): AuthMethod | undefined {
  return SPECS[agentType].methods.find((m) => m.id === methodId);
}
