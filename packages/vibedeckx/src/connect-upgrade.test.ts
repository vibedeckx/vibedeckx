import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildTar,
  buildTgz,
  fakeRegistry,
  platformPackageEntries,
  sriSha512,
} from "./__fixtures__/npm-tarball.js";
import {
  installRuntime,
  readCurrentVersion,
  readStagedVersion,
  runtimeNodePath,
  runtimeRoot,
  validateRuntimeSource,
  verifyRuntimeVersion,
} from "./connect-runtime.js";
import {
  extractNpmTarball,
  installCommand,
  platformPackageName,
  resolveRelease,
  satisfiesRange,
  stageRelease,
  verifyIntegrity,
} from "./connect-upgrade.js";

let workDir: string;
let dataDir: string;

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vdx-upgrade-"));
  dataDir = path.join(workDir, "data");
  vi.stubEnv("VIBEDECKX_RUNTIME_DIR", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(workDir, { recursive: true, force: true });
});

/** Every path under dir, relative, sorted. */
function tree(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true }) as string[]).map((p) => p.split(path.sep).join("/")).sort();
}

describe("extractNpmTarball", () => {
  it("unpacks regular files and directories, keeping only the exec bit", () => {
    const dest = path.join(workDir, "out");
    const root = extractNpmTarball(
      buildTgz([
        { name: "package/", type: "5", mode: 0o755 },
        ...platformPackageEntries("1.2.3"),
      ]),
      dest,
    );
    expect(root).toBe(path.join(dest, "package"));
    expect(fs.readFileSync(path.join(root, "dist", "bin.js"), "utf8")).toBe("// bin 1.2.3\n");
    if (process.platform !== "win32") {
      const helper = path.join(root, "node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper");
      expect(fs.statSync(helper).mode & 0o777).toBe(0o755);
      expect(fs.statSync(path.join(root, "package.json")).mode & 0o777).toBe(0o644);
    }
  });

  it("reads long names from pax and GNU headers and the ustar prefix", () => {
    const long = `package/${"d".repeat(80)}/${"f".repeat(60)}.js`;
    const gnu = `package/${"g".repeat(120)}.js`;
    const tar = buildTar([
      { name: "package/package.json", data: "{}" },
      { name: long, data: "pax", pax: true },
      { name: gnu, data: "gnu", gnuLongName: true },
    ]);
    const root = extractNpmTarball(gzipSync(tar), path.join(workDir, "out"));
    expect(fs.readFileSync(path.join(root, "..", long), "utf8")).toBe("pax");
    expect(fs.readFileSync(path.join(root, "..", gnu), "utf8")).toBe("gnu");
  });

  it.each([
    ["a .. segment", "package/../../evil.js"],
    ["a nested .. segment", "package/dist/../../../evil.js"],
    ["an absolute path", "/tmp/evil.js"],
    ["a Windows drive path", "C:/evil.js"],
    ["a backslash path", "package\\..\\..\\evil.js"],
    ["an entry outside package/", "other/evil.js"],
  ])("rejects %s", (_label, name) => {
    const dest = path.join(workDir, "nested", "out");
    fs.mkdirSync(path.dirname(dest));
    expect(() =>
      extractNpmTarball(buildTgz([{ name: "package/package.json", data: "{}" }, { name, data: "x" }]), dest),
    ).toThrow(/tarball/);
    expect(tree(workDir).filter((p) => p.includes("evil"))).toEqual([]);
  });

  it("rejects a traversal hidden in a pax path", () => {
    expect(() =>
      extractNpmTarball(
        buildTgz([{ name: "package/../../evil.js", data: "x", pax: true }]),
        path.join(workDir, "out"),
      ),
    ).toThrow(/Path traversal/);
    expect(tree(workDir).filter((p) => p.includes("evil"))).toEqual([]);
  });

  it.each([
    ["symlinks", "2"],
    ["hard links", "1"],
    ["devices", "3"],
  ])("refuses %s instead of reproducing them", (_label, type) => {
    expect(() =>
      extractNpmTarball(
        buildTgz([{ name: "package/link", type, linkname: "/etc/passwd" }]),
        path.join(workDir, "out"),
      ),
    ).toThrow(/Unsupported entry type/);
  });

  it("rejects a truncated archive", () => {
    const tar = buildTar(platformPackageEntries("1.0.0"));
    expect(() => extractNpmTarball(gzipSync(tar.subarray(0, 512 * 3 + 100)), path.join(workDir, "a"))).toThrow(
      /truncated/,
    );
    const noEnd = buildTar(platformPackageEntries("1.0.0"), { end: false });
    expect(() => extractNpmTarball(gzipSync(noEnd), path.join(workDir, "b"))).toThrow(/truncated/);
    const tgz = buildTgz(platformPackageEntries("1.0.0"));
    expect(() => extractNpmTarball(tgz.subarray(0, tgz.length - 20), path.join(workDir, "c"))).toThrow(/gzip/);
  });

  it("rejects a corrupt header", () => {
    const tar = buildTar(platformPackageEntries("1.0.0"));
    tar[10] = tar[10]! ^ 0xff;
    expect(() => extractNpmTarball(gzipSync(tar), path.join(workDir, "out"))).toThrow(/corrupt header/);
  });
});

