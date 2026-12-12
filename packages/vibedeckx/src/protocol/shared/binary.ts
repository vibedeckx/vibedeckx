/**
 * Single implementation of CLI binary detection for all agent protocol
 * integrations. Replaces the three copies that previously lived in
 * claude-code-provider.ts, codex-provider.ts, and process-manager.ts.
 */
import { execFileSync } from "child_process";
import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";

const pathCache = new Map<string, string | null>();
const versionCache = new Map<string, string | null>();

/**
 * Locate a binary on PATH via which/where, then in `extraDirs` (in order).
 * Returns an absolute path or null. Cached unless a fresh spawn-time check is
 * requested.
 */
export function detectBinary(name: string, options?: { refresh?: boolean; extraDirs?: readonly string[] }): string | null {
  if (!options?.refresh && pathCache.has(name)) {
    return pathCache.get(name)!;
  }
  let found: string | null = null;
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const result = execFileSync(cmd, [name], {
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
    found = result || null;
  } catch {
    found = null;
  }
  const onPath = found !== null;
  if (!found && options?.extraDirs) found = findInDirs(name, options.extraDirs);
  pathCache.set(name, found);
  console.log(
    found
      ? `[protocol] Native ${name} binary found${onPath ? "" : " outside PATH"}: ${found}`
      : `[protocol] Native ${name} binary not found on PATH`,
  );
  return found;
}

/** The first executable file called `name` in `dirs` (Windows: with a PATHEXT extension). */
export function findInDirs(
  name: string,
  dirs: readonly string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const extensions = platform === "win32" ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of extensions) {
      const candidate = join(dir, name + ext);
      try {
        if (!statSync(candidate).isFile()) continue;
        if (platform !== "win32") accessSync(candidate, constants.X_OK);
        return candidate;
      } catch { /* not there, or not executable */ }
    }
  }
  return null;
}

/**
 * Run `<command> --version` once and cache the trimmed output. Returns null
 * when the probe fails. Used to attribute protocol failures to an agent
 * version in session logs — never gates behavior.
 */
export function getBinaryVersion(command: string, env?: NodeJS.ProcessEnv): string | null {
  if (versionCache.has(command)) {
    return versionCache.get(command)!;
  }
  let version: string | null = null;
  try {
    const result = execFileSync(command, ["--version"], {
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 5000,
      env: { ...process.env, ...env },
    }).trim();
    version = result || null;
  } catch {
    version = null;
  }
  versionCache.set(command, version);
  return version;
}

/** Test helper: reset module-level caches. */
export function clearBinaryCaches(): void {
  pathCache.clear();
  versionCache.clear();
}
