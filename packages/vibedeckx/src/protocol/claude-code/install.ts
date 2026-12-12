/** Claude Code install (design: .dev/agent-install-design.md §4.1). Verified 2026-12-12 on Ubuntu 22.04: no TTY, no root. */
import { join } from "node:path";
import { parseVersionOutput, shellPipeMethod, type AgentInstallSpec } from "../agent-install.js";
import { CLAUDE_BINARY_NAME, CLAUDE_NPM_PACKAGE } from "./schema.js";

export const claudeInstallSpec: AgentInstallSpec = {
  agentType: "claude-code",
  binaryName: CLAUDE_BINARY_NAME,
  binDirs: ({ home }) => [join(home, ".local", "bin")],
  version: { argv: ["--version"], parse: parseVersionOutput },
  methods: [
    shellPipeMethod({ id: "claude.native-sh", label: "Native installer", url: "https://claude.ai/install.sh", shell: "bash" }),
  ],
  npxPackage: CLAUDE_NPM_PACKAGE,
  docsUrl: "https://code.claude.com/docs/en/setup",
};
