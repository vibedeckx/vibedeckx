// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/lib/api";

const getProjectDeleteSummary = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { getProjectDeleteSummary } };
});

import { ProjectDeleteBusyError } from "@/lib/api";
import { DeleteProjectSection } from "./delete-project-section";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project: Project = {
  id: "p1",
  name: "my-app",
  is_remote: true,
  agent_mode: "local",
  executor_mode: "local",
  created_at: "2026-07-13T00:00:00Z",
};

let root: Root | null = null;
let container: HTMLElement | null = null;
let onDelete: ReturnType<typeof vi.fn<(id: string) => Promise<void>>>;

const button = (text: string) =>
  Array.from(document.body.querySelectorAll("button")).filter((b) => b.textContent?.includes(text)).pop() as HTMLButtonElement;

function type(value: string) {
  const input = document.body.querySelector<HTMLInputElement>("#delete-project-confirm")!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(async () => {
  onDelete = vi.fn<(id: string) => Promise<void>>();
  getProjectDeleteSummary.mockReset().mockResolvedValue({ sessions: 12, tasks: 1, schedules: 0 });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<DeleteProjectSection project={project} onDelete={onDelete} />));
  await act(async () => button("Delete project").click());
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  container?.remove();
  container = null;
});

describe("DeleteProjectSection", () => {
  it("shows what the delete removes before confirming", () => {
    expect(getProjectDeleteSummary).toHaveBeenCalledWith("p1");
    const summary = document.body.querySelector("[data-testid=delete-project-summary]")!.textContent;
    expect(summary).toContain("12 sessions");
    expect(summary).toContain("1 task");
    expect(summary).toContain("0 schedules");
  });

  it("only deletes once the project name is typed", async () => {
    onDelete.mockResolvedValue(undefined);
    const confirm = () => button("Delete project");
    expect(confirm().disabled).toBe(true);
    type("my-ap");
    expect(confirm().disabled).toBe(true);
    type("my-app");
    expect(confirm().disabled).toBe(false);
    await act(async () => confirm().click());
    expect(onDelete).toHaveBeenCalledWith("p1");
    expect(document.body.querySelector("#delete-project-confirm")).toBeNull();
  });

  it("lists what is still running when the hub refuses", async () => {
    onDelete.mockRejectedValue(new ProjectDeleteBusyError({
      errorCode: "project-busy",
      error: "busy",
      sessions: [{ machine: "worker3", branch: "dev1", title: "Fix login" }],
      executors: [
        { machine: "worker3", kind: "schedule", id: "s1", name: "nightly", branch: null },
        { machine: "worker3", kind: "schedule", id: "s2", name: "hourly", branch: null },
        { machine: "worker3", kind: "executor", id: "e1", name: "dev server", branch: "feat" },
      ],
    }));
    type("my-app");
    await act(async () => button("Delete project").click());

    const text = document.body.textContent ?? "";
    expect(text).toContain("stop these first");
    expect(text).toContain('Session "Fix login" on worker3 (dev1)');
    expect(text).toContain('Scheduled run "nightly" on worker3');
    expect(text).toContain('Scheduled run "hourly" on worker3');
    expect(text).toContain('Executor "dev server" on worker3, feat');
    expect(button("Try again")).toBeTruthy();
  });
});
