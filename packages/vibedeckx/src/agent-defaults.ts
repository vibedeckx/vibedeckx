import { DEFAULT_AGENT_TYPE, isAgentType, type AgentType } from "./agent-types.js";

/**
 * Which agent a new conversation in the Agent window starts with. Per user,
 * stored in `user_settings` under AGENT_DEFAULTS_SETTING_KEY.
 *
 * - `last`: the agent of the conversation the user last started (or switched
 *   to) by hand in the Agent window. Sessions the system starts for them —
 *   reviewers, loop items, Main Chat spawns — never record here, because only
 *   the Agent window's own send/switch paths call the last-used route.
 * - `fixed`: always `fixedAgentType`.
 */
export const AGENT_DEFAULTS_SETTING_KEY = "agent_defaults";

export type AgentDefaultMode = "last" | "fixed";

export interface AgentDefaultsSettings {
  mode: AgentDefaultMode;
  fixedAgentType: AgentType;
  /** null until the user has started a conversation by hand. */
  lastUsedAgentType: AgentType | null;
}

export const DEFAULT_AGENT_DEFAULTS: AgentDefaultsSettings = {
  mode: "last",
  fixedAgentType: DEFAULT_AGENT_TYPE,
  lastUsedAgentType: null,
};

export function isAgentDefaultMode(value: unknown): value is AgentDefaultMode {
  return value === "last" || value === "fixed";
}

/** Field-by-field: a bad or retired field falls back alone, never the whole row. */
export function parseAgentDefaults(saved: string | undefined): AgentDefaultsSettings {
  if (!saved) return { ...DEFAULT_AGENT_DEFAULTS };
  let parsed: Record<string, unknown>;
  try {
    const raw: unknown = JSON.parse(saved);
    if (!raw || typeof raw !== "object") return { ...DEFAULT_AGENT_DEFAULTS };
    parsed = raw as Record<string, unknown>;
  } catch {
    return { ...DEFAULT_AGENT_DEFAULTS };
  }
  return {
    mode: isAgentDefaultMode(parsed.mode) ? parsed.mode : DEFAULT_AGENT_DEFAULTS.mode,
    fixedAgentType: isAgentType(parsed.fixedAgentType)
      ? parsed.fixedAgentType
      : DEFAULT_AGENT_DEFAULTS.fixedAgentType,
    lastUsedAgentType: isAgentType(parsed.lastUsedAgentType) ? parsed.lastUsedAgentType : null,
  };
}

/** The agent a new conversation should start with under these settings. */
export function resolveDefaultAgentType(settings: AgentDefaultsSettings): AgentType {
  if (settings.mode === "fixed") return settings.fixedAgentType;
  return settings.lastUsedAgentType ?? DEFAULT_AGENT_TYPE;
}