describe("satisfiesRange", () => {
  it.each([
    ["v22.12.0", ">=22", true],
    ["v20.18.0", ">=22", false],
    ["v24.1.0", "^20.0.0 || >=22", true],
    ["v21.5.0", "^20.0.0 || >=22", false],
    ["v20.19.0", ">=20.19.0 <21", true],
    ["v21.0.0", ">=20.19.0 <21", false],
    ["v22.3.0", "~22.3", true],
    ["v22.4.0", "~22.3", false],
    ["v18.0.0", "18.x", true],
    ["v18.0.0", "*", true],
    ["v20.5.0", "18 - 20", true],
    ["v21.0.0", "18 - 20", false],
    ["v22.0.0", ">= 22.0.0", true],
  ])("%s in %s → %s", (version, range, expected) => {
    expect(satisfiesRange(version, range)).toBe(expected);
  });

  it("does not guess at ranges it cannot parse", () => {
    expect(satisfiesRange("v22.0.0", "latest")).toBeUndefined();
  });
});

describe("resolveRelease", () => {
  const tgz = buildTgz(platformPackageEntries("1.1.0"));

  it("picks the latest dist-tag by default and an exact version on request", async () => {
    const { fetchImpl } = fakeRegistry("@vibedeckx/linux-x64", { "1.0.0": tgz, "1.1.0": tgz }, { latest: "1.1.0" });
    expect((await resolveRelease("@vibedeckx/linux-x64", undefined, { fetchImpl })).version).toBe("1.1.0");
    const exact = await resolveRelease("@vibedeckx/linux-x64", "1.0.0", { fetchImpl });
    expect(exact).toMatchObject({ version: "1.0.0", integrity: sriSha512(tgz) });
    await expect(resolveRelease("@vibedeckx/linux-x64", "9.9.9", { fetchImpl })).rejects.toThrow(/not published/);
  });

  it("refuses a release without sha512 integrity", async () => {
    const { fetchImpl } = fakeRegistry("@vibedeckx/linux-x64", { "1.1.0": tgz }, { integrity: () => "sha1-abc" });
    await expect(resolveRelease("@vibedeckx/linux-x64", undefined, { fetchImpl })).rejects.toThrow(/sha512/);
  });

  it("knows the published platform packages", () => {
    expect(platformPackageName("linux", "x64")).toBe("@vibedeckx/linux-x64");
    expect(() => platformPackageName("linux", "arm64")).toThrow(/linux-arm64/);
  });
});

describe("installCommand", () => {
  it("always names the data dir, quoted, so recovery never targets another worker", () => {
    // Even the default dir: VIBEDECKX_DATA_DIR would otherwise redirect the command.
    vi.stubEnv("VIBEDECKX_DATA_DIR", "/srv/staging");
    const home = path.join(os.homedir(), ".vibedeckx");
    expect(installCommand("1.0.0", home, "linux")).toBe(`npx vibedeckx@1.0.0 connect install --data-dir ${home}`);
    expect(installCommand("1.0.0", "/tmp/vdx data/it's", "linux")).toBe(
      "npx vibedeckx@1.0.0 connect install --data-dir '/tmp/vdx data/it'\\''s'",
    );
    expect(installCommand("1.0.0", "C:\\Users\\me\\vdx", "win32")).toBe(
      'npx vibedeckx@1.0.0 connect install --data-dir "C:\\Users\\me\\vdx"',
    );
  });
});

describe("verifyIntegrity", () => {
  it("accepts a matching sha512 and rejects anything else", () => {
    const data = Buffer.from("tarball");
    expect(() => verifyIntegrity(data, `sha1-x ${sriSha512(data)}`)).not.toThrow();
    expect(() => verifyIntegrity(Buffer.from("tampered"), sriSha512(data))).toThrow(/integrity/);
  });
});

