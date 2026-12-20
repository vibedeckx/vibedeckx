import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

/** Test helper: hand-built ustar archives, including malformed ones. */

export interface TarEntry {
  name: string;
  data?: string | Buffer;
  /** ustar typeflag; default "0" (regular file). */
  type?: string;
  mode?: number;
  linkname?: string;
  /** Put the name in a pax `path` record instead of the header. */
  pax?: boolean;
  /** Put the name in a GNU `L` long-name entry instead of the header. */
  gnuLongName?: boolean;
}

function octal(value: number, length: number): string {
  return value.toString(8).padStart(length - 1, "0") + "\0";
}

function header(name: string, size: number, type: string, mode: number, linkname = ""): Buffer {
  const block = Buffer.alloc(512);
  block.write(name.slice(0, 100), 0, "utf8");
  block.write(octal(mode, 8), 100, "ascii");
  block.write(octal(0, 8), 108, "ascii");
  block.write(octal(0, 8), 116, "ascii");
  block.write(octal(size, 12), 124, "ascii");
  block.write(octal(0, 12), 136, "ascii");
  block.write("        ", 148, "ascii");
  block.write(type, 156, "ascii");
  block.write(linkname, 157, "utf8");
  block.write("ustar\0", 257, "ascii");
  block.write("00", 263, "ascii");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(octal(sum, 7) + " ", 148, "ascii");
  return block;
}

function padded(data: Buffer): Buffer {
  const rest = data.length % 512;
  return rest ? Buffer.concat([data, Buffer.alloc(512 - rest)]) : data;
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let length = body.length + 1;
  while (`${length}${body}`.length !== length) length = `${length}${body}`.length;
  return `${length}${body}`;
}

export function buildTar(entries: TarEntry[], options: { end?: boolean } = {}): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? "");
    const type = entry.type ?? "0";
    let name = entry.name;
    if (entry.pax) {
      const record = Buffer.from(paxRecord("path", entry.name));
      parts.push(header("PaxHeader", record.length, "x", 0o644), padded(record));
      name = "placeholder";
    } else if (entry.gnuLongName) {
      const long = Buffer.from(`${entry.name}\0`);
      parts.push(header("././@LongLink", long.length, "L", 0o644), padded(long));
      name = "placeholder";
    }
    parts.push(header(name, type === "0" ? data.length : 0, type, entry.mode ?? 0o644, entry.linkname));
    if (type === "0") parts.push(padded(data));
  }
  if (options.end !== false) parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

export function buildTgz(entries: TarEntry[], options: { end?: boolean } = {}): Buffer {
  return gzipSync(buildTar(entries, options));
}

export function sriSha512(data: Buffer): string {
  return `sha512-${createHash("sha512").update(data).digest("base64")}`;
}

/** The entries of a minimal platform package that passes validateRuntimeSource. */
export function platformPackageEntries(
  version: string,
  options: { name?: string; engines?: Record<string, string> } = {},
): TarEntry[] {
  const pkg = { name: options.name ?? "@vibedeckx/linux-x64", version, engines: options.engines };
  return [
    { name: "package/package.json", data: JSON.stringify(pkg) },
    { name: "package/dist/bin.js", data: `// bin ${version}\n` },
    { name: "package/node_modules/better-sqlite3/build/Release/better_sqlite3.node", data: `sqlite-${version}` },
    { name: "package/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper", data: "helper", mode: 0o755 },
  ];
}

/** A fetch that serves one packument and its tarballs. */
export function fakeRegistry(
  packageName: string,
  releases: Record<string, Buffer>,
  options: {
    latest?: string;
    integrity?: (version: string, tgz: Buffer) => string;
    tarballOverride?: Buffer;
    /** engines.node of the `vibedeckx` wrapper, where release.yml declares it. */
    mainEngines?: string;
  } = {},
): { fetchImpl: typeof fetch; requests: string[] } {
  const requests: string[] = [];
  const tarballUrl = (version: string) =>
    `https://registry.npmjs.org/${packageName}/-/${packageName.split("/")[1]}-${version}.tgz`;
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    if (url === `https://registry.npmjs.org/${packageName.replace("/", "%2f")}`) {
      const versions: Record<string, unknown> = {};
      for (const [version, tgz] of Object.entries(releases)) {
        versions[version] = {
          dist: {
            tarball: tarballUrl(version),
            integrity: options.integrity ? options.integrity(version, tgz) : sriSha512(tgz),
            unpackedSize: 1024,
          },
        };
      }
      const latest = options.latest ?? Object.keys(releases).at(-1);
      return new Response(JSON.stringify({ "dist-tags": { latest }, versions }), { status: 200 });
    }
    if (url === "https://registry.npmjs.org/vibedeckx") {
      const versions: Record<string, unknown> = {};
      for (const version of Object.keys(releases)) {
        versions[version] = { engines: { node: options.mainEngines ?? ">=22" } };
      }
      return new Response(JSON.stringify({ versions }), { status: 200 });
    }
    for (const [version, tgz] of Object.entries(releases)) {
      if (url === tarballUrl(version)) return new Response(new Uint8Array(options.tarballOverride ?? tgz), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, requests };
}
