// @vitest-environment jsdom

import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useProjects } from "./use-projects";
import { useUrlState } from "./use-url-state";
import type { Project } from "@/lib/api";

const getProjects = vi.fn<() => Promise<Project[]>>();
const updateProjectApi = vi.fn<(id: string, opts: Record<string, unknown>) => Promise<Project>>();

vi.mock("@/lib/api", () => ({
  api: {
    getProjects: () => getProjects(),
    updateProject: (id: string, opts: Record<string, unknown>) => updateProjectApi(id, opts),
  },
}));

const stream = vi.hoisted(() => ({ listener: null as null | ((data: Record<string, unknown>) => void) }));
vi.mock("@/hooks/global-event-stream", () => ({
  STREAM_RECONNECTED_EVENT: "stream:reconnected",
  useGlobalEventStream: (listener: (data: Record<string, unknown>) => void) => { stream.listener = listener; },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const projects = [
  { id: "project-a", name: "A", executor_mode: "local", agent_mode: "local" },
  { id: "project-b", name: "B", executor_mode: "local", agent_mode: "local" },
] as Project[];

let root: Root;
let container: HTMLDivElement;
let observed: Array<{ projectId: string | null; pending: boolean; notFound: boolean }>;

function Harness({ routeProjectId }: { routeProjectId: string | null }) {
  const { currentProject, routeProjectPending, routeProjectNotFound } = useProjects(routeProjectId);
  useEffect(() => {
    observed.push({ projectId: currentProject?.id ?? null, pending: routeProjectPending, notFound: routeProjectNotFound });
  }, [currentProject, routeProjectNotFound, routeProjectPending]);
  return <output>{currentProject?.id ?? "not-found"}</output>;
}

function BrowserHarness({ combinations }: { combinations: string[] }) {
  const route = useUrlState();
  const { currentProject, routeProjectNotFound } = useProjects(route.projectId);
  const value = `${currentProject?.id ?? (routeProjectNotFound ? "not-found" : "pending")}:${route.threadId ?? "none"}`;
  useEffect(() => { combinations.push(value); }, [combinations, value]);
  return <output>{value}</output>;
}

type UpdateFn = ReturnType<typeof useProjects>["updateProject"];
let updateProjectHandle: UpdateFn;

function UpdateHarness() {
  const { currentProject, projects: list, updateProject } = useProjects("project-a");
  // Re-captured after every render: updateProject closes over the latest state.
  useEffect(() => { updateProjectHandle = updateProject; });
  const inList = list.find((p) => p.id === "project-a");
  return <output>{`${currentProject?.executor_mode ?? "-"}|${inList?.executor_mode ?? "-"}|${currentProject?.name ?? "-"}`}</output>;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  getProjects.mockResolvedValue(projects);
  observed = [];
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/");
});

describe("useProjects route restoration", () => {
  it("masks the old project while browser navigation resolves another project", async () => {
    await act(async () => root.render(<Harness routeProjectId="project-a" />));
    expect(container.textContent).toBe("project-a");

    act(() => root.render(<Harness routeProjectId="project-b" />));
    await act(async () => {});

    expect(container.textContent).toBe("project-b");
    expect(observed).toContainEqual({ projectId: null, pending: true, notFound: false });
    expect(observed.at(-1)).toEqual({ projectId: "project-b", pending: false, notFound: false });
  });

  it("keeps an unknown or unauthorized routed project terminally unselected", async () => {
    await act(async () => root.render(<Harness routeProjectId="project-missing" />));

    expect(container.textContent).toBe("not-found");
    expect(observed).not.toEqual(expect.arrayContaining([expect.objectContaining({ projectId: "project-a" })]));
    expect(observed.at(-1)).toEqual({ projectId: null, pending: false, notFound: true });
  });

  it("restores browser A↔B project chat navigation without combining identities", async () => {
    const combinations: string[] = [];
    window.history.replaceState(null, "", "/p/project-a/chat/thread-a");
    await act(async () => root.render(<BrowserHarness combinations={combinations} />));
    expect(container.textContent).toBe("project-a:thread-a");

    await act(async () => {
      window.history.replaceState(null, "", "/p/project-b/chat/thread-b");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    expect(container.textContent).toBe("project-b:thread-b");
    expect(combinations).not.toContain("project-a:thread-b");
    expect(combinations).not.toContain("project-b:thread-a");
  });
});

describe("useProjects optimistic mode updates", () => {
  it("applies executorMode locally before the PUT resolves, then adopts the server row", async () => {
    await act(async () => root.render(<UpdateHarness />));
    expect(container.textContent).toBe("local|local|A");

    const put = deferred<Project>();
    updateProjectApi.mockReturnValueOnce(put.promise);

    let pending!: Promise<Project>;
    act(() => { pending = updateProjectHandle("project-a", { executorMode: "srv-1" as Project["executor_mode"] }); });
    // Both the current project and the list entry flip synchronously.
    expect(container.textContent).toBe("srv-1|srv-1|A");
    expect(updateProjectApi).toHaveBeenCalledWith("project-a", { executorMode: "srv-1" });

    await act(async () => {
      put.resolve({ ...projects[0], executor_mode: "srv-1", name: "A (server)" } as Project);
      await pending;
    });
    expect(container.textContent).toBe("srv-1|srv-1|A (server)");
  });

  it("reverts to the last confirmed value when the PUT fails", async () => {
    await act(async () => root.render(<UpdateHarness />));
    const put = deferred<Project>();
    updateProjectApi.mockReturnValueOnce(put.promise);

    let pending!: Promise<Project>;
    act(() => { pending = updateProjectHandle("project-a", { executorMode: "srv-1" as Project["executor_mode"] }); });
    expect(container.textContent).toBe("srv-1|srv-1|A");

    await act(async () => {
      put.reject(new Error("boom"));
      await expect(pending).rejects.toThrow("boom");
    });
    expect(container.textContent).toBe("local|local|A");
  });

  it("keeps the newest choice when an earlier PUT resolves last", async () => {
    await act(async () => root.render(<UpdateHarness />));
    const first = deferred<Project>();
    const second = deferred<Project>();
    updateProjectApi.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    let p1!: Promise<Project>;
    let p2!: Promise<Project>;
    act(() => { p1 = updateProjectHandle("project-a", { executorMode: "srv-1" as Project["executor_mode"] }); });
    act(() => { p2 = updateProjectHandle("project-a", { executorMode: "srv-2" as Project["executor_mode"] }); });
    expect(container.textContent).toBe("srv-2|srv-2|A");

    await act(async () => {
      second.resolve({ ...projects[0], executor_mode: "srv-2" } as Project);
      await p2;
    });
    expect(container.textContent).toBe("srv-2|srv-2|A");

    // The stale first response must not roll the UI back to srv-1.
    await act(async () => {
      first.resolve({ ...projects[0], executor_mode: "srv-1" } as Project);
      await p1;
    });
    expect(container.textContent).toBe("srv-2|srv-2|A");
  });

  it("restores the pre-chain baseline when the final request of a burst fails", async () => {
    await act(async () => root.render(<UpdateHarness />));
    const first = deferred<Project>();
    const second = deferred<Project>();
    updateProjectApi.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    let p1!: Promise<Project>;
    let p2!: Promise<Project>;
    act(() => { p1 = updateProjectHandle("project-a", { executorMode: "srv-1" as Project["executor_mode"] }); });
    act(() => { p2 = updateProjectHandle("project-a", { executorMode: "srv-2" as Project["executor_mode"] }); });

    await act(async () => {
      first.reject(new Error("first failed"));
      await expect(p1).rejects.toThrow("first failed");
    });
    // Not the latest request: no rollback yet.
    expect(container.textContent).toBe("srv-2|srv-2|A");

    await act(async () => {
      second.reject(new Error("second failed"));
      await expect(p2).rejects.toThrow("second failed");
    });
    expect(container.textContent).toBe("local|local|A");
  });

  it("does not apply non-mode edits until the server confirms them", async () => {
    await act(async () => root.render(<UpdateHarness />));
    const put = deferred<Project>();
    updateProjectApi.mockReturnValueOnce(put.promise);

    let pending!: Promise<Project>;
    act(() => { pending = updateProjectHandle("project-a", { name: "Renamed" }); });
    expect(container.textContent).toBe("local|local|A");

    await act(async () => {
      put.resolve({ ...projects[0], name: "Renamed" } as Project);
      await pending;
    });
    expect(container.textContent).toBe("local|local|Renamed");
  });
});

function LoadHarness({ routeProjectId }: { routeProjectId: string | null }) {
  const { currentProject, routeProjectNotFound, routeProjectLoadFailed } = useProjects(routeProjectId);
  const state = routeProjectLoadFailed ? "load-failed" : routeProjectNotFound ? "not-found" : currentProject?.id ?? "pending";
  return <output>{state}</output>;
}

describe("useProjects load failure", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("reports a failed fetch as load-failed, not as a missing project", async () => {
    getProjects.mockRejectedValueOnce(new Error("Failed to fetch"));
    await act(async () => root.render(<LoadHarness routeProjectId="project-a" />));
    expect(container.textContent).toBe("load-failed");
  });

  it("does not offer 'create your first project' on the bare root after a failure", async () => {
    getProjects.mockRejectedValueOnce(new Error("Failed to fetch"));
    await act(async () => root.render(<LoadHarness routeProjectId={null} />));
    expect(container.textContent).toBe("load-failed");
  });

  it("retries in place when the network comes back and restores the routed project", async () => {
    getProjects.mockRejectedValueOnce(new Error("Failed to fetch"));
    await act(async () => root.render(<LoadHarness routeProjectId="project-b" />));
    expect(container.textContent).toBe("load-failed");

    await act(async () => { window.dispatchEvent(new Event("online")); });
    expect(getProjects).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe("project-b");

    // Recovered: further events no longer refetch.
    await act(async () => { window.dispatchEvent(new Event("online")); });
    expect(getProjects).toHaveBeenCalledTimes(2);
  });

  it("still reports not-found when a retried load succeeds without the project", async () => {
    getProjects.mockRejectedValueOnce(new Error("Failed to fetch"));
    await act(async () => root.render(<LoadHarness routeProjectId="project-missing" />));
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(container.textContent).toBe("not-found");
  });
});

// Another tab or machine of the same user changes the project list; this tab
// learns of it from project:changed, or from the stream reconnecting after it
// was down (laptop sleep) and may have missed that event.
describe("useProjects cross-tab sync", () => {
  function SyncHarness({ routeProjectId }: { routeProjectId: string | null }) {
    const { currentProject, projects: list, routeProjectPending, routeProjectNotFound, updateProject, selectProject, addProject, syncProjects, dismissProjectRemoved } = useProjects(routeProjectId);
    useEffect(() => {
      updateProjectHandle = updateProject;
      handles = { selectProject, addProject, syncProjects, dismissProjectRemoved };
    });
    useEffect(() => {
      observed.push({ projectId: currentProject?.id ?? null, pending: routeProjectPending, notFound: routeProjectNotFound });
    }, [currentProject, routeProjectNotFound, routeProjectPending]);
    const current = currentProject ? `${currentProject.name}/${currentProject.executor_mode}` : routeProjectNotFound ? "not-found" : "none";
    return <output>{`${current}|${list.map((p) => p.name).join(",")}`}</output>;
  }
  let handles!: Pick<ReturnType<typeof useProjects>, "selectProject" | "addProject" | "syncProjects" | "dismissProjectRemoved">;
  const created = { id: "project-c", name: "C", executor_mode: "local", agent_mode: "local" } as Project;
  const emit = (data: Record<string, unknown>) => act(async () => { stream.listener?.(data); });

  it("adds a project created elsewhere without blanking the page as pending", async () => {
    await act(async () => root.render(<SyncHarness routeProjectId="project-a" />));
    observed = [];
    getProjects.mockResolvedValue([created, ...projects]);

    await emit({ type: "project:changed", projectId: "project-c", change: "created" });

    expect(container.textContent).toBe("A/local|C,A,B");
    expect(observed.some((o) => o.pending)).toBe(false);
  });

  it("re-syncs when the event stream reconnects", async () => {
    await act(async () => root.render(<SyncHarness routeProjectId="project-a" />));
    getProjects.mockResolvedValue([{ ...projects[0], name: "A2" }, projects[1], created]);

    await emit({ type: "stream:reconnected" });

    expect(container.textContent).toBe("A2/local|A2,B,C");
  });

  it("shows not-found once the open project was deleted elsewhere", async () => {
    await act(async () => root.render(<SyncHarness routeProjectId="project-a" />));
    getProjects.mockResolvedValue([projects[1]]);

    await emit({ type: "project:changed", projectId: "project-a", change: "deleted" });

    expect(container.textContent).toBe("not-found|B");
  });

  it("selects a routed project that only exists after the sync", async () => {
    await act(async () => root.render(<SyncHarness routeProjectId="project-c" />));
    expect(container.textContent).toBe("not-found|A,B");
    getProjects.mockResolvedValue([created, ...projects]);

    await emit({ type: "project:changed", projectId: "project-c", change: "created" });

    expect(container.textContent).toBe("C/local|C,A,B");
  });

  it("keeps the current list when a sync fails", async () => {
    await act(async () => root.render(<SyncHarness routeProjectId="project-a" />));
    getProjects.mockRejectedValueOnce(new Error("Failed to fetch"));

    await emit({ type: "stream:reconnected" });

    expect(container.textContent).toBe("A/local|A,B");
  });

  it("does not overwrite an optimistic toggle still in flight", async () => {
    await act(async () => root.render(<SyncHarness routeProjectId="project-a" />));
    const put = deferred<Project>();
    updateProjectApi.mockReturnValueOnce(put.promise);
    let pending!: Promise<Project>;
    act(() => { pending = updateProjectHandle("project-a", { executorMode: "srv-1" as Project["executor_mode"] }); });

    // The server row read by the sync predates the toggle.
    await emit({ type: "stream:reconnected" });
    expect(container.textContent).toBe("A/srv-1|A,B");

    await act(async () => {
      put.resolve({ ...projects[0], executor_mode: "srv-1" } as Project);
      await pending;
    });
    expect(container.textContent).toBe("A/srv-1|A,B");
  });

  it("refetches once more when a change lands during an in-flight sync", async () => {
    await act(async () => root.render(<SyncHarness routeProjectId="project-a" />));
    const stale = deferred<Project[]>();
    getProjects.mockReturnValueOnce(stale.promise);
    getProjects.mockResolvedValue([created, ...projects]);

    await emit({ type: "stream:reconnected" });
    await emit({ type: "project:changed", projectId: "project-c", change: "created" });
    await act(async () => { stale.resolve(projects); });

    // Initial load + the stale read + exactly one trailing read.
    expect(getProjects).toHaveBeenCalledTimes(3);
    expect(container.textContent).toBe("A/local|C,A,B");
  });
  // The read in flight when the network dropped fails after the reconnect has
  // already asked for another sync; that request must still be served.
  it("still runs the queued sync when the in-flight read fails", async () => {
    await act(async () => root.render(<SyncHarness routeProjectId="project-a" />));
    const doomed = deferred<Project[]>();
    getProjects.mockReturnValueOnce(doomed.promise);
    getProjects.mockResolvedValue([created, ...projects]);

    await emit({ type: "project:changed", projectId: "project-b", change: "updated" });
    let clicked!: Promise<Project[] | null>;
    await act(async () => {
      stream.listener?.({ type: "stream:reconnected" });
      clicked = handles.syncProjects();
    });
    await act(async () => { doomed.reject(new Error("Failed to fetch")); });

    expect(getProjects).toHaveBeenCalledTimes(3);
    expect((await clicked)?.map((p) => p.id)).toContain("project-c");
    expect(container.textContent).toBe("A/local|C,A,B");
  });

  it("does not let the slower initial load overwrite a sync that started after it", async () => {
    const initial = deferred<Project[]>();
    getProjects.mockReturnValueOnce(initial.promise);
    getProjects.mockResolvedValue([created, ...projects]);
    await act(async () => root.render(<SyncHarness routeProjectId="project-a" />));

    await emit({ type: "project:changed", projectId: "project-c", change: "created" });
    expect(container.textContent).toBe("A/local|C,A,B");

    await act(async () => { initial.resolve(projects); });
    expect(container.textContent).toBe("A/local|C,A,B");
    expect(observed.at(-1)).toEqual({ projectId: "project-a", pending: false, notFound: false });
  });

  // project:changed fires when the row is created, before the create dialog
  // has linked its machines; the dialog selects the project itself when done.
  it("does not auto-select a project that appears on a page with none", async () => {
    getProjects.mockResolvedValue([]);
    await act(async () => root.render(<SyncHarness routeProjectId={null} />));
    getProjects.mockResolvedValue([created]);

    await emit({ type: "project:changed", projectId: "project-c", change: "created" });
    expect(container.textContent).toBe("none|C");

    act(() => handles.addProject(created));
    expect(container.textContent).toBe("C/local|C");
  });

  it("reads not-found when the project switched to in-page is deleted elsewhere", async () => {
    await act(async () => root.render(<SyncHarness routeProjectId="project-a" />));
    act(() => handles.selectProject(projects[1]));
    getProjects.mockResolvedValue([projects[0]]);

    await emit({ type: "project:changed", projectId: "project-b", change: "deleted" });
    expect(container.textContent).toBe("not-found|A");

    // A later sync must not quietly open the project the stale route id names.
    await emit({ type: "stream:reconnected" });
    expect(container.textContent).toBe("not-found|A");
  });

  it("stops reading not-found once another project is selected", async () => {
    await act(async () => root.render(<SyncHarness routeProjectId="project-a" />));
    getProjects.mockResolvedValue([projects[1]]);
    await emit({ type: "project:changed", projectId: "project-a", change: "deleted" });
    expect(container.textContent).toBe("not-found|B");

    act(() => handles.selectProject(projects[1]));

    expect(container.textContent).toBe("B/local|B");
    expect(observed.at(-1)).toEqual({ projectId: "project-b", pending: false, notFound: false });
  });
  // "Back to projects" with nothing left to fall back to: the page must return
  // to the empty welcome state instead of staying on "Project not found".
  it.each([null, "project-a"])("leaves not-found for the empty state after the last project was deleted (route %s)", async (routeProjectId) => {
    getProjects.mockResolvedValue([projects[0]]);
    await act(async () => root.render(<SyncHarness routeProjectId={routeProjectId} />));
    expect(container.textContent).toBe("A/local|A");
    getProjects.mockResolvedValue([]);
    await emit({ type: "project:changed", projectId: "project-a", change: "deleted" });
    expect(container.textContent).toBe("not-found|");

    // What the button does: no fallback project, so the URL goes to the root.
    await act(async () => { handles.dismissProjectRemoved(); });
    await act(async () => root.render(<SyncHarness routeProjectId={null} />));

    expect(container.textContent).toBe("none|");
    await emit({ type: "stream:reconnected" });
    expect(container.textContent).toBe("none|");
  });
});
