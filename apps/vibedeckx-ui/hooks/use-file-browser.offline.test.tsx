// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { WorkerOfflineError, type BrowseEntry } from "@/lib/api";

const browseProjectDirectory = vi.hoisted(() => vi.fn());
const getRemoteServers = vi.hoisted(() => vi.fn());
const getFileContent = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return { ...actual, api: { browseProjectDirectory, getFileContent, getRemoteServers } };
});
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const listeners = vi.hoisted(() => new Set<(data: { type: string; [k: string]: unknown }) => void>());
vi.mock("@/hooks/global-event-stream", async () => {
  const { useEffect: useEff, useRef: useR } = await import("react");
  return {
    STREAM_RECONNECTED_EVENT: "stream:reconnected",
    useGlobalEventStream: (listener: (data: { type: string }) => void) => {
      const ref = useR(listener);
      useEff(() => { ref.current = listener; });
      useEff(() => {
        const wrapped = (data: { type: string }) => ref.current(data);
        listeners.add(wrapped);
        return () => { listeners.delete(wrapped); };
      }, []);
    },
  };
});

import { useFileBrowser } from "./use-file-browser";
import { makeKey, saveView } from "@/lib/files/open-file-persistence";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const entry = (name: string): BrowseEntry => ({ name, path: name, type: "file" }) as unknown as BrowseEntry;
const emit = (data: { type: string; [k: string]: unknown }) => { for (const l of listeners) l(data); };

