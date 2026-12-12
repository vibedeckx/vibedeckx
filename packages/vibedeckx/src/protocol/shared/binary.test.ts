import { beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { clearBinaryCaches, detectBinary, findInDirs, getBinaryVersion } from "./binary.js";

describe("protocol/shared/binary", () => {
  beforeEach(() => clearBinaryCaches());

  it("finds a binary that exists on PATH", () => {
    // node is guaranteed present in the test environment
    const path = detectBinary("node");
    expect(path).toBeTruthy();
    expect(path).toContain("node");
  });

  it("returns null for a binary that does not exist", () => {
    expect(detectBinary("definitely-not-a-real-binary-x9z")).toBeNull();
  });

  it("caches results across calls", () => {
    const first = detectBinary("node");
    const second = detectBinary("node");
    expect(second).toBe(first);
  });

  it("fresh spawn checks discover installations and removals after a cached lookup", () => {
    const dir = mkdtempSync(join(tmpdir(), "binary-refresh-"));
    const name = "vibedeckx-binary-refresh-test";
    const binary = join(dir, name + (process.platform === "win32" ? ".cmd" : ""));
    vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH ?? ""}`);
    try {
      expect(detectBinary(name)).toBeNull();
      writeFileSync(binary, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n", { mode: 0o755 });
      expect(detectBinary(name)).toBeNull();
      expect(detectBinary(name, { refresh: true })).toBe(binary);
      rmSync(binary);
      expect(detectBinary(name, { refresh: true })).toBeNull();
    } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("finds a binary outside PATH in the extra directories, PATH first", () => {
    const dir = mkdtempSync(join(tmpdir(), "binary-extra-"));
    const name = "vibedeckx-binary-extra-test";
    const binary = join(dir, name + (process.platform === "win32" ? ".cmd" : ""));
    try {
      expect(detectBinary(name, { refresh: true, extraDirs: [dir] })).toBeNull();
      writeFileSync(binary, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n", { mode: 0o644 });
      // Not executable: not a CLI.
      if (process.platform !== "win32") expect(detectBinary(name, { refresh: true, extraDirs: [dir] })).toBeNull();
      chmodSync(binary, 0o755);
      expect(detectBinary(name, { refresh: true, extraDirs: ["", join(dir, "missing"), dir] })).toBe(binary);
      // Without the extra directories it stays unknown.
      expect(detectBinary(name, { refresh: true })).toBeNull();
      // A directory of that name is not a binary.
      expect(findInDirs("sub", [dir])).toBeNull();
      // PATH wins over the extra directories.
      expect(detectBinary("node", { refresh: true, extraDirs: [dir] })).toBe(detectBinary("node", { refresh: true }));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("looks for PATHEXT extensions on Windows", () => {
    const dir = mkdtempSync(join(tmpdir(), "binary-win-"));
    try {
      writeFileSync(join(dir, "tool.CMD"), "@echo off\r\n");
      expect(findInDirs("tool", [dir], "win32", { PATHEXT: ".EXE;.CMD" })).toBe(join(dir, "tool.CMD"));
      expect(findInDirs("tool", [dir], "win32", { PATHEXT: ".EXE" })).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("probes a binary's --version output", () => {
    const version = getBinaryVersion(detectBinary("node")!);
    expect(version).toMatch(/^v\d+/);
  });

  it("returns null version for a broken command", () => {
    expect(getBinaryVersion("/nonexistent/binary")).toBeNull();
  });

  it.skipIf(process.platform === "win32")("uses spawn environment for version probes without changing the parent environment", () => {
    const dir = mkdtempSync(join(tmpdir(), "binary-version-env-"));
    const binary = join(dir, "fx");
    const before = process.env.FX_AUTO_UPGRADE;
    try {
      writeFileSync(binary, '#!/bin/sh\n[ "$FX_AUTO_UPGRADE" = "0" ] || exit 1\nprintf "0.0.17\\n"\n', { mode: 0o755 });
      expect(getBinaryVersion(binary, { FX_AUTO_UPGRADE: "0" })).toBe("0.0.17");
      expect(process.env.FX_AUTO_UPGRADE).toBe(before);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
