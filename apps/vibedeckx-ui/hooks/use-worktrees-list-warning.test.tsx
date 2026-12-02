// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Worktree, WorktreeList } from "@/lib/api";

const getProjectWorktreeList = vi.hoisted(() => vi.fn<() => Promise<WorktreeList>>());
const getProjectWorktreeRegistryList = vi.hoisted(() => vi.fn<() => Promise<Worktree[] | null>>());
vi.mock("@/lib/api", () => ({ api: { getProjectWorktreeList, getProjectWorktreeRegistryList } }));
vi.mock("@/hooks/global-event-stream", () => ({ useGlobalEventStream: () => {} }));

import { useWorktrees, type ListWarning } from "./use-worktrees";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Rendered into the DOM rather than assigned during render: a render is not
// the place to write to anything outside the component.
function Probe({ projectId }: { projectId: string | null }) {
  const { listWarning, worktrees } = useWorktrees(projectId, null, "srv-1");
  return <span data-warning={JSON.stringify(listWarning)} data-worktrees={JSON.stringify(worktrees)} />;
}

describe("useWorktrees list warning", () => {
  let root: Root;
  let container: HTMLElement;

  const seen = (): ListWarning => JSON.parse(container.querySelector("span")!.getAttribute("data-warning")!);

  const render = async (projectId: string | null = "p1") => {
    await act(async () => {
      root.render(<Probe projectId={projectId} />);
      await Promise.resolve();
    });
  };

  beforeEach(() => {
    getProjectWorktreeList.mockReset();
    getProjectWorktreeRegistryList.mockReset();
    getProjectWorktreeRegistryList.mockResolvedValue(null);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("carries what the server said about the list, and clears it when the server stops saying it", async () => {
    getProjectWorktreeList.mockResolvedValueOnce({
      worktrees: [{ branch: null }],
      stale: { serverId: "srv-1", name: "worker3" },
      activeRemoteInvalid: true,
    });
    await render();
    expect(seen()).toEqual({ staleRemote: { serverId: "srv-1", name: "worker3" }, activeRemoteInvalid: true });

    getProjectWorktreeList.mockResolvedValueOnce({ worktrees: [{ branch: null }] });
    await render(null);
    await render("p1");
    expect(seen()).toEqual({ staleRemote: null, activeRemoteInvalid: false });
  });

  // The next project's list can be on screen before its own fetch has said
  // anything — the hub's provisional list (or a cache seed) owns the list
  // without validating it. The warning describes a completed fetch, so it
  // must wait for one in this scope, and a failed one must not let the
  // previous project's warning through.
  const listedOn = () => JSON.parse(container.querySelector("span")!.getAttribute("data-worktrees")!);

  it("does not carry the previous project's warning onto the next project's provisional list", async () => {
    getProjectWorktreeList.mockResolvedValueOnce({
      worktrees: [{ branch: null }],
      stale: { serverId: "srv-1", name: "worker3" },
    });
    await render("p1");
    expect(seen().staleRemote).not.toBeNull();

    getProjectWorktreeRegistryList.mockResolvedValue([{ branch: null }, { branch: "b-dev" }]);
    getProjectWorktreeList.mockImplementation(() => new Promise<never>(() => {}));
    await render("p2");
    await act(async () => { await Promise.resolve(); });
    expect(listedOn()).toEqual([{ branch: null }, { branch: "b-dev" }]);
    expect(seen()).toEqual({ staleRemote: null, activeRemoteInvalid: false });
  });

  it("keeps the previous project's warning away when the next project's fetch fails", async () => {
    getProjectWorktreeList.mockResolvedValueOnce({
      worktrees: [{ branch: null }],
      stale: { serverId: "srv-1", name: "worker3" },
    });
    await render("p1");

    getProjectWorktreeRegistryList.mockResolvedValue([{ branch: null }, { branch: "b-dev" }]);
    let fail!: (error: Error) => void;
    getProjectWorktreeList.mockImplementation(() => new Promise<never>((_, reject) => { fail = reject; }));
    await render("p2");
    await act(async () => { await Promise.resolve(); });
    await act(async () => { fail(new Error("tunnel down")); });
    expect(listedOn()).toEqual([{ branch: null }, { branch: "b-dev" }]);
    expect(seen()).toEqual({ staleRemote: null, activeRemoteInvalid: false });
  });
});
