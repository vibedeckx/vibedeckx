// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, ProjectRemote } from "@/lib/api";

const useProjectRemotes = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api", () => ({ api: {} }));
vi.mock("@/hooks/use-project-remotes", () => ({ useProjectRemotes }));
vi.mock("./remote-directory-browser", () => ({ RemoteDirectoryBrowser: () => null }));

import { ProjectSettingsForm } from "./project-settings-form";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const remoteOnly: Project = {
  id: "p1",
  name: "Project 1",
  is_remote: false,
  agent_mode: "server-1",
  executor_mode: "server-1",
  created_at: "2026-07-13T00:00:00Z",
};

const remotes: ProjectRemote[] = [{
  id: "remote-link-1",
  project_id: "p1",
  remote_server_id: "server-1",
  remote_path: "/repo-a",
  sort_order: 0,
  server_name: "Remote A",
}];

let root: Root | null = null;
let container: HTMLElement | null = null;

function render(project: Project) {
  act(() => {
    root!.render(<ProjectSettingsForm project={project} onSave={vi.fn()} />);
  });
}

beforeEach(() => {
  useProjectRemotes.mockReturnValue({ remotes, loading: false, refresh: vi.fn() });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  container?.remove();
  container = null;
});

describe("ProjectSettingsForm has no local folder", () => {
  it("offers only machines, never a local folder", () => {
    render(remoteOnly);
    expect(container!.textContent).not.toContain("Local Folder");
    expect(container!.textContent).not.toContain("local checkout");
    expect(container!.textContent).toContain("Remote A");
  });

  it("does not bring the field back for a legacy project that still has a path", () => {
    // The server stopped running hub-local projects; an old row's path is inert.
    render({ ...remoteOnly, path: "/srv/legacy" } as Project);
    expect(container!.textContent).not.toContain("Local Folder");
  });
});