describe("stageRelease", () => {
  const pkgName = "@vibedeckx/linux-x64";

  /** An installed 1.0.0 runtime whose node the new build must reuse. */
  function installCurrent(): string {
    const root = path.join(workDir, "pkg-1.0.0");
    fs.mkdirSync(path.join(root, "dist"), { recursive: true });
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "1.0.0" }));
    fs.writeFileSync(path.join(root, "dist", "bin.js"), "");
    for (const nativeModule of ["better-sqlite3", "node-pty"]) {
      fs.mkdirSync(path.join(root, "node_modules", nativeModule), { recursive: true });
      fs.writeFileSync(path.join(root, "node_modules", nativeModule, "index.js"), "");
    }
    const node = path.join(workDir, "node");
    fs.writeFileSync(node, "#!/bin/sh\necho v22.12.0\n");
    fs.chmodSync(node, 0o755);
    return installRuntime(dataDir, validateRuntimeSource(root, node)).buildId;
  }

  const runtimeEntries = () => fs.readdirSync(runtimeRoot(dataDir)).sort();

  async function stage(
    releases: Record<string, Buffer>,
    registryOptions: Parameters<typeof fakeRegistry>[2] = {},
    overrides: Partial<Parameters<typeof stageRelease>[0]> = {},
  ) {
    const { fetchImpl } = fakeRegistry(pkgName, releases, registryOptions);
    const release = await resolveRelease(pkgName, undefined, { fetchImpl });
    return stageRelease({ dataDir, release, fetchImpl, nodeVersion: "v22.12.0", ...overrides });
  }

  it("stages the release beside the current build without switching current", async () => {
    const current = installCurrent();
    const previousFile = path.join(runtimeRoot(dataDir), "previous");
    const before = fs.existsSync(previousFile) ? fs.readFileSync(previousFile, "utf8") : undefined;

    const staged = await stage({ "1.1.0": buildTgz(platformPackageEntries("1.1.0")) });

    expect(staged.buildId).toMatch(/^1\.1\.0\+[0-9a-f]{12}$/);
    expect(readCurrentVersion(dataDir)).toBe(current);
    expect(fs.existsSync(previousFile) ? fs.readFileSync(previousFile, "utf8") : undefined).toBe(before);
    expect(readStagedVersion(dataDir)).toBe(staged.buildId);
    expect(verifyRuntimeVersion(staged.versionDir)).toBe(true);
    // The new build runs on the current build's node.
    expect(fs.readFileSync(runtimeNodePath(staged.versionDir), "utf8")).toBe(
      fs.readFileSync(runtimeNodePath(path.join(runtimeRoot(dataDir), current)), "utf8"),
    );
    expect(runtimeEntries().filter((name) => name.startsWith(".staging"))).toEqual([]);
  });

  it.each([
    [
      "the integrity does not match",
      () => ({ registry: { integrity: () => sriSha512(Buffer.from("something else")) } }),
      /integrity/,
    ],
    [
      "the download is cut short",
      () => {
        const tgz = buildTgz(platformPackageEntries("1.1.0"));
        const cut = tgz.subarray(0, tgz.length - 30);
        // A registry that vouches for the cut bytes, so only extraction can catch it.
        return { registry: { tarballOverride: cut, integrity: () => sriSha512(cut) } };
      },
      /gzip|truncated/,
    ],
    [
      "the tarball carries a path traversal",
      () => ({ tgz: buildTgz([...platformPackageEntries("1.1.0"), { name: "package/../../../evil", data: "x" }]) }),
      /Path traversal/,
    ],
    [
      "the package needs a newer Node",
      () => ({ tgz: buildTgz(platformPackageEntries("1.1.0", { engines: { node: ">=24" } })) }),
      /needs Node >=24.*connect install/,
    ],
    [
      "the vibedeckx release needs a newer Node (declared on the wrapper, as release.yml does)",
      () => ({ registry: { mainEngines: ">=24" } }),
      /needs Node >=24.*connect install/,
    ],
    [
      "the tarball holds a different package",
      () => ({ tgz: buildTgz(platformPackageEntries("1.1.0", { name: "@evil/pkg" })) }),
      /contains @evil\/pkg/,
    ],
    ["the disk is too full", () => ({ overrides: { freeBytes: () => 1024 } }), /Not enough disk space/],
  ] as Array<
    [
      string,
      () => {
        tgz?: Buffer;
        registry?: Parameters<typeof fakeRegistry>[2];
        overrides?: Partial<Parameters<typeof stageRelease>[0]>;
      },
      RegExp,
    ]
  >)("leaves the current build untouched when %s", async (_label, setup, error) => {
    const current = installCurrent();
    const before = runtimeEntries();
    const { tgz, registry, overrides } = setup();
    await expect(
      stage({ "1.1.0": tgz ?? buildTgz(platformPackageEntries("1.1.0")) }, registry, overrides),
    ).rejects.toThrow(error);
    expect(readCurrentVersion(dataDir)).toBe(current);
    expect(readStagedVersion(dataDir)).toBeUndefined();
    expect(runtimeEntries()).toEqual(before);
    expect(tree(workDir).filter((p) => p.includes("evil"))).toEqual([]);
  });

  it("asks for a manual install when there is no runtime to take Node from", async () => {
    await expect(stage({ "1.1.0": buildTgz(platformPackageEntries("1.1.0")) })).rejects.toThrow(
      `npx vibedeckx@latest connect install --data-dir ${dataDir}`,
    );
  });
});
