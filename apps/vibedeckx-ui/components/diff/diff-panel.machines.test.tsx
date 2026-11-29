// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// What the panel asked the diff hook for, call by call: [commit, machineId].
const diffCalls = vi.hoisted(() => [] as Array<[string | null | undefined, string | null | undefined]>);

vi.mock("@/hooks/project-remotes-context", () => ({
  useProjectRemotesContext: () => ({
    remotes: [
      { remote_server_id: "srv-a", server_name: "machine-a" },
      { remote_server_id: "srv-b", server_name: "machine-b" },
    ],
    loaded: true,
  }),
}));

vi.mock("@/hooks/use-diff", async () => {
  const { useEffect } = await import("react");
  return {
    // Recorded in an effect: only renders React commits — the ones that would
    // fetch — count, not a render the panel discards while adjusting state.
    useDiff: (_p: string, _b: string, commit: string | null, _c: string | null, machineId: string | null) => {
      useEffect(() => { diffCalls.push([commit, machineId]); }, [commit, machineId]);
      return {
        diff: { files: [{ path: "README.md", status: "modified", hunks: [] }] },
        loading: false,
        error: null,
        refresh: vi.fn(),
      };
    },
  };
});

vi.mock("@/hooks/use-commits", () => ({
  useCommits: () => ({ commits: [], loading: false, refetch: vi.fn() }),
}));

vi.mock("./file-diff", () => ({ FileDiff: () => null }));

// Bare stand-ins for the two pickers: one button per choice.
vi.mock("./commit-selector", () => ({
  CommitSelector: ({ onSelectCommit }: { onSelectCommit: (c: string) => void }) => (
    <button data-testid="pick-commit" onClick={() => onSelectCommit("abc123")}>commit</button>
  ),
}));
vi.mock("@/components/ui/execution-mode-toggle", () => ({
  ExecutionModeToggle: ({ targets, onTargetChange }: { targets: { id: string }[]; onTargetChange: (id: string) => void }) => (
    <>
      {targets.map((t) => (
        <button key={t.id} data-testid={`machine-${t.id}`} onClick={() => onTargetChange(t.id)}>{t.id}</button>
      ))}
    </>
  ),
}));

import { DiffPanel } from "./diff-panel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  diffCalls.length = 0;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const click = (testId: string) =>
  act(() => {
    container.querySelector(`[data-testid="${testId}"]`)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });

const mergeButton = () =>
  Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("Merge"))!;

function render(onMergeRequest = vi.fn()) {
  act(() => {
    root.render(
      <DiffPanel projectId="p1" selectedBranch="dev" agentMachineId="srv-a" onMergeRequest={onMergeRequest} />,
    );
  });
}

describe("DiffPanel across machines", () => {
  it("names the machine it shows even before one is picked", () => {
    render();
    // Never machine-less: the server's current primary may not be what is shown.
    expect(diffCalls.length).toBeGreaterThan(0);
    expect(diffCalls.every(([, machine]) => machine === "srv-a")).toBe(true);
  });

  it("drops the picked commit when the diff moves to another machine", () => {
    render();
    click("pick-commit");
    expect(diffCalls.at(-1)).toEqual(["abc123", "srv-a"]);

    click("machine-srv-b");
    // The other machine is never asked for the first machine's commit.
    expect(diffCalls.at(-1)).toEqual([null, "srv-b"]);
    expect(diffCalls.some(([commit, machine]) => commit === "abc123" && machine === "srv-b")).toBe(false);
  });

  it("only offers Merge for the machine the agent runs on", () => {
    const onMerge = vi.fn();
    render(onMerge);
    expect(mergeButton().disabled).toBe(false);

    click("machine-srv-b");
    expect(mergeButton().disabled).toBe(true);
    expect(mergeButton().title).toContain("another machine");

    click("machine-srv-a");
    expect(mergeButton().disabled).toBe(false);
  });
});
