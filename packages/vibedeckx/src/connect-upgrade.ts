import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import {
  readCurrentVersion,
  runtimeNodePath,
  runtimeRoot,
  stageRuntime,
  validateRuntimeSource,
  type StageRuntimeResult,
} from "./connect-runtime.js";
import { compareVersionStrings } from "./update-check.js";

/**
 * Stage a published release from npm without npx (worker-auto-upgrade-design
 * §4): read the platform package's packument, download its tarball, check the
 * registry's sha512 integrity, unpack it with a small ustar reader (no tar
 * dependency, path traversal rejected), and stage it as a runtime build that
 * reuses the current build's Node. Never touches `current`.
 */

export const NPM_REGISTRY = "https://registry.npmjs.org";

const PLATFORM_PACKAGES: Record<string, string> = {
  "linux-x64": "@vibedeckx/linux-x64",
  "darwin-arm64": "@vibedeckx/darwin-arm64",
  "win32-x64": "@vibedeckx/win32-x64",
};

export function platformPackageName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  const name = PLATFORM_PACKAGES[`${platform}-${arch}`];
  if (!name) throw new Error(`No vibedeckx release is published for ${platform}-${arch}`);
  return name;
}

function quoteArg(value: string, platform: NodeJS.Platform): string {
  if (/^[A-Za-z0-9_@+=:,./-]+$/.test(value)) return value;
  return platform === "win32" ? `"${value}"` : `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The `npx … connect install` recovery command for this data dir. It always
 * names the data dir: left out, `VIBEDECKX_DATA_DIR` or the default would
 * pick the target, which may be a different worker.
 */
export function installCommand(
  version: string,
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return `npx vibedeckx@${version} connect install --data-dir ${quoteArg(dataDir, platform)}`;
}

/**
 * The Node range a release needs. Releases declare it on the `vibedeckx`
 * wrapper package (release.yml), not on the platform package, so the platform
 * package's own field wins only when present.
 */
export async function resolveNodeRange(
  version: string,
  platformEngines: unknown,
  options: { fetchImpl?: typeof fetch; registry?: string } = {},
): Promise<string | undefined> {
  if (typeof platformEngines === "string" && platformEngines.trim()) return platformEngines;
  const fetchImpl = options.fetchImpl ?? fetch;
  const registry = (options.registry ?? NPM_REGISTRY).replace(/\/+$/, "");
  let packument: { versions?: Record<string, { engines?: { node?: unknown } }> };
  try {
    const response = await fetchImpl(`${registry}/vibedeckx`, {
      headers: { accept: "application/vnd.npm.install-v1+json" },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    packument = (await response.json()) as typeof packument;
  } catch (error) {
    throw new Error(
      `Could not read the Node requirement of vibedeckx@${version} from npm: ${error instanceof Error ? error.message : error}`,
    );
  }
  const entry = packument.versions?.[version];
  if (!entry) throw new Error(`vibedeckx@${version} is not published on npm`);
  const range = entry.engines?.node;
  return typeof range === "string" && range.trim() ? range : undefined;
}

export interface ReleaseInfo {
  packageName: string;
  version: string;
  tarball: string;
  integrity: string;
  unpackedSize?: number;
}

/** `requested` is an exact version; without it, the `latest` dist-tag. */
export async function resolveRelease(
  packageName: string,
  requested: string | undefined,
  options: { fetchImpl?: typeof fetch; registry?: string } = {},
): Promise<ReleaseInfo> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const registry = (options.registry ?? NPM_REGISTRY).replace(/\/+$/, "");
  const url = `${registry}/${packageName.replace("/", "%2f")}`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      // The abbreviated packument: ~80 KB instead of every version's readme.
      headers: { accept: "application/vnd.npm.install-v1+json" },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new Error(`Could not reach the npm registry (${url}): ${error instanceof Error ? error.message : error}`);
  }
  if (!response.ok) throw new Error(`The npm registry answered ${response.status} for ${packageName}`);
  const packument = (await response.json()) as {
    "dist-tags"?: Record<string, unknown>;
    versions?: Record<string, { dist?: { tarball?: unknown; integrity?: unknown; unpackedSize?: unknown } }>;
  };
  const version = requested ?? packument["dist-tags"]?.latest;
  if (typeof version !== "string") throw new Error(`${packageName} has no \`latest\` version on npm`);
  const dist = packument.versions?.[version]?.dist;
  if (!dist) throw new Error(`${packageName}@${version} is not published on npm`);
  if (typeof dist.tarball !== "string" || !dist.tarball.startsWith("https://")) {
    throw new Error(`${packageName}@${version} has no https tarball URL`);
  }
  if (typeof dist.integrity !== "string" || !sha512Digests(dist.integrity).length) {
    throw new Error(`${packageName}@${version} has no sha512 integrity`);
  }
  return {
    packageName,
    version,
    tarball: dist.tarball,
    integrity: dist.integrity,
    unpackedSize: typeof dist.unpackedSize === "number" ? dist.unpackedSize : undefined,
  };
}

