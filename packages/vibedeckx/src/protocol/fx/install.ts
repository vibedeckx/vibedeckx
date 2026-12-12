/** fx install (design: .dev/agent-install-design.md §4.1). Verified 2026-12-12 on Ubuntu 22.04: no TTY, no root. */
import { join } from "node:path";
import { parseVersionOutput, shellPipeMethod, type AgentInstallSpec } from "../agent-install.js";
import { FX_BINARY_NAME } from "./schema.js";

export const fxInstallSpec: AgentInstallSpec = {
  agentType: "fx",
  binaryName: FX_BINARY_NAME,
  binDirs: ({ home, env }) => [...(env.FX_INSTALL_DIR ? [env.FX_INSTALL_DIR] : []), join(home, ".local", "bin")],
  version: { argv: ["--version"], parse: parseVersionOutput },
  methods: [
    shellPipeMethod({ id: "fx.setup-sh", label: "Official installer", url: "https://fx.sh/setup.sh", shell: "bash" }),
  ],
  docsUrl: "https://fx.sh/docs/getting-started/installation",
  // Process-local permission mode override (`session/new` reports full-access).
  minVersion: "0.0.17",
};
