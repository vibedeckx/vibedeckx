import { describe, expect, it } from "vitest";
import { buildStartupFailure } from "./agent-session-manager.js";

describe("buildStartupFailure", () => {
  const CLAUDE_MODEL_ERROR =
    "There's an issue with the selected model (bogus). It may not exist or you may not have access to it.";

  it("includes an unparseable stdout tail in the details", () => {
    const failure = buildStartupFailure("claude-code", "", CLAUDE_MODEL_ERROR, false);
    expect(failure.message).toContain("Couldn't start Claude Code.");
    expect(failure.message).toContain(CLAUDE_MODEL_ERROR);
    expect(failure.install).toBeUndefined();
  });

  it("offers no install when the CLI explained itself", () => {
    // A CLI ran (through the npx fallback) and printed a diagnosis. Telling
    // the user it is not installed is actively misleading.
    const failure = buildStartupFailure("claude-code", "", CLAUDE_MODEL_ERROR, true);
    expect(failure.install).toBeUndefined();
    expect(failure.message).not.toContain("isn't installed");
  });

  it("offers no install when the CLI is on the machine and said nothing", () => {
    const failure = buildStartupFailure("claude-code", "", "", false);
    expect(failure).toEqual({ message: "Couldn't start Claude Code." });
  });

  it("marks the entry not-installed when the CLI is missing and nothing was said", () => {
    const failure = buildStartupFailure("fx", "", "", true, "linux");
    expect(failure.install).toEqual({ agentType: "fx" });
    expect(failure.detail).toBeUndefined();
    // Actionable on a UI that shows only the text.
    expect(failure.message).toBe(
      "fx isn't installed on this machine. Run `curl -fsSL https://fx.sh/setup.sh | bash` in a terminal on that machine as the user running the worker (https://fx.sh/docs/getting-started/installation). Then resend your message.",
    );
  });

  it("stays not-installed when only stderr spoke — npx failed to fetch the CLI", () => {
    // With no native binary the spawn falls back to npx; with no network npm
    // writes `npm ERR! …` to STDERR and exits non-zero, the primary
    // not-installed path after ENOENT. The npm noise moves to the detail.
    const failure = buildStartupFailure("codex", "npm ERR! network", "", true, "darwin");
    expect(failure.install).toEqual({ agentType: "codex" });
    expect(failure.detail).toBe("npm ERR! network");
    expect(failure.message).toContain("curl -fsSL https://chatgpt.com/codex/install.sh | sh");
  });

  it("points at the docs on a platform without an install command", () => {
    const failure = buildStartupFailure("claude-code", "", "", true, "win32");
    expect(failure.install).toEqual({ agentType: "claude-code" });
    expect(failure.message).toBe(
      "Claude Code isn't installed on this machine. See https://code.claude.com/docs/en/setup to install it on that machine, as the user running the worker. Then resend your message.",
    );
  });

  it("includes both streams when both produced output", () => {
    const failure = buildStartupFailure("claude-code", "stderr line", "stdout line", false);
    expect(failure.message).toContain("stderr line");
    expect(failure.message).toContain("stdout line");
  });
});
