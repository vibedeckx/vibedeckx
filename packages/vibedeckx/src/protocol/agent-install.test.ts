import { describe, expect, it } from "vitest";
import { AGENT_CLI_COMMANDS, AGENT_TYPES } from "../agent-types.js";
import { describeInstallMethods, parseVersionOutput, npxFallbackAllowed } from "./agent-install.js";
import { getInstallSpec } from "./install-specs.js";

describe("agent install specs", () => {
  it.each(AGENT_TYPES)("%s: a well-formed spec", (agentType) => {
    const spec = getInstallSpec(agentType);
    expect(spec.agentType).toBe(agentType);
    expect(AGENT_CLI_COMMANDS).toContain(spec.binaryName);
    expect(spec.docsUrl).toMatch(/^https:\/\//);
    expect(spec.binDirs({ platform: "linux", home: "/home/u", env: {} })).toContain("/home/u/.local/bin");
    const ids = spec.methods.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const method of spec.methods) {
      expect(method.platforms.length).toBeGreaterThan(0);
      // The command that runs is the command that is shown.
      expect(method.run.args.join(" ")).toContain(method.display);
      // Installers are fetched over HTTPS only.
      expect(method.display).not.toMatch(/http:\/\//);
      expect(method.requires).toContain(method.run.file);
    }
  });

  it("method ids are unique across agents", () => {
    const ids = AGENT_TYPES.flatMap((t) => getInstallSpec(t).methods.map((m) => m.id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("fx honours FX_INSTALL_DIR ahead of the default directory", () => {
    expect(getInstallSpec("fx").binDirs({ platform: "linux", home: "/home/u", env: { FX_INSTALL_DIR: "/opt/fx" } }))
      .toEqual(["/opt/fx", "/home/u/.local/bin"]);
  });

  it("lists only the platform's methods, with what the machine lacks", () => {
    const spec = getInstallSpec("codex");
    expect(describeInstallMethods(spec, "linux", () => true)).toEqual([
      { id: "codex.standalone-sh", label: "Standalone installer", display: "curl -fsSL https://chatgpt.com/codex/install.sh | sh", available: true, missing: [] },
    ]);
    expect(describeInstallMethods(spec, "linux", (name) => name !== "curl")[0]).toMatchObject({ available: false, missing: ["curl"] });
    expect(describeInstallMethods(spec, "win32", () => true)).toEqual([]);
  });

  it("reads the version each CLI prints (recorded 2026-12-12)", () => {
    const out = (stdout: string, exitCode = 0) => ({ stdout, stderr: "", exitCode });
    expect(parseVersionOutput(out("2.1.346 (Claude Code)\n"))).toBe("2.1.346");
    expect(parseVersionOutput(out("codex-cli 0.177.3\n"))).toBe("0.177.3");
    expect(parseVersionOutput(out("0.0.20\n"))).toBe("0.0.20");
    expect(parseVersionOutput(out("1.2.3-beta.1+build5\n"))).toBe("1.2.3-beta.1+build5");
    expect(parseVersionOutput(out("no version here"))).toBeNull();
    expect(parseVersionOutput(out("9.9.9", 1))).toBeNull();
  });
});

describe("npxFallbackAllowed", () => {
  const unix = { platforms: ["linux", "darwin"] as NodeJS.Platform[] };
  const spec = (over: object = {}) => ({ methods: [unix as never], npxPackage: "@x/y", ...over });
  it("native first: only when chosen where an installer exists", () => {
    expect(npxFallbackAllowed(spec(), "linux", false)).toBe(false);
    expect(npxFallbackAllowed(spec(), "linux", true)).toBe(true);
  });
  it("automatic where the platform has no install method", () => {
    expect(npxFallbackAllowed(spec(), "win32", false)).toBe(true);
  });
  it("never without an npm package", () => {
    expect(npxFallbackAllowed(spec({ npxPackage: undefined }), "win32", true)).toBe(false);
  });
});
