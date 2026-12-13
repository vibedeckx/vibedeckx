// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ searchSessionContent: vi.fn() }));

import { searchSessionContent, type ContentSearchResponse } from "@/lib/api";
import { ContentSearchDialog, excerptLine, incompleteSummary } from "./content-search-dialog";

const searchMock = vi.mocked(searchSessionContent);

const session = (id: string, entries: number[]) => ({
  id, projectId: "p1", projectName: "Proj", targetId: "m1", branch: "dev", title: `About ${id}`,
  status: "stopped", agentType: "claude-code", lastActiveAt: Date.now(), hitCount: entries.length,
  matches: entries.map((entryIndex) => ({ entryIndex, kind: "Bash", excerpt: `ran YL_410_1 at ${entryIndex}` })),
});
const reply = (over: Partial<ContentSearchResponse> = {}): ContentSearchResponse => ({
  sessions: [session("s1", [951, 24]), session("s2", [7])], truncated: false, incomplete: [], ...over,
});

let root: Root;
let container: HTMLDivElement;
const onOpenMatch = vi.fn();

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  searchMock.mockReset();
  onOpenMatch.mockReset();
  Element.prototype.scrollIntoView = () => {};
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
});

async function open(props: { projectId?: string | null; initialQuery?: string; nonce?: number } = {}) {
  await act(async () => {
    root.render(
      <ContentSearchDialog
        open
        onOpenChange={vi.fn()}
        projectId={props.projectId === undefined ? "p1" : props.projectId}
        initialQuery={props.initialQuery ?? ""}
        openNonce={props.nonce ?? 1}
        onOpenMatch={onOpenMatch}
      />,
    );
  });
}

const input = () => document.querySelector<HTMLInputElement>("input[aria-label='Search session content']")!;
async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), value);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function key(name: string) {
  await act(async () => {
    input().dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));
  });
}

describe("ContentSearchDialog", () => {
  it("searches on Enter only, in the current project, then ↑↓ + Enter opens an excerpt", async () => {
    searchMock.mockResolvedValue(reply());
    await open();
    await type("YL_410_1");
    expect(searchMock).not.toHaveBeenCalled();
    await key("Enter");
    expect(searchMock).toHaveBeenCalledWith({ query: "YL_410_1", scope: "project", projectId: "p1" }, expect.anything());
    expect(document.querySelectorAll("mark").length).toBeGreaterThan(0);
    // The kind shows as the conversation's icon, labelled for hover / readers.
    const icon = document.querySelector("[data-match-kind='Bash']");
    expect(icon?.getAttribute("title")).toBe("Bash");
    expect(icon?.querySelector("svg")).not.toBeNull();
    await key("ArrowDown");
    await key("Enter");
    expect(onOpenMatch).toHaveBeenCalledWith(expect.objectContaining({
      query: "YL_410_1",
      match: expect.objectContaining({ entryIndex: 24 }),
      session: expect.objectContaining({ id: "s1", targetId: "m1" }),
    }));
  });

  it("searches the Cmd+K term at once and re-searches when the scope changes", async () => {
    searchMock.mockResolvedValue(reply());
    await open({ initialQuery: "YL_410_1" });
    expect(searchMock).toHaveBeenCalledTimes(1);
    const all = [...document.querySelectorAll<HTMLButtonElement>("[role='radio']")].find((b) => b.textContent === "All projects")!;
    await act(async () => { all.click(); });
    expect(searchMock).toHaveBeenCalledTimes(2);
    expect(searchMock.mock.calls[1][0]).toEqual({ query: "YL_410_1", scope: "all" });
    // Project names appear in group headers for all-projects results.
    expect(document.body.textContent).toContain("Proj · dev");
  });

  it("shows searching, then no-results and errors distinctly, and aborts a superseded search", async () => {
    let resolveFirst!: (value: ContentSearchResponse) => void;
    const signals: AbortSignal[] = [];
    searchMock.mockImplementationOnce((_body, opts) => {
      signals.push(opts!.signal!);
      return new Promise((resolve) => { resolveFirst = resolve; });
    });
    await open();
    await type("first");
    await key("Enter");
    expect(document.querySelector("[data-searching]")).not.toBeNull();
    searchMock.mockResolvedValueOnce(reply({ sessions: [] }));
    await type("second");
    await key("Enter");
    expect(signals[0].aborted).toBe(true);
    await act(async () => resolveFirst(reply()));
    expect(document.body.textContent).toContain("No sessions mention");
    searchMock.mockRejectedValueOnce(new Error("boom"));
    await type("third");
    await key("Enter");
    expect(document.body.textContent).toContain("Search failed.");
    expect(document.body.textContent).not.toContain("No sessions mention");
  });

  it("explains partial results in one line", async () => {
    searchMock.mockResolvedValue(reply({
      incomplete: [
        { projectId: "p2", projectName: "Other", machineName: "worker3", reason: "worker too old" },
        { projectId: "p3", projectName: "Slow", machineName: "w", reason: "timed out" },
      ],
    }));
    await open({ initialQuery: "x" });
    expect(document.querySelector("[data-incomplete]")?.textContent).toContain("worker3 needs a newer worker");
    expect(document.querySelector("[data-incomplete]")?.textContent).toContain("Slow not fully searched");
  });
});

