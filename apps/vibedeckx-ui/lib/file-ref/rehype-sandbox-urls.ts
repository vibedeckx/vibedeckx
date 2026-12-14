import type { HastNode } from "./rehype-file-refs";

// Codex (following the ChatGPT convention) writes files from its own machine
// as `sandbox:` URLs: `![shot](sandbox:/tmp/x/shot.png)`. The part after the
// scheme is just an absolute path on the agent's machine.
//
// Streamdown's `sanitize` only keeps http(s) in <img src> and drops the
// attribute otherwise, and `harden` then replaces the src-less image with
// "[Image blocked: …]". Links go the same way. Rewriting `sandbox:/abs/path`
// to `/abs/path` BEFORE sanitize hands the image to MarkdownImage's
// agent-local path (read through the file API) and the link to rehypeFileRefs.

const ATTRS: Record<string, string> = { img: "src", a: "href" };

/** `/abs/path` for a `sandbox:/abs/path` URL, otherwise null. */
export function sandboxUrlToPath(url: unknown): string | null {
  if (typeof url !== "string") return null;
  const m = /^sandbox:(\/+)(.*)$/i.exec(url.trim());
  if (!m || m[2] === "") return null;
  // `sandbox:///tmp/x` and `sandbox:/tmp/x` both mean /tmp/x.
  return "/" + m[2];
}

export function rehypeSandboxUrls() {
  function visit(node: HastNode): void {
    const attr = node.type === "element" && node.tagName ? ATTRS[node.tagName] : undefined;
    if (attr && node.properties) {
      const path = sandboxUrlToPath(node.properties[attr]);
      if (path) node.properties[attr] = path;
    }
    for (const child of node.children ?? []) visit(child);
  }
  return (tree: HastNode) => {
    visit(tree);
  };
}
