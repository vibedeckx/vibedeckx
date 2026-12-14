import { describe, expect, it } from "vitest";
import { rehypeSandboxUrls, sandboxUrlToPath } from "./rehype-sandbox-urls";
import type { HastNode } from "./rehype-file-refs";

describe("sandboxUrlToPath", () => {
  it("strips the sandbox: scheme down to the absolute path", () => {
    expect(sandboxUrlToPath("sandbox:/tmp/a/b.png")).toBe("/tmp/a/b.png");
    expect(sandboxUrlToPath("sandbox:///tmp/a.png")).toBe("/tmp/a.png");
    expect(sandboxUrlToPath("SANDBOX:/mnt/data/x.csv")).toBe("/mnt/data/x.csv");
  });

  it("leaves everything else alone", () => {
    expect(sandboxUrlToPath("https://example.com/a.png")).toBeNull();
    expect(sandboxUrlToPath("/tmp/a.png")).toBeNull();
    expect(sandboxUrlToPath("sandbox:relative.png")).toBeNull();
    expect(sandboxUrlToPath("sandbox:/")).toBeNull();
    expect(sandboxUrlToPath(undefined)).toBeNull();
  });
});

describe("rehypeSandboxUrls", () => {
  it("rewrites img src and a href, nothing else", () => {
    const tree: HastNode = {
      type: "root",
      children: [
        { type: "element", tagName: "img", properties: { src: "sandbox:/tmp/a.png", alt: "a" }, children: [] },
        { type: "element", tagName: "a", properties: { href: "sandbox:/tmp/b.csv" }, children: [] },
        { type: "element", tagName: "img", properties: { src: "https://x.dev/c.png" }, children: [] },
        { type: "element", tagName: "span", properties: { title: "sandbox:/tmp/d" }, children: [] },
      ],
    };
    rehypeSandboxUrls()(tree);
    const props = tree.children!.map((c) => c.properties);
    expect(props[0]!.src).toBe("/tmp/a.png");
    expect(props[1]!.href).toBe("/tmp/b.csv");
    expect(props[2]!.src).toBe("https://x.dev/c.png");
    expect(props[3]!.title).toBe("sandbox:/tmp/d");
  });
});