describe("useFileBrowser with the workspace's machine offline", () => {
  let container: HTMLElement;
  let root: Root;
  let latest: ReturnType<typeof useFileBrowser>;

  function Probe({ projectId = "p1" }: { projectId?: string }) {
    const value = useFileBrowser({ projectId, branch: "main" });
    const { fetchRoot } = value;
    useEffect(() => { fetchRoot(); }, [fetchRoot]);
    useEffect(() => { latest = value; });
    return null;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    listeners.clear();
    getRemoteServers.mockResolvedValue([{ id: "srv-1", status: "offline" }]);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("reports offline without a toast, and loads the tree once that machine reconnects", async () => {
    browseProjectDirectory.mockRejectedValueOnce(new WorkerOfflineError("Remote server is not connected", "srv-1"));
    await act(async () => { root.render(<Probe />); });

    expect(latest.offline).toBe(true);
    expect(latest.rootEntries).toEqual([]);
    expect(toast.error).not.toHaveBeenCalled();

    // Another machine coming online is not ours.
    await act(async () => { emit({ type: "remote-server:status", remoteServerId: "srv-2", status: "online" }); });
    expect(browseProjectDirectory).toHaveBeenCalledTimes(1);

    browseProjectDirectory.mockResolvedValueOnce({ items: [entry("a.txt")] });
    await act(async () => { emit({ type: "remote-server:status", remoteServerId: "srv-1", status: "online" }); });

    expect(browseProjectDirectory).toHaveBeenCalledTimes(2);
    expect(latest.offline).toBe(false);
    expect(latest.rootEntries.map((e) => e.name)).toEqual(["a.txt"]);
  });

  it("still toasts a failure that is not the machine being offline", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    browseProjectDirectory.mockRejectedValueOnce(new Error("Permission denied"));
    await act(async () => { root.render(<Probe />); });

    expect(latest.offline).toBe(false);
    expect(toast.error).toHaveBeenCalledWith("Failed to browse files", { description: "Permission denied" });
  });

  it("recovers when the online event fired before the offline answer landed", async () => {
    browseProjectDirectory.mockRejectedValueOnce(new WorkerOfflineError("Remote server is not connected", "srv-1"));
    browseProjectDirectory.mockResolvedValueOnce({ items: [entry("a.txt")] });
    getRemoteServers.mockResolvedValueOnce([{ id: "srv-1", status: "online" }]);
    await act(async () => { root.render(<Probe />); });

    expect(getRemoteServers).toHaveBeenCalledTimes(1);
    expect(browseProjectDirectory).toHaveBeenCalledTimes(2);
    expect(latest.offline).toBe(false);
    expect(latest.rootEntries.map((e) => e.name)).toEqual(["a.txt"]);
  });

  it("re-checks only once while the machine stays offline", async () => {
    browseProjectDirectory.mockRejectedValue(new WorkerOfflineError("Remote server is not connected", "srv-1"));
    await act(async () => { root.render(<Probe />); });
    await act(async () => { await latest.refresh(); });

    expect(getRemoteServers).toHaveBeenCalledTimes(1);
    expect(latest.offline).toBe(true);
  });

  it("flags offline, without a toast, when a folder can't be opened in a loaded tree", async () => {
    browseProjectDirectory.mockResolvedValueOnce({ items: [entry("src")] });
    await act(async () => { root.render(<Probe />); });
    browseProjectDirectory.mockRejectedValueOnce(new WorkerOfflineError("Remote server is not connected", "srv-1"));
    await act(async () => { await latest.toggleDirectory("src"); });

    expect(latest.offline).toBe(true);
    expect(latest.rootEntries.map((e) => e.name)).toEqual(["src"]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("re-reads the open file after reconnecting instead of serving it from the cache", async () => {
    saveView(makeKey("p1", "main"), {
      selectedFile: "a.txt",
      history: { entries: [{ path: "a.txt", line: null }], index: 0 },
      scrollTop: 0,
    });
    browseProjectDirectory.mockResolvedValueOnce({ items: [entry("a.txt")] });
    getFileContent.mockResolvedValueOnce({ content: "old" });
    await act(async () => { root.render(<Probe />); });

    browseProjectDirectory.mockRejectedValueOnce(new WorkerOfflineError("Remote server is not connected", "srv-1"));
    await act(async () => { await latest.toggleDirectory("dir"); });
    expect(latest.offline).toBe(true);

    browseProjectDirectory.mockResolvedValueOnce({ items: [entry("a.txt")] });
    getFileContent.mockResolvedValueOnce({ content: "new" });
    await act(async () => { emit({ type: "remote-server:status", remoteServerId: "srv-1", status: "online" }); });

    expect(getFileContent).toHaveBeenCalledTimes(2);
    expect(latest.fileContent).toEqual({ content: "new" });
  });

  it("does not loop when the machine list says online but the tunnel is still down", async () => {
    browseProjectDirectory.mockRejectedValue(new WorkerOfflineError("Remote server is not connected", "srv-1"));
    getRemoteServers.mockResolvedValue([{ id: "srv-1", status: "online" }]);
    await act(async () => { root.render(<Probe />); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

    expect(getRemoteServers).toHaveBeenCalledTimes(1);
    expect(browseProjectDirectory).toHaveBeenCalledTimes(2);
    expect(latest.offline).toBe(true);
  });

  it("gives a newly opened workspace its own re-check", async () => {
    browseProjectDirectory.mockRejectedValueOnce(new WorkerOfflineError("Remote server is not connected", "srv-1"));
    await act(async () => { root.render(<Probe projectId="p1" />); });
    expect(getRemoteServers).toHaveBeenCalledTimes(1);

    // Project B's machine came online before its offline answer landed.
    browseProjectDirectory.mockRejectedValueOnce(new WorkerOfflineError("Remote server is not connected", "srv-2"));
    browseProjectDirectory.mockResolvedValueOnce({ items: [entry("b.txt")] });
    getRemoteServers.mockResolvedValueOnce([{ id: "srv-2", status: "online" }]);
    await act(async () => { root.render(<Probe projectId="p2" />); });

    expect(getRemoteServers).toHaveBeenCalledTimes(2);
    expect(latest.offline).toBe(false);
    expect(latest.rootEntries.map((e) => e.name)).toEqual(["b.txt"]);
  });

  it("re-checks when a folder's offline answer lands after the machine came back", async () => {
    browseProjectDirectory.mockResolvedValueOnce({ items: [entry("src")] });
    await act(async () => { root.render(<Probe />); });

    browseProjectDirectory.mockRejectedValueOnce(new WorkerOfflineError("Remote server is not connected", "srv-1"));
    browseProjectDirectory.mockResolvedValueOnce({ items: [entry("src")] });
    getRemoteServers.mockResolvedValueOnce([{ id: "srv-1", status: "online" }]);
    await act(async () => { await latest.toggleDirectory("src"); });

    expect(getRemoteServers).toHaveBeenCalledTimes(1);
    expect(browseProjectDirectory).toHaveBeenCalledTimes(3);
    expect(latest.offline).toBe(false);
  });

  it("clears the offline note once a folder loads again", async () => {
    browseProjectDirectory.mockResolvedValueOnce({ items: [entry("a"), entry("b")] });
    await act(async () => { root.render(<Probe />); });
    browseProjectDirectory.mockRejectedValueOnce(new WorkerOfflineError("Remote server is not connected", "srv-1"));
    await act(async () => { await latest.toggleDirectory("a"); });
    expect(latest.offline).toBe(true);

    browseProjectDirectory.mockResolvedValueOnce({ items: [entry("b/x.txt")] });
    await act(async () => { await latest.toggleDirectory("b"); });
    expect(latest.offline).toBe(false);
  });
});