describe("ContentSearchDialog keyboard focus", () => {
  it("Enter on a focused result opens that result, and on a scope button switches scope", async () => {
    searchMock.mockResolvedValue(reply());
    await open({ initialQuery: "YL_410_1" });
    const options = [...document.querySelectorAll<HTMLButtonElement>("[role='option']")];
    expect(options).toHaveLength(3);
    // Focus the second result (keyboard Tab); Enter activates the button itself.
    options[1].focus();
    await act(async () => {
      options[1].dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      options[1].click(); // the browser's native Enter activation of a focused button
    });
    expect(onOpenMatch).toHaveBeenCalledTimes(1);
    expect(onOpenMatch.mock.calls[0][0].match.entryIndex).toBe(24);

    onOpenMatch.mockClear();
    const all = [...document.querySelectorAll<HTMLButtonElement>("[role='radio']")].find((b) => b.textContent === "All projects")!;
    all.focus();
    await act(async () => {
      all.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      all.click();
    });
    expect(onOpenMatch).not.toHaveBeenCalled();
    expect(searchMock.mock.calls.at(-1)![0]).toEqual({ query: "YL_410_1", scope: "all" });
  });
});

describe("ContentSearchDialog backdrop", () => {
  const overlayClass = () => document.querySelector("[data-slot='dialog-overlay']")?.className ?? "";

  it("appears at full strength when handed over from Cmd+K, and fades in otherwise", async () => {
    await act(async () => {
      root.render(
        <ContentSearchDialog open onOpenChange={vi.fn()} projectId="p1" openNonce={1} continueBackdrop onOpenMatch={onOpenMatch} />,
      );
    });
    expect(overlayClass()).toContain("data-[state=open]:animate-none!");
    await act(async () => {
      root.render(
        <ContentSearchDialog open onOpenChange={vi.fn()} projectId="p1" openNonce={2} onOpenMatch={onOpenMatch} />,
      );
    });
    expect(overlayClass()).not.toContain("animate-none");
  });
});

describe("incompleteSummary", () => {
  it("is null when complete and counts many projects", () => {
    expect(incompleteSummary([])).toBeNull();
    const many = ["a", "b", "c"].map((name) => ({ projectId: name, projectName: name, machineName: "m", reason: "not searched" as const }));
    expect(incompleteSummary(many)).toBe("Partial results: 3 projects not fully searched (time limit).");
    expect(incompleteSummary([{ projectId: "p", projectName: "P", machineName: "box", reason: "offline" }]))
      .toBe("Partial results: box offline.");
  });
});

describe("excerptLine", () => {
  it("collapses line breaks into one line", () => {
    expect(excerptLine("\n  fx is signed in\n\n`fx status` reports:", "status")).toBe("fx is signed in `fx status` reports:");
  });

  it("starts shortly before a late hit so a one-line row shows it", () => {
    const excerpt = `${"word ".repeat(60)}the model here and more`;
    const line = excerptLine(excerpt, "MODEL");
    expect(line.startsWith("…")).toBe(true);
    const at = line.toLowerCase().indexOf("model");
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThanOrEqual(45);
    expect(line.endsWith("the model here and more")).toBe(true);
  });

  it("leaves an early hit alone", () => {
    expect(excerptLine("What model are you using?", "model")).toBe("What model are you using?");
  });
});

