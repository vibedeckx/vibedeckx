// @vitest-environment jsdom

import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Project } from "@/lib/api";

const toast = vi.hoisted(() => ({ warning: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import { useProjectJump } from "./use-project-jump";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const a = { id: "a", name: "A" } as Project;
const b = { id: "b", name: "B" } as Project;
const c = { id: "c", name: "C" } as Project;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

let root: Root;
let container: HTMLDivElement;
let jump: ReturnType<typeof useProjectJump>;
const syncProjects = vi.fn<() => Promise<Project[] | null>>();

function Harness() {
  const value = useProjectJump([a, b], syncProjects);
  useEffect(() => { jump = value; });
  return null;
}

beforeEach(async () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<Harness />));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

describe("useProjectJump", () => {
  it("resolves a known project without a round trip", async () => {
    expect(await jump.findProject("b", jump.beginJump())).toBe(b);
    expect(syncProjects).not.toHaveBeenCalled();
  });

  it("re-syncs once for a project missing from the local list", async () => {
    syncProjects.mockResolvedValue([a, b, c]);
    expect(await jump.findProject("c", jump.beginJump())).toBe(c);
    expect(syncProjects).toHaveBeenCalledTimes(1);
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("says so when the project is gone, or when the list could not be loaded", async () => {
    syncProjects.mockResolvedValueOnce([a, b]);
    expect(await jump.findProject("c", jump.beginJump())).toBeNull();
    expect(toast.warning).toHaveBeenLastCalledWith(expect.stringContaining("not found"));

    syncProjects.mockResolvedValueOnce(null);
    expect(await jump.findProject("c", jump.beginJump())).toBeNull();
    expect(toast.warning).toHaveBeenLastCalledWith(expect.stringContaining("Couldn't load"));
  });

  // Click the notification of a project this tab doesn't know yet, then — while
  // its lookup is still syncing — click one for a project it does know. The
  // first lookup finishing late must not drag the page back to its target.
  it("drops a lookup that a newer jump superseded, found or not", async () => {
    const slow = deferred<Project[] | null>();
    syncProjects.mockReturnValueOnce(slow.promise);
    const first = jump.findProject("c", jump.beginJump());
    expect(await jump.findProject("b", jump.beginJump())).toBe(b);

    slow.resolve([a, b, c]);
    expect(await first).toBeNull();

    const gone = deferred<Project[] | null>();
    syncProjects.mockReturnValueOnce(gone.promise);
    const second = jump.findProject("c", jump.beginJump());
    jump.beginJump();
    gone.resolve([a, b]);
    expect(await second).toBeNull();
    expect(toast.warning).not.toHaveBeenCalled();
  });
  // Same race, but the newer navigation is the sidebar (project, workspace or
  // view), which is not a jump and so takes no ticket of its own.
  it("drops a lookup once the user navigates elsewhere, found or not", async () => {
    const slow = deferred<Project[] | null>();
    syncProjects.mockReturnValueOnce(slow.promise);
    const isCurrentJump = jump.beginJump();
    const found = jump.findProject("c", isCurrentJump);
    jump.cancelPendingJump();
    slow.resolve([a, b, c]);
    expect(await found).toBeNull();
    expect(isCurrentJump()).toBe(false);

    const gone = deferred<Project[] | null>();
    syncProjects.mockReturnValueOnce(gone.promise);
    const missing = jump.findProject("c", jump.beginJump());
    jump.cancelPendingJump();
    gone.resolve([a, b]);
    expect(await missing).toBeNull();
    expect(toast.warning).not.toHaveBeenCalled();
  });
});
