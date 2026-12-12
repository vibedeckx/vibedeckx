/** Codex install (design: .dev/agent-install-design.md §4.1). Verified 2026-12-12 on Ubuntu 22.04: no TTY, no root. */
import { join } from "node:path";
import { parseVersionOutput, shellPipeMethod, type AgentInstallSpec } from "../agent-install.js";
import { CODEX_BINARY_NAME, CODEX_NPM_PACKAGE } from "./schema.js";

export const codexInstallSpec: AgentInstallSpec = {
  agentType: "codex",
  binaryName: CODEX_BINARY_NAME,
  binDirs: ({ home }) => [join(home, ".local", "bin")],
  version: { argv: ["--version"], parse: parseVersionOutput },
  methods: [
    shellPipeMethod({ id: "codex.standalone-sh", label: "Standalone installer", url: "https://chatgpt.com/codex/install.sh", shell: "sh" }),
  ],
  npxPackage: CODEX_NPM_PACKAGE,
  docsUrl: "https://developers.openai.com/codex/cli",
};
