// @vitest-environment jsdom
// Commander's createExecutor waits on this card: what the user confirms is
// what the fields read, so the fields — not the model's proposal — are sent.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ToolApprovalCard } from "./tool-approval-card";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const chatToolApproval = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => {}));
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  api: { chatToolApproval },
}));

const proposal = { name: "Test", command: "uv run pytest", executorType: "command", lifecycle: "oneshot", cwd: null, pty: true, preset: null };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  chatToolApproval.mockClear();
});

function renderCard(props: { input?: unknown; resolved?: "approved" | "denied" } = {}) {
  act(() => {
    root.render(
      <ToolApprovalCard sessionId="s1" approvalId="a1" tool="createExecutor" input={props.input ?? proposal} resolved={props.resolved} />,
    );
  });
}

const button = (label: RegExp) =>
  Array.from(container.querySelectorAll("button")).find((b) => label.test(b.textContent ?? "")) as HTMLButtonElement | undefined;

/** Type into a controlled field the way React notices. */
function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
  act(() => { element.dispatchEvent(new Event("input", { bubbles: true })); });
}

async function click(element: Element) {
  await act(async () => { (element as HTMLElement).click(); });
}

describe("executor proposal card", () => {
  it("confirms the proposal as the fields read, edits included", async () => {
    renderCard();
    type(container.querySelector("textarea")!, "uv run pytest -q");
    await click(container.querySelector('[role="checkbox"]')!);
    await click(button(/Create executor/)!);
    expect(chatToolApproval).toHaveBeenCalledWith("s1", "a1", true, {
      name: "Test", command: "uv run pytest -q", cwd: null, lifecycle: "service",
    });
  });

  it("declines without sending fields", async () => {
    renderCard();
    await click(button(/Don't create/)!);
    expect(chatToolApproval).toHaveBeenCalledWith("s1", "a1", false, undefined);
  });

  it("cannot confirm an executor with no command", () => {
    renderCard();
    type(container.querySelector("textarea")!, "   ");
    expect(button(/Create executor/)!.disabled).toBe(true);
  });

  it("shows why the hub refused the confirmation", async () => {
    chatToolApproval.mockRejectedValueOnce(new Error("An executor needs a name."));
    renderCard();
    await click(button(/Create executor/)!);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("An executor needs a name.");
  });

  it("offers no keeps-running option for an agent prompt", () => {
    renderCard({ input: { ...proposal, executorType: "prompt" } });
    expect(container.querySelector('[role="checkbox"]')).toBeNull();
  });

  it("shows a decided proposal read-only", () => {
    renderCard({ resolved: "approved", input: { ...proposal, lifecycle: "service", cwd: "api" } });
    expect(container.querySelector("button")).toBeNull();
    expect(container.querySelector("pre")?.textContent).toBe("uv run pytest");
    expect(container.textContent).toContain("in api · keeps running");
  });
});
