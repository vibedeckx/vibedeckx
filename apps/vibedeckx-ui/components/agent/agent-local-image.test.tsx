// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const getFileBlob = vi.fn();
vi.mock("@/lib/api", () => ({ api: { getFileBlob: (...args: unknown[]) => getFileBlob(...args) } }));
vi.mock("@/hooks/use-remote-server-names", () => ({ useRemoteServerName: () => ({ label: null }) }));

import { AgentMarkdown } from "./agent-markdown";
import { FileNavigationProvider } from "./file-navigation-context";
import { agentLocalImagePath } from "./agent-local-image";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  getFileBlob.mockReset();
  URL.createObjectURL = vi.fn(() => "blob:agent-image");
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
});

const scope = { projectId: "p1", branch: null, sessionId: "remote-srv-p1-s1" };

async function render(markdown: string, streaming = false) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <FileNavigationProvider value={{ openFile: () => {}, index: null, scope }}>
        <AgentMarkdown streaming={streaming}>{markdown}</AgentMarkdown>
      </FileNavigationProvider>,
    );
  });
}

describe("agentLocalImagePath", () => {
  it("accepts absolute and file:// image paths, decoding percent-escapes", () => {
    expect(agentLocalImagePath("/tmp/dcs/crop.png")).toBe("/tmp/dcs/crop.png");
    expect(agentLocalImagePath("file:///tmp/a.jpg")).toBe("/tmp/a.jpg");
    expect(agentLocalImagePath("/tmp/%E5%9B%BE.png")).toBe("/tmp/图.png");
    expect(agentLocalImagePath("~/shots/a.webp")).toBe("~/shots/a.webp");
  });

  it("leaves browser-loadable and non-image sources alone", () => {
    expect(agentLocalImagePath("https://example.com/a.png")).toBeNull();
    expect(agentLocalImagePath("//cdn.example.com/a.png")).toBeNull();
    expect(agentLocalImagePath("data:image/png;base64,AAAA")).toBeNull();
    expect(agentLocalImagePath("/tmp/notes.txt")).toBeNull();
    expect(agentLocalImagePath("relative/a.png")).toBeNull();
  });
});

describe("AgentMarkdown agent-machine images", () => {
  it("reads the image through the file API instead of the hub origin", async () => {
    getFileBlob.mockResolvedValue({ blob: new Blob(["png"], { type: "image/png" }), serverId: null });

    await render("看图：\n\n![原始截图局部](/tmp/dcs-40409/crop.png)\n");
    await act(async () => {});

    expect(getFileBlob).toHaveBeenCalledWith("p1", "/tmp/dcs-40409/crop.png", null, "remote-srv-p1-s1");
    const imgs = [...container!.querySelectorAll("img")];
    expect(imgs.map((i) => i.getAttribute("src"))).toEqual(["blob:agent-image"]);
    expect(imgs[0].getAttribute("alt")).toBe("原始截图局部");
    expect(container!.querySelector('[aria-label="Download image"]')).not.toBeNull();
  });

  it("reads a Codex sandbox: image from the agent's machine instead of blocking it", async () => {
    getFileBlob.mockResolvedValue({ blob: new Blob(["png"], { type: "image/png" }), serverId: null });

    await render("样本：\n\n![底图样本](sandbox:/tmp/zk-canvas-evidence-QDPyy9hu/REGION-053-DCS.png)\n");
    await act(async () => {});

    expect(container!.textContent).not.toContain("Image blocked");
    expect(getFileBlob).toHaveBeenCalledWith(
      "p1",
      "/tmp/zk-canvas-evidence-QDPyy9hu/REGION-053-DCS.png",
      null,
      "remote-srv-p1-s1",
    );
    const imgs = [...container!.querySelectorAll("img")];
    expect(imgs.map((i) => i.getAttribute("src"))).toEqual(["blob:agent-image"]);
    expect(imgs[0].getAttribute("alt")).toBe("底图样本");
  });

  it("shows the path and the reason when the file cannot be read", async () => {
    getFileBlob.mockRejectedValue(new Error("File not found"));

    await render("![shot](/tmp/missing.png)");
    await act(async () => {});

    expect(container!.querySelector("img")).toBeNull();
    expect(container!.textContent).toContain("File not found");
    expect(container!.textContent).toContain("/tmp/missing.png");
  });

  it("waits for the message to finish streaming before fetching", async () => {
    getFileBlob.mockResolvedValue({ blob: new Blob(["png"], { type: "image/png" }), serverId: null });

    await render("![shot](/tmp/a.png)", true);
    expect(getFileBlob).not.toHaveBeenCalled();
    expect(container!.querySelector("img")).toBeNull();
  });

  it("keeps ordinary web images as plain <img>", async () => {
    await render("![logo](https://example.com/logo.png)");

    expect(getFileBlob).not.toHaveBeenCalled();
    expect(container!.querySelector("img")?.getAttribute("src")).toBe("https://example.com/logo.png");
  });
});
