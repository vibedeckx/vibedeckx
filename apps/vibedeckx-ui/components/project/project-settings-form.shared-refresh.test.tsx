// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, ProjectRemote } from "@/lib/api";

const setProjectRemotePrimary = vi.hoisted(() => vi.fn());
const useProjectRemotes = vi.hoisted(() => vi.fn());
const sharedRefresh = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api", () => ({
  api: { setProjectRemotePrimary },
}));
vi.mock("@/hooks/use-project-remotes", () => ({ useProjectRemotes }));
vi.mock("@/hooks/project-remotes-context", () => ({
  useOptionalProjectRemotesContext: () => ({ refresh: sharedRefresh }),
}));
vi.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ config: null, loading: false }) }));
vi.mock("./remote-directory-browser", () => ({ RemoteDirectoryBrowser: () => null }));

import { ProjectSettingsForm } from "./project-settings-form";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project: Project = {
  id: "p1",
  name: "Project 1",
  is_remote: true,
  agent_mode: "local",
  executor_mode: "local",
  created_at: "2026-07-13T00:00:00Z",
};

const remotes: ProjectRemote[] = [
  {
    id: "remote-link-1",
    project_id: "p1",
    remote_server_id: "server-1",
    remote_path: "/repo-a",
    sort_order: 0,
    server_name: "Remote A",
  },
  {
    id: "remote-link-2",
    project_id: "p1",
    remote_server_id: "server-2",
    remote_path: "/repo-b",
    sort_order: 1,
    server_name: "Remote B",
  },
];

let root: Root | null = null;
let container: HTMLElement | null = null;
let refreshRemotes: ReturnType<typeof vi.fn>;

function findButton(text: string): HTMLButtonElement {
  const button = Array.from(container!.querySelectorAll("button"))
    .find((element) => element.textContent?.includes(text));
  if (!button) throw new Error(`Button not found: ${text}`);
  return button;
}

beforeEach(() => {
  setProjectRemotePrimary.mockReset();
  sharedRefresh.mockReset().mockResolvedValue(undefined);
  refreshRemotes = vi.fn().mockResolvedValue(undefined);
  useProjectRemotes.mockReturnValue({ remotes, loading: false, refresh: refreshRemotes });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<ProjectSettingsForm project={project} onSave={vi.fn()} />);
  });
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  container?.remove();
  container = null;
});

// The workspace panels read the page-level shared remotes list; a link change
// made in Settings must refresh it too, or the agent's machine toggle misses a
// newly added remote until a page reload.
describe("ProjectSettingsForm shared remotes refresh", () => {
  it("refreshes the shared list after a successful link change", async () => {
    setProjectRemotePrimary.mockResolvedValue(undefined);

    await act(async () => {
      findButton("Set as Primary").click();
    });

    expect(refreshRemotes).toHaveBeenCalledTimes(1);
    expect(sharedRefresh).toHaveBeenCalledTimes(1);
  });

  it("does not hold the action open while the shared refresh is pending", async () => {
    setProjectRemotePrimary.mockResolvedValue(undefined);
    sharedRefresh.mockReturnValue(new Promise(() => {}));

    await act(async () => {
      findButton("Set as Primary").click();
    });

    expect(sharedRefresh).toHaveBeenCalledTimes(1);
    expect(findButton("Set as Primary").disabled).toBe(false);
  });

  it("does not refresh the shared list when the change fails", async () => {
    setProjectRemotePrimary.mockRejectedValue(new Error("promotion failed"));

    await act(async () => {
      findButton("Set as Primary").click();
    });

    expect(sharedRefresh).not.toHaveBeenCalled();
  });
});
