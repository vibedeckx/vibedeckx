// @vitest-environment jsdom
// When a message could go to several sessions of the workspace, the user picks
// one on this card; the pick — not a guess — is what the approval carries.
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

const input = {
  message: "Run the tests again",
  candidates: [
    { sessionId: "s-a", title: "Fix login redirect", status: "running", processAlive: true, lastActiveAt: null },
    { sessionId: "s-b", title: null, status: "stopped", processAlive: true, lastActiveAt: null },
  ],
};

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
      <ToolApprovalCard sessionId="chat" approvalId="a1" tool="sendToAgentSession" input={props.input ?? input} resolved={props.resolved} />,
    );
  });
}
const options = () => [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(label))!;

describe("ToolApprovalCard session choice", () => {
  it("lists the candidates and sends nothing until one is picked", async () => {
    renderCard();
    expect(container.textContent).toContain("Choose the session to send to");
    expect(options().map((o) => o.textContent)).toEqual(["Fix login redirectRunning", "Untitled sessionIdle"]);
    expect(button("Send to this session").disabled).toBe(true);

    act(() => options()[1].click());
    expect(options()[1].getAttribute("aria-checked")).toBe("true");
    await act(async () => { button("Send to this session").click(); });
    expect(chatToolApproval).toHaveBeenCalledWith("chat", "a1", true, { sessionId: "s-b" });
  });

  it("can be declined without picking", async () => {
    renderCard();
    await act(async () => { button("Deny").click(); });
    expect(chatToolApproval).toHaveBeenCalledWith("chat", "a1", false);
  });

  it("once approved shows only the session that was chosen", () => {
    renderCard({ input: { ...input, chosenSessionId: "s-a" }, resolved: "approved" });
    expect(options().map((o) => o.textContent)).toEqual(["Fix login redirectRunning"]);
    expect(options()[0].disabled).toBe(true);
  });

  it("is an ordinary approval when the call has one target", () => {
    renderCard({ input: { message: "go" } });
    expect(options()).toEqual([]);
    expect(button("Approve").disabled).toBe(false);
  });
});
