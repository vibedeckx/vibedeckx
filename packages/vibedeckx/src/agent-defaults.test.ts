import { describe, it, expect } from "vitest";
import { parseAgentDefaults, resolveDefaultAgentType } from "./agent-defaults.js";

describe("agent defaults", () => {
  it("parses field by field, dropping only the bad field", () => {
    expect(parseAgentDefaults(JSON.stringify({ mode: "fixed", fixedAgentType: "retired", lastUsedAgentType: "codex" })))
      .toEqual({ mode: "fixed", fixedAgentType: "claude-code", lastUsedAgentType: "codex" });
    expect(parseAgentDefaults("not json")).toEqual({ mode: "last", fixedAgentType: "claude-code", lastUsedAgentType: null });
    expect(parseAgentDefaults(undefined).mode).toBe("last");
  });

  it("resolves last-used with a Claude Code fallback, or the fixed agent", () => {
    expect(resolveDefaultAgentType({ mode: "last", fixedAgentType: "fx", lastUsedAgentType: null })).toBe("claude-code");
    expect(resolveDefaultAgentType({ mode: "last", fixedAgentType: "fx", lastUsedAgentType: "codex" })).toBe("codex");
    expect(resolveDefaultAgentType({ mode: "fixed", fixedAgentType: "fx", lastUsedAgentType: "codex" })).toBe("fx");
  });
});
