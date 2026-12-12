/**
 * Agent CLI install — the agent-agnostic contract (design: .dev/agent-install-design.md §3).
 *
 * Each agent declares an AgentInstallSpec in `protocol/<agent>/install.ts`:
 * where its installer puts the binary, how to read its version, and which
 * install commands exist. Nothing here is agent-specific: a new agent is a new
 * spec. What crosses the tunnel (`AgentInstallStatus`, `AgentInstallHint`) is
 * append-only once shipped.
 */
import type { AgentType } from "../agent-types.js";
import type { AuthStatus, CliOutput } from "./agent-auth.js";
import { compareVersionStrings } from "../update-check.js";

export interface InstallContext {
  platform: NodeJS.Platform;
  /** The worker user's home directory. */
  home: string;
  env: NodeJS.ProcessEnv;
}

export interface InstallMethod {
  /** Globally stable, e.g. "claude.native-sh". */
  id: string;
  /** Shown in the UI; English. */
  label: string;
  platforms: NodeJS.Platform[];
  /** Commands the machine must already have; one missing makes the method unavailable there. */
  requires: string[];
  /** What runs. Fixed in the spec — never built from a request. */
  run: { file: string; args: string[]; env?: Record<string, string> };
  /** The same command as shell text: shown to the user and offered for copying. */
  display: string;
}

export interface AgentInstallSpec {
  agentType: AgentType;
  /** The CLI's command name. */
  binaryName: string;
  /**
   * Directories the agent's own installer uses, searched after PATH. A worker
   * service's PATH is a snapshot taken at `connect install` and the installers
   * only edit shell startup files, so a CLI installed later is not on it.
   */
  binDirs(ctx: InstallContext): string[];
  /** Proof of an install: the CLI runs and names its version. */
  version: { argv: string[]; parse(out: CliOutput): string | null };
  /** In order of preference; the first one available on the machine is the default. */
  methods: InstallMethod[];
  /** The agent's official install page. */
  docsUrl: string;
  /**
   * Oldest version vibedeckx works with. Below it the CLI counts as installed
   * but out of date, and the card offers to re-run the installer (all three
   * official installers upgrade in place). Not a pin: nothing is ever
   * installed or kept at this version.
   */
  minVersion?: string;
  /**
   * npm package that runs the agent through `npx -y <package>` when there is
   * no native binary. Native is preferred: where the spec has an install
   * method for the platform, npx is used only after the user chose it on the
   * install card (stored per machine and agent, on the worker). Where it has
   * none (Windows today), npx is the only way and is used without asking.
   */
  npxPackage?: string;
}

/** Rides on a session's error entry when the agent CLI is not installed on the machine. */
export interface AgentInstallHint {
  agentType: AgentType;
}

/** A method as the UI sees it, for one machine. */
export interface PublicInstallMethod {
  id: string;
  label: string;
  display: string;
  available: boolean;
  /** The `requires` entries this machine lacks. */
  missing: string[];
}

/** `GET /api/agent-install/:agentType` — one machine's answer. */
export interface AgentInstallStatus {
  /** The CLI was found and reported its version. */
  installed: boolean;
  /** What was found. `version: null` with `installed: false`: the file is there but did not run. */
  binary?: { path: string; version: string | null };
  /** Only the methods for this machine's platform. */
  methods: PublicInstallMethod[];
  docsUrl: string;
  /** Since P2, only when installed: the agent's login status on the machine. */
  auth?: AuthStatus;
  /** Since P3, only when installed: the version found is below the agent's minimum. */
  outdated?: { minVersion: string };
  /**
   * Only for agents with an npm fallback (`npxPackage`). `available`: npx is
   * on this machine. `chosen`: the user picked npx over installing, so
   * sessions run through npx while there is no native binary.
   */
  npx?: { available: boolean; chosen: boolean };
}

export type InstallFlowResult = "succeeded" | "failed" | "cancelled" | "timeout";

/**
 * Worker → browser frames on an install flow's channel. `succeeded` means the
 * CLI was found afterwards AND reported a version — never the installer's
 * exit code (`curl … | bash` exits 0 when curl fails).
 */
export type InstallFlowEvent =
  | { type: "output"; data: string }
  | {
      type: "done";
      result: InstallFlowResult;
      /** What was found after the installer exited. */
      binary?: { path: string; version: string | null };
      /** Read once the CLI is installed, so the UI knows whether a sign-in comes next. */
      auth?: AuthStatus;
      /** The installer's own exit code; null when it was killed or never reported. */
      exitCode?: number | null;
      message?: string;
    };

/**
 * True only when both versions parse and `version` is below `minVersion`: a
 * version the check can't read is never reported as out of date.
 */
export function isBelowMinVersion(version: string | null, minVersion: string | undefined): boolean {
  if (!version || !minVersion) return false;
  return (compareVersionStrings(version, minVersion) ?? 0) < 0;
}

/**
 * Whether an agent with no native binary on the machine may run through npx.
 * Native first: npx needs the user's choice wherever the card can offer an
 * install instead; with no install method for the platform it is the only
 * way, so it stays automatic there.
 */
export function npxFallbackAllowed(
  spec: Pick<AgentInstallSpec, "methods" | "npxPackage">,
  platform: NodeJS.Platform,
  chosen: boolean,
): boolean {
  if (!spec.npxPackage) return false;
  return chosen || !spec.methods.some((m) => m.platforms.includes(platform));
}

/** The methods a platform has, with what the machine lacks for each. */
export function describeInstallMethods(
  spec: Pick<AgentInstallSpec, "methods">,
  platform: NodeJS.Platform,
  hasCommand: (name: string) => boolean,
): PublicInstallMethod[] {
  return spec.methods
    .filter((m) => m.platforms.includes(platform))
    .map((m) => {
      const missing = m.requires.filter((name) => !hasCommand(name));
      return { id: m.id, label: m.label, display: m.display, available: missing.length === 0, missing };
    });
}

/** First version-looking token of `--version` output ("2.1.346 (Claude Code)", "codex-cli 0.177.3"). */
export function parseVersionOutput(out: CliOutput): string | null {
  if (out.exitCode !== 0) return null;
  return /\d+\.\d+\.\d+[0-9A-Za-z.+-]*/.exec(out.stdout)?.[0] ?? null;
}

/**
 * The one not-installed text every agent shows. Written for the UI that shows
 * the install card below it, and still actionable on an old UI that shows only
 * this text.
 */
export function installErrorMessage(
  displayName: string,
  spec: Pick<AgentInstallSpec, "methods" | "docsUrl">,
  platform: NodeJS.Platform,
): string {
  const method = spec.methods.find((m) => m.platforms.includes(platform));
  const how = method
    ? `Run \`${method.display}\` in a terminal on that machine as the user running the worker (${spec.docsUrl}).`
    : `See ${spec.docsUrl} to install it on that machine, as the user running the worker.`;
  return `${displayName} isn't installed on this machine. ${how} Then resend your message.`;
}

/** POSIX-shell methods (`curl … | sh`) share this shape. */
export function shellPipeMethod(opts: { id: string; label: string; url: string; shell: "bash" | "sh" }): InstallMethod {
  const display = `curl -fsSL ${opts.url} | ${opts.shell}`;
  return {
    id: opts.id,
    label: opts.label,
    platforms: ["linux", "darwin"],
    requires: [opts.shell, "curl"],
    run: { file: opts.shell, args: ["-c", display] },
    display,
  };
}
