// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useProjectRemotes } from "./use-project-remotes";

let capturedListener: ((evt: { type?: string; [k: string]: unknown }) => void) | null = null;
vi.mock("@/hooks/global-event-stream", () => ({
  STREAM_RECONNECTED_EVENT: "stream:reconnected",
  useGlobalEventStream: (listener: (evt: unknown) => void) => {
    capturedListener = listener;
  },
}));

const getProjectRemotes = vi.fn();
const getRemoteServers = vi.fn();
vi.mock("@/lib/api", () => ({
  api: {
    getProjectRemotes: (...a: unknown[]) => getProjectRemotes(...a),
    getRemoteServers: (...a: unknown[]) => getRemoteServers(...a),
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let latest: ReturnType<typeof useProjectRemotes> | null = null;
let withStatusProbe = true;
function Probe({ projectId }: { projectId: string | undefined }) {
  latest = useProjectRemotes(projectId, { withStatus: withStatusProbe });
  return null;
}

let root: Root | null = null;
let container: HTMLElement | null = null;
async function render(projectId: string | undefined) {
  if (!root) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  const r = root;
  await act(async () => {
    r.render(<Probe projectId={projectId} />);
  });
}
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

beforeEach(() => {
  capturedListener = null;
  latest = null;
  withStatusProbe = true;
  getProjectRemotes.mockReset();
  getRemoteServers.mockReset();
  getProjectRemotes.mockResolvedValue([
    { id: "pr1", project_id: "p1", remote_server_id: "srv1", remote_path: "/r", server_name: "srv" },
  ]);
  getRemoteServers.mockResolvedValue([{ id: "srv1", status: "offline" }]);
  vi.useFakeTimers();
});

afterEach(() => {
  if (root) {
    const r = root;
    act(() => r.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  vi.useRealTimers();
});

describe("useProjectRemotes status refresh", () => {
  it("refetches only /remote-servers on a remote-server:status event for this project", async () => {
    await render("p1");
    await flush();
    expect(getProjectRemotes).toHaveBeenCalledTimes(1);
    expect(getRemoteServers).toHaveBeenCalledTimes(1);
    expect(latest?.remotes[0]?.status).toBe("offline");

    getRemoteServers.mockResolvedValue([{ id: "srv1", status: "online" }]);
    await act(async () => {
      capturedListener?.({ type: "remote-server:status", projectId: "p1", remoteServerId: "srv1", status: "online" });
    });
    await flush();

    expect(getRemoteServers).toHaveBeenCalledTimes(2);
    expect(getProjectRemotes).toHaveBeenCalledTimes(1); // links are not re-read
    expect(latest?.remotes[0]?.status).toBe("online");
  });

  it("ignores events for other projects", async () => {
    await render("p1");
    await flush();
    await act(async () => {
      capturedListener?.({ type: "remote-server:status", projectId: "p2", remoteServerId: "srv1", status: "online" });
    });
    await flush();
    expect(getRemoteServers).toHaveBeenCalledTimes(1);
  });

  it("drops a slow previous-project response that lands after the new project's", async () => {
    // A→B switch; B's /remotes resolves first, then A's. A must not overwrite
    // B's links nor flip loadedProjectId back to A (which would leave B
    // loaded=false for good and gate the diff panel shut).
    let resolveA!: (v: unknown) => void;
    let resolveB!: (v: unknown) => void;
    getProjectRemotes.mockReset();
    getProjectRemotes
      .mockImplementationOnce(() => new Promise((r) => { resolveA = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveB = r; }));
    getRemoteServers.mockResolvedValue([]);

    await render("pA");
    await flush();
    expect(latest?.loaded).toBe(false);
    await render("pB");
    await flush();
    expect(latest?.remotes).toEqual([]); // A's pre-fetch list is not shown for B
    expect(latest?.loaded).toBe(false);

    await act(async () => { resolveB([{ id: "prB", project_id: "pB", remote_server_id: "srvB", remote_path: "/b", server_name: "B" }]); });
    await flush();
    expect(latest?.remotes.map((r) => r.id)).toEqual(["prB"]);
    expect(latest?.loaded).toBe(true);

    await act(async () => { resolveA([{ id: "prA", project_id: "pA", remote_server_id: "srvA", remote_path: "/a", server_name: "A" }]); });
    await flush();
    expect(latest?.remotes.map((r) => r.id)).toEqual(["prB"]);
    expect(latest?.loaded).toBe(true);
  });

  it("A→B→A while B is pending: A is not loaded again until its own refetch lands", async () => {
    let resolveB!: (v: unknown) => void;
    let resolveA2!: (v: unknown) => void;
    const linksA = [{ id: "prA", project_id: "pA", remote_server_id: "srvA", remote_path: "/a", server_name: "A" }];
    getProjectRemotes.mockReset();
    getProjectRemotes
      .mockResolvedValueOnce(linksA)                                        // A, first visit
      .mockImplementationOnce(() => new Promise((r) => { resolveB = r; }))  // B, left pending
      .mockImplementationOnce(() => new Promise((r) => { resolveA2 = r; })); // A, revisit
    getRemoteServers.mockResolvedValue([]);

    await render("pA");
    await flush();
    expect(latest?.loaded).toBe(true);

    await render("pB");
    await flush();
    expect(latest?.loaded).toBe(false);

    await render("pA"); // back before B resolved
    await flush();
    expect(latest?.remotes).toEqual([]);
    expect(latest?.loaded).toBe(false); // not "loaded" on the strength of the earlier visit

    await act(async () => { resolveB([]); });
    await flush();
    expect(latest?.loaded).toBe(false); // B's late response is ignored

    await act(async () => { resolveA2(linksA); });
    await flush();
    expect(latest?.remotes.map((r) => r.id)).toEqual(["prA"]);
    expect(latest?.loaded).toBe(true);
  });

  it("on a failed fetch for the new project, shows no links (not the previous project's) and still reports loaded", async () => {
    await render("pA");
    await flush();
    expect(latest?.remotes).toHaveLength(1);

    getProjectRemotes.mockRejectedValueOnce(new Error("network"));
    await render("pB");
    await flush();
    expect(latest?.remotes).toEqual([]);
    expect(latest?.loaded).toBe(true); // attempt finished — consumers may proceed with the empty list
  });

  it("does not poll /remotes on the backstop interval, only /remote-servers", async () => {
    await render("p1");
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    await flush();
    expect(getRemoteServers).toHaveBeenCalledTimes(2);
    expect(getProjectRemotes).toHaveBeenCalledTimes(1);
  });

  it("retries a failed /remotes fetch with backoff until it succeeds", async () => {
    getProjectRemotes.mockReset();
    getProjectRemotes
      .mockRejectedValueOnce(new Error("network"))
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce([
        { id: "pr1", project_id: "p1", remote_server_id: "srv1", remote_path: "/r", server_name: "srv" },
      ]);
    await render("p1");
    await flush();
    expect(latest?.remotes).toEqual([]);
    expect(getProjectRemotes).toHaveBeenCalledTimes(1);

    await act(async () => { vi.advanceTimersByTime(2_000); });
    await flush();
    expect(getProjectRemotes).toHaveBeenCalledTimes(2);
    expect(latest?.remotes).toEqual([]);

    await act(async () => { vi.advanceTimersByTime(3_999); });
    await flush();
    expect(getProjectRemotes).toHaveBeenCalledTimes(2); // second delay is 4s
    await act(async () => { vi.advanceTimersByTime(1); });
    await flush();
    expect(getProjectRemotes).toHaveBeenCalledTimes(3);
    expect(latest?.remotes.map((r) => r.id)).toEqual(["pr1"]);

    await act(async () => { vi.advanceTimersByTime(30_000); });
    await flush();
    expect(getProjectRemotes).toHaveBeenCalledTimes(3); // no retries once recovered
  });

  it("keeps the links when only /remote-servers fails", async () => {
    getRemoteServers.mockReset();
    getRemoteServers.mockRejectedValueOnce(new Error("network"));
    await render("p1");
    await flush();
    expect(latest?.remotes.map((r) => r.id)).toEqual(["pr1"]);
    expect(latest?.remotes[0]?.status).toBeUndefined();
  });

  it("re-reads the links on window focus while they are missing", async () => {
    getProjectRemotes.mockReset();
    getProjectRemotes
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce([
        { id: "pr1", project_id: "p1", remote_server_id: "srv1", remote_path: "/r", server_name: "srv" },
      ]);
    await render("p1");
    await flush();
    expect(latest?.remotes).toEqual([]);

    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await flush();
    expect(getProjectRemotes).toHaveBeenCalledTimes(2);
    expect(latest?.remotes.map((r) => r.id)).toEqual(["pr1"]);

    // The pending backoff retry was superseded by the focus refresh.
    await act(async () => { vi.advanceTimersByTime(2_000); });
    await flush();
    expect(getProjectRemotes).toHaveBeenCalledTimes(2);
  });

  it("does not retry the previous project's failure after a project switch", async () => {
    getProjectRemotes.mockReset();
    getProjectRemotes
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValue([]);
    await render("pA");
    await flush();
    await render("pB");
    await flush();
    expect(getProjectRemotes).toHaveBeenCalledTimes(2);
    await act(async () => { vi.advanceTimersByTime(30_000); });
    await flush();
    expect(getProjectRemotes).toHaveBeenCalledTimes(2);
    expect(getProjectRemotes.mock.calls.map((c) => c[0])).toEqual(["pA", "pB"]);
  });

  it("publishes links without waiting for /remote-servers, even when it hangs past the backstop", async () => {
    getRemoteServers.mockReset();
    getRemoteServers.mockImplementation(() => new Promise(() => {})); // never settles
    await render("p1");
    await flush();
    expect(latest?.remotes.map((r) => r.id)).toEqual(["pr1"]);
    expect(latest?.loaded).toBe(true);

    await act(async () => { vi.advanceTimersByTime(180_000); });
    await flush();
    expect(latest?.remotes.map((r) => r.id)).toEqual(["pr1"]);
    expect(getProjectRemotes).toHaveBeenCalledTimes(1); // links present: backstop stays status-only
  });

  it("re-reads the links on focus while the first request is still pending", async () => {
    getProjectRemotes.mockReset();
    getProjectRemotes
      .mockImplementationOnce(() => new Promise(() => {})) // hung request
      .mockResolvedValueOnce([
        { id: "pr1", project_id: "p1", remote_server_id: "srv1", remote_path: "/r", server_name: "srv" },
      ]);
    await render("p1");
    await flush();
    expect(latest?.remotes).toEqual([]);

    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await flush();
    expect(getProjectRemotes).toHaveBeenCalledTimes(2);
    expect(latest?.remotes.map((r) => r.id)).toEqual(["pr1"]);
  });

  it("treats a successful empty answer as data: focus refreshes status only", async () => {
    getProjectRemotes.mockReset();
    getProjectRemotes.mockResolvedValue([]);
    await render("p1");
    await flush();
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await flush();
    expect(getProjectRemotes).toHaveBeenCalledTimes(1);
  });

  it("re-reads missing links when the event stream reconnects", async () => {
    getProjectRemotes.mockReset();
    getProjectRemotes
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce([
        { id: "pr1", project_id: "p1", remote_server_id: "srv1", remote_path: "/r", server_name: "srv" },
      ]);
    await render("p1");
    await flush();
    expect(latest?.remotes).toEqual([]);

    await act(async () => { capturedListener?.({ type: "stream:reconnected" }); });
    await flush();
    expect(getProjectRemotes).toHaveBeenCalledTimes(2);
    expect(latest?.remotes.map((r) => r.id)).toEqual(["pr1"]);
  });

  it("a refresh captured before unmount does not start a retry chain afterwards", async () => {
    withStatusProbe = false; // the settings form's usage
    await render("p1");
    await flush();
    const staleRefresh = latest!.refresh;
    getProjectRemotes.mockReset();
    getProjectRemotes.mockRejectedValue(new Error("network"));

    const r = root!;
    act(() => r.unmount());
    root = null;

    await act(async () => { await staleRefresh(); });
    await act(async () => { vi.advanceTimersByTime(65_000); });
    await flush();
    expect(getProjectRemotes).not.toHaveBeenCalled();
  });

  it("recovery triggers faster than the network do not discard successful responses", async () => {
    // Stream reconnects every 1.5s while /remotes takes 2s and always succeeds.
    getProjectRemotes.mockReset();
    getProjectRemotes.mockImplementation(
      () => new Promise((r) => setTimeout(() => r([
        { id: "pr1", project_id: "p1", remote_server_id: "srv1", remote_path: "/r", server_name: "srv" },
      ]), 2_000)),
    );
    await render("p1");
    await flush();
    await act(async () => { vi.advanceTimersByTime(1_500); });
    await act(async () => { capturedListener?.({ type: "stream:reconnected" }); });
    await flush();
    expect(getProjectRemotes).toHaveBeenCalledTimes(2); // in-flight first request is not superseded
    await act(async () => { vi.advanceTimersByTime(500); });
    await flush();
    expect(latest?.remotes.map((r) => r.id)).toEqual(["pr1"]); // first response lands
  });

  it("an older response does not overwrite a newer one that already landed", async () => {
    let resolveOld!: (v: unknown) => void;
    getProjectRemotes.mockReset();
    getProjectRemotes
      .mockImplementationOnce(() => new Promise((r) => { resolveOld = r; }))
      .mockResolvedValueOnce([
        { id: "new", project_id: "p1", remote_server_id: "srv2", remote_path: "/n", server_name: "n" },
      ]);
    await render("p1");
    await flush();
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await flush();
    expect(latest?.remotes.map((r) => r.id)).toEqual(["new"]);

    await act(async () => {
      resolveOld([{ id: "old", project_id: "p1", remote_server_id: "srv1", remote_path: "/o", server_name: "o" }]);
    });
    await flush();
    expect(latest?.remotes.map((r) => r.id)).toEqual(["new"]);
  });

  it("an older success after the newest request failed shows the list and cancels the retry", async () => {
    let resolveOld!: (v: unknown) => void;
    getProjectRemotes.mockReset();
    getProjectRemotes
      .mockImplementationOnce(() => new Promise((r) => { resolveOld = r; }))
      .mockRejectedValueOnce(new Error("network"));
    await render("p1");
    await flush();
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await flush();
    expect(latest?.remotes).toEqual([]);

    await act(async () => {
      resolveOld([{ id: "pr1", project_id: "p1", remote_server_id: "srv1", remote_path: "/r", server_name: "srv" }]);
    });
    await flush();
    expect(latest?.remotes.map((r) => r.id)).toEqual(["pr1"]);
    await act(async () => { vi.advanceTimersByTime(30_000); });
    await flush();
    expect(getProjectRemotes).toHaveBeenCalledTimes(2);
  });
});
