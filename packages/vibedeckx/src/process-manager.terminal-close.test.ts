import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ProcessManager } from "./process-manager.js";

async function waitFor(probe: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// Interactive bash is the shell that ignores SIGTERM — the case this pins.
describe.skipIf(process.platform === "win32" || !fs.existsSync("/bin/bash"))("closing an interactive terminal", () => {
  it("ends the shell (which ignores SIGTERM) and tells finish listeners", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "vdx-term-close-"));
    vi.stubEnv("SHELL", "/bin/bash");
    const pm = new ProcessManager(null as never);
    const finished: string[] = [];
    pm.onProcessFinished((id) => finished.push(id));
    try {
      const { id } = pm.startTerminal("p1", cwd);
      // Let the interactive shell come up (it installs its SIGTERM ignore at start).
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(pm.getRunningProcessIds()).toContain(id);
      expect(pm.isPtyProcess(id)).toBe(true);

      expect(await pm.stop(id)).toBe(true);
      await waitFor(() => finished.includes(id));
      expect(pm.getRunningProcessIds()).not.toContain(id);
    } finally {
      pm.shutdown();
      vi.unstubAllEnvs();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