/** The sha512 digests (base64) of an SRI string; other algorithms are ignored. */
function sha512Digests(integrity: string): string[] {
  return integrity
    .split(/\s+/)
    .filter((entry) => entry.startsWith("sha512-"))
    .map((entry) => entry.slice("sha512-".length).split("?")[0]!);
}

export function verifyIntegrity(data: Buffer, integrity: string): void {
  const expected = sha512Digests(integrity);
  if (!expected.length) throw new Error("No sha512 integrity to verify against");
  const actual = createHash("sha512").update(data).digest("base64");
  if (!expected.includes(actual)) {
    throw new Error("The downloaded tarball does not match its published sha512 integrity");
  }
}

const MAX_TARBALL_BYTES = 512 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 2 * 1024 * 1024 * 1024;

export async function downloadTarball(
  release: ReleaseInfo,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<Buffer> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(release.tarball, { signal: AbortSignal.timeout(10 * 60_000) });
  } catch (error) {
    throw new Error(`Downloading ${release.tarball} failed: ${error instanceof Error ? error.message : error}`);
  }
  if (!response.ok) throw new Error(`Downloading ${release.tarball} failed: HTTP ${response.status}`);
  let data: Buffer;
  try {
    data = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    throw new Error(`Downloading ${release.tarball} was interrupted: ${error instanceof Error ? error.message : error}`);
  }
  if (data.length > MAX_TARBALL_BYTES) throw new Error("The downloaded tarball is unexpectedly large");
  verifyIntegrity(data, release.integrity);
  return data;
}

// ---------------------------------------------------------------------------
// ustar reader
// ---------------------------------------------------------------------------

const BLOCK = 512;

function readString(block: Buffer, offset: number, length: number): string {
  const field = block.subarray(offset, offset + length);
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end).toString("utf8");
}

function readOctal(block: Buffer, offset: number, length: number): number {
  // GNU base-256 for sizes ≥ 8 GiB: far beyond anything we accept.
  if (block[offset]! & 0x80) throw new Error("Unsupported tar size encoding");
  const text = readString(block, offset, length).trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error(`Invalid tar number: ${JSON.stringify(text)}`);
  return parseInt(text, 8);
}

function checksumOk(block: Buffer): boolean {
  const recorded = readOctal(block, 148, 8);
  let sum = 0;
  for (let i = 0; i < BLOCK; i += 1) sum += i >= 148 && i < 156 ? 0x20 : block[i]!;
  return sum === recorded;
}

function parsePax(data: Buffer): Record<string, string> {
  const result: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const length = parseInt(data.subarray(offset, space).toString("ascii"), 10);
    if (!Number.isFinite(length) || length <= 0 || offset + length > data.length) {
      throw new Error("Invalid pax header");
    }
    const record = data.subarray(space + 1, offset + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals > 0) result[record.slice(0, equals)] = record.slice(equals + 1);
    offset += length;
  }
  return result;
}

/**
 * Path segments under `package/` for a tar entry name, or an error for
 * anything that could land outside the destination.
 */
