import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Storage } from "../storage/types.js";
import type { ProxyResult } from "./remote-proxy.js";
import { MAX_FILE_CHARS, listWorkspaceDir, readWorkspaceFile, workspaceRelativePath } from "./workspace-inspect.js";

const proxy = vi.hoisted(() => ({
  calls: [] as Array<{ serverId: string; path: string }>,
  next: { ok: true, status: 200, data: {} } as unknown,
}));
vi.mock("./remote-proxy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./remote-proxy.js")>()),
  proxyToRemoteAuto: vi.fn(async (serverId: string, _method: string, path: string): Promise<ProxyResult> => {
    proxy.calls.push({ serverId, path });
    return proxy.next as ProxyResult;
  }),
}));

const storage = {
  projectRemotes: {
    getByProject: vi.fn(async () => [
      { remote_server_id: "dev", remote_path: "/dev/repo", server_name: "dev-box" },
      { remote_server_id: "gpu", remote_path: "/gpu/repo", server_name: "gpu-server" },
    ]),
  },
} as unknown as Storage;
const target = { projectId: "p1", branch: "feat" };

/** Commander's read-only look at the checkout stays inside it. */
describe("workspace inspection", () => {
  beforeEach(() => { proxy.calls = []; proxy.next = { ok: true, status: 200, data: {} }; });

  it("accepts only paths inside the workspace", () => {
    expect(workspaceRelativePath("./apps//web/package.json")).toEqual({ ok: true, path: "apps/web/package.json" });
    expect(workspaceRelativePath(undefined)).toEqual({ ok: true, path: "" });
    for (const outside of [
      "/etc/passwd", "~/.ssh/id_rsa", "../other/.env", "a/../../b", "C:\\Users\\x", "..\\secrets",
      // Forms that only become absolute once "." segments are dropped.
      "./~/example.txt", "./C:/example.txt", ".//~/x", "./././~", " ./~user/x",
    ]) {
      expect(workspaceRelativePath(outside).ok, outside).toBe(false);
    }
  });

  it("reads a file from the primary machine's checkout of this branch", async () => {
    proxy.next = { ok: true, status: 200, data: { binary: false, content: "{}", size: 2 } };
    const result = await readWorkspaceFile({ storage }, { ...target, path: "package.json" });
    expect(result).toEqual({ success: true, path: "package.json", machine: "dev-box", content: "{}" });
    expect(proxy.calls).toEqual([{ serverId: "dev", path: "/api/path/file-content?path=%2Fdev%2Frepo&filePath=package.json&branch=feat" }]);
  });

  it("reads from the machine named", async () => {
    proxy.next = { ok: true, status: 200, data: { binary: false, content: "x", size: 1 } };
    await readWorkspaceFile({ storage }, { ...target, path: "Makefile", remote: "GPU-server" });
    expect(proxy.calls[0].serverId).toBe("gpu");
  });

  it("never sends a path outside the workspace, or to an unlinked machine", async () => {
    expect((await readWorkspaceFile({ storage }, { ...target, path: "/etc/passwd" })).success).toBe(false);
    expect((await readWorkspaceFile({ storage }, { ...target, path: "./~/example.txt" })).success).toBe(false);
    expect((await readWorkspaceFile({ storage }, { ...target, path: "./C:/example.txt" })).success).toBe(false);
    expect((await listWorkspaceDir({ storage }, { ...target, dir: "./~/" })).success).toBe(false);
    expect((await listWorkspaceDir({ storage }, { ...target, dir: "../.." })).success).toBe(false);
    expect((await readWorkspaceFile({ storage }, { ...target, path: "a.txt", remote: "elsewhere" })).success).toBe(false);
    expect(proxy.calls).toEqual([]);
  });

  it("cuts a long file and says so", async () => {
    proxy.next = { ok: true, status: 200, data: { binary: false, content: "x".repeat(MAX_FILE_CHARS + 10), size: 1 } };
    const result = await readWorkspaceFile({ storage }, { ...target, path: "big.log" });
    expect(result).toMatchObject({ success: true, truncated: true });
    expect((result as { content: string }).content).toHaveLength(MAX_FILE_CHARS);
  });

  it("reports binary files, missing files and an offline machine in words", async () => {
    proxy.next = { ok: true, status: 200, data: { binary: true, content: null } };
    expect(await readWorkspaceFile({ storage }, { ...target, path: "logo.png" })).toMatchObject({ success: false, message: "logo.png is a binary file." });
    proxy.next = { ok: false, status: 404, data: { error: "File not found" } };
    expect(await readWorkspaceFile({ storage }, { ...target, path: "nope" })).toMatchObject({ success: false, message: "File not found (nope on dev-box)" });
    proxy.next = { ok: false, status: 0, data: null, errorCode: "network_error" };
    expect((await readWorkspaceFile({ storage }, { ...target, path: "a" }) as { message: string }).message).toMatch(/dev-box is offline/);
  });

  it("lists a directory, dotfiles included, without .git", async () => {
    proxy.next = { ok: true, status: 200, data: { items: [
      { name: ".git", type: "directory" }, { name: ".github", type: "directory" },
      { name: "src", type: "directory" }, { name: "package.json", type: "file", size: 812 },
    ] } };
    const result = await listWorkspaceDir({ storage }, target);
    expect(result).toEqual({
      success: true, dir: ".", machine: "dev-box",
      entries: [{ name: ".github/" }, { name: "src/" }, { name: "package.json", size: 812 }],
    });
    expect(proxy.calls[0].path).toBe("/api/path/browse?path=%2Fdev%2Frepo&relativePath=&hidden=1&branch=feat");
  });
});
