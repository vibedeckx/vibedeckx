import { homedir } from "node:os";
import type { AgentType } from "../agent-types.js";
import type { AgentInstallSpec } from "./agent-install.js";
import { claudeInstallSpec } from "./claude-code/install.js";
import { codexInstallSpec } from "./codex/install.js";
import { fxInstallSpec } from "./fx/install.js";
import { detectBinary } from "./shared/binary.js";

const SPECS: Record<AgentType, AgentInstallSpec> = {
  "claude-code": claudeInstallSpec,
  codex: codexInstallSpec,
  fx: fxInstallSpec,
};

export function getInstallSpec(agentType: AgentType): AgentInstallSpec {
  return SPECS[agentType];
}

/**
 * The agent's CLI on this machine: on PATH, else where its own installer puts
 * it. Every launch of an agent CLI resolves through here, so a CLI installed
 * after the worker service started is found without a restart.
 */
export function detectAgentBinary(agentType: AgentType, options?: { refresh?: boolean }): string | null {
  const spec = SPECS[agentType];
  return detectBinary(spec.binaryName, {
    ...options,
    extraDirs: spec.binDirs({ platform: process.platform, home: homedir(), env: process.env }),
  });
}