function safeSegments(name: string): string[] {
  if (name.includes("\0") || name.includes("\\")) throw new Error(`Unsafe path in tarball: ${JSON.stringify(name)}`);
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) {
    throw new Error(`Absolute path in tarball: ${JSON.stringify(name)}`);
  }
  const segments = name.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.some((segment) => segment === ".." || /^[A-Za-z]:$/.test(segment))) {
    throw new Error(`Path traversal in tarball: ${JSON.stringify(name)}`);
  }
  if (segments[0] !== "package") throw new Error(`Entry outside package/ in tarball: ${JSON.stringify(name)}`);
  return segments;
}

/**
 * Unpack an npm tarball (gzip + ustar/pax) into `destDir`, which must not
 * exist yet. Only regular files and directories are accepted: npm tarballs
 * never carry links or devices, so any other entry is refused rather than
 * reproduced. Returns the extracted `package/` directory.
 */
export function extractNpmTarball(tgz: Buffer, destDir: string): string {
  let tar: Buffer;
  try {
    tar = gunzipSync(tgz, { maxOutputLength: MAX_UNPACKED_BYTES });
  } catch (error) {
    throw new Error(`The tarball is not valid gzip: ${error instanceof Error ? error.message : error}`);
  }
  fs.mkdirSync(destDir, { recursive: false, mode: 0o755 });
  const root = path.resolve(destDir);

  let offset = 0;
  let pax: Record<string, string> = {};
  let longName: string | undefined;
  let ended = false;
  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    offset += BLOCK;
    if (header.every((byte) => byte === 0)) {
      ended = true;
      break;
    }
    if (!checksumOk(header)) throw new Error("The tarball has a corrupt header");
    const type = String.fromCharCode(header[156]!);
    let size = readOctal(header, 124, 12);
    if (pax.size !== undefined) size = Number(pax.size);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("Invalid tar entry size");
    if (offset + size > tar.length) throw new Error("The tarball is truncated");
    const data = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / BLOCK) * BLOCK;

    if (type === "x") {
      pax = parsePax(data);
      continue;
    }
    if (type === "g") continue; // global pax header: nothing we use
    if (type === "L") {
      longName = readString(data, 0, data.length);
      continue;
    }

    const prefix = readString(header, 345, 155);
    const shortName = readString(header, 0, 100);
    const name = pax.path ?? longName ?? (prefix ? `${prefix}/${shortName}` : shortName);
    pax = {};
    longName = undefined;

    const segments = safeSegments(name);
    const target = path.resolve(root, ...segments);
    if (!target.startsWith(root + path.sep)) throw new Error(`Path traversal in tarball: ${JSON.stringify(name)}`);

    if (type === "5") {
      fs.mkdirSync(target, { recursive: true, mode: 0o755 });
    } else if (type === "0" || type === "\0" || type === "7") {
      const mode = readOctal(header, 100, 8) & 0o111 ? 0o755 : 0o644;
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
      fs.writeFileSync(target, data, { mode });
      fs.chmodSync(target, mode);
    } else {
      throw new Error(`Unsupported entry type ${JSON.stringify(type)} in tarball: ${JSON.stringify(name)}`);
    }
  }
  if (!ended) throw new Error("The tarball is truncated (no end-of-archive marker)");
  const packageRoot = path.join(root, "package");
  if (!fs.existsSync(path.join(packageRoot, "package.json"))) throw new Error("The tarball has no package/package.json");
  return packageRoot;
}

// ---------------------------------------------------------------------------
// engines.node
// ---------------------------------------------------------------------------

type Comparator = { op: ">=" | ">" | "<=" | "<" | "="; version: string };

function parsePartial(text: string): { parts: number[]; pre: string } | undefined {
  const match = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(-[0-9A-Za-z.-]+)?$/.exec(text);
  if (!match) return undefined;
  const parts: number[] = [];
  for (const raw of [match[1], match[2], match[3]]) {
    if (raw === undefined || /^[xX*]$/.test(raw)) break;
    parts.push(Number(raw));
  }
  return { parts, pre: match[4] ?? "" };
}

const v = (major: number, minor = 0, patch = 0, pre = ""): string => `${major}.${minor}.${patch}${pre}`;

function comparatorsFor(token: string): Comparator[] | undefined {
  const match = /^(>=|<=|>|<|=|\^|~)?(.*)$/.exec(token)!;
  const op = match[1] ?? "";
  const parsed = parsePartial(match[2]!);
  if (!parsed) return undefined;
  const [major, minor, patch] = parsed.parts;
  if (major === undefined) return []; // "*", "x"
  const full = v(major, minor ?? 0, patch ?? 0, parsed.pre);
  switch (op) {
    case ">=":
    case ">":
    case "<=":
    case "<":
      return [{ op, version: full }];
    case "^": {
      const upper =
        major > 0 || minor === undefined
          ? v(major + 1)
          : minor > 0 || patch === undefined
            ? v(0, minor + 1)
            : v(0, 0, patch + 1);
      return [{ op: ">=", version: full }, { op: "<", version: `${upper}-0` }];
    }
    case "~": {
      const upper = minor === undefined ? v(major + 1) : v(major, minor + 1);
      return [{ op: ">=", version: full }, { op: "<", version: `${upper}-0` }];
    }
    default: {
      if (patch !== undefined) return [{ op: "=", version: full }];
      const upper = minor === undefined ? v(major + 1) : v(major, minor + 1);
      return [{ op: ">=", version: full }, { op: "<", version: `${upper}-0` }];
    }
  }
}

/**
 * Whether `version` satisfies an npm semver range (comparators, ^, ~, x and
 * hyphen ranges, ||). Undefined when the range cannot be parsed.
 */
export function satisfiesRange(version: string, range: string): boolean | undefined {
  const clean = version.replace(/^v/, "");
  let anyParsed = false;
  for (const set of range.split("||")) {
    const tokens = set.trim().replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1").split(/\s+/).filter(Boolean);
    let comparators: Comparator[] = [];
    let ok = true;
    if (tokens.length === 3 && tokens[1] === "-") {
      const low = comparatorsFor(`>=${tokens[0]}`);
      const high = parsePartial(tokens[2]!);
      if (!low || !high) return undefined;
      const [major, minor, patch] = high.parts;
      const upper =
        major === undefined
          ? []
          : patch !== undefined
            ? [{ op: "<=" as const, version: v(major, minor, patch, high.pre) }]
            : [{ op: "<" as const, version: `${minor === undefined ? v(major + 1) : v(major, minor + 1)}-0` }];
      comparators = [...low, ...upper];
    } else {
      for (const token of tokens) {
        const parsed = comparatorsFor(token);
        if (!parsed) return undefined;
        comparators.push(...parsed);
      }
    }
    anyParsed = true;
    for (const comparator of comparators) {
      const compared = compareVersionStrings(clean, comparator.version);
      if (compared === undefined) return undefined;
      const pass =
        comparator.op === ">=" ? compared >= 0
        : comparator.op === ">" ? compared > 0
        : comparator.op === "<=" ? compared <= 0
        : comparator.op === "<" ? compared < 0
        : compared === 0;
      if (!pass) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return anyParsed ? false : undefined;
}

// ---------------------------------------------------------------------------
// staging a release
// ---------------------------------------------------------------------------

/**
 * The Node the new build will run on: the current build's own (§4.2). The
 * platform package ships without Node, and its native modules carry
 * prebuilds for every supported ABI.
 */
export function resolveRuntimeNode(dataDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const candidates: string[] = [];
  const runtimeDir = env.VIBEDECKX_RUNTIME_DIR;
  if (runtimeDir && path.dirname(path.resolve(runtimeDir)) === path.resolve(runtimeRoot(dataDir))) {
    candidates.push(runtimeNodePath(runtimeDir));
  }
  const current = readCurrentVersion(dataDir);
  if (current) candidates.push(runtimeNodePath(path.join(runtimeRoot(dataDir), current)));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    `No installed worker runtime in ${runtimeRoot(dataDir)}. Install it first: \`${installCommand("latest", dataDir)}\`.`,
  );
}

function readNodeVersion(nodePath: string): string {
  const output = execFileSync(nodePath, ["--version"], { encoding: "utf8", timeout: 30_000 }).trim();
  if (!/^v\d+\.\d+\.\d+/.test(output)) throw new Error(`Unexpected \`node --version\` output: ${output}`);
  return output;
}

const DEFAULT_UNPACKED_BYTES = 64 * 1024 * 1024;

function freeBytesAt(dir: string): number | undefined {
  try {
    const stats = fs.statfsSync(dir);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return undefined;
  }
}

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * Space for the new build (the unpacked package twice — download dir plus
 * the staged copy — and the copied Node) plus the pre-upgrade database
 * backup the new build takes on its first start (≥ 1.2 × the database).
 */
export function requiredUpgradeBytes(dataDir: string, nodePath: string, unpackedSize?: number): number {
  const packageBytes = unpackedSize ?? DEFAULT_UNPACKED_BYTES;
  const database = path.join(dataDir, "data.sqlite");
  const databaseBytes = fileSize(database) + fileSize(`${database}-wal`);
  return Math.ceil(packageBytes * 2 + fileSize(nodePath) + databaseBytes * 1.2);
}

const formatMB = (bytes: number): string => `${Math.ceil(bytes / (1024 * 1024))} MB`;

export interface StageReleaseOptions {
  dataDir: string;
  release: ReleaseInfo;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  registry?: string;
  /** Tests: skip running the Node binary. */
  nodeVersion?: string;
  /** Tests: override the free-space probe. */
  freeBytes?: (dir: string) => number | undefined;
  log?: (line: string) => void;
}

export interface StagedRelease extends StageRuntimeResult {
  nodePath: string;
}

export async function stageRelease(options: StageReleaseOptions): Promise<StagedRelease> {
  const { dataDir, release } = options;
  const log = options.log ?? (() => {});
  const root = runtimeRoot(dataDir);
  const nodePath = resolveRuntimeNode(dataDir, options.env);

  const required = requiredUpgradeBytes(dataDir, nodePath, release.unpackedSize);
  const free = (options.freeBytes ?? freeBytesAt)(root);
  if (free !== undefined && free < required) {
    throw new Error(
      `Not enough disk space in ${root}: ${formatMB(free)} free, ${formatMB(required)} needed ` +
        "(new build + pre-upgrade database backup). Free some space and retry.",
    );
  }

  log(`Downloading ${release.packageName}@${release.version}…`);
  const tarball = await downloadTarball(release, { fetchImpl: options.fetchImpl });

  // Under runtime/ (same filesystem as the final rename) with the prefix
  // pruneRuntimeVersions treats as abandoned once it is an hour old.
  const download = path.join(root, `.staging-download-${randomUUID()}`);
  fs.mkdirSync(root, { recursive: true, mode: 0o755 });
  try {
    const packageRoot = extractNpmTarball(tarball, download);
    const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")) as {
      name?: unknown;
      version?: unknown;
      engines?: { node?: unknown };
    };
    if (pkg.name !== release.packageName || pkg.version !== release.version) {
      throw new Error(
        `The tarball contains ${String(pkg.name)}@${String(pkg.version)}, not ${release.packageName}@${release.version}`,
      );
    }
    const range = await resolveNodeRange(release.version, pkg.engines?.node, {
      fetchImpl: options.fetchImpl,
      registry: options.registry,
    });
    if (range) {
      const nodeVersion = options.nodeVersion ?? readNodeVersion(nodePath);
      const satisfied = satisfiesRange(nodeVersion, range);
      if (satisfied !== true) {
        throw new Error(
          `vibedeckx ${release.version} needs Node ${range}, but the installed runtime has ${nodeVersion}. ` +
            `Upgrade with a matching Node instead: \`${installCommand(release.version, dataDir)}\`.`,
        );
      }
    }
    const source = validateRuntimeSource(packageRoot, nodePath);
    return { ...stageRuntime(dataDir, source), nodePath };
  } finally {
    fs.rmSync(download, { recursive: true, force: true });
  }
}
