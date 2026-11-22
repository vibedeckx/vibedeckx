// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { SendBackQuote } from "@/lib/send-back-quote";
import {
  QUOTE_TTL_MS, capQuotes, readStoredQuotes, sendBackQuotesStorageKey, useSendBackQuotes,
  type SendBackQuotesStore,
} from "./use-send-back-quotes";

const quote = (key: string, over: Partial<SendBackQuote> = {}): SendBackQuote => ({
  key, targetSessionId: "A", agentName: "Codex", original: "answer", text: "answer",
  createdAt: Date.now(), ...over,
});

describe("useSendBackQuotes", () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: SendBackQuotesStore;

  // One component identity across workspace switches, like AgentConversation.
  function Probe({ projectId, branch }: { projectId: string; branch: string | null }) {
    latest = useSendBackQuotes(projectId, branch);
    return null;
  }
  const render = async (projectId: string, branch: string | null) => {
    await act(async () => root.render(<Probe projectId={projectId} branch={branch} />));
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    window.localStorage.clear();
  });

  it("survives a reload (remount), edits included", async () => {
    await render("p1", "feat");
    await act(async () => latest.update(() => [quote("B:3")]));
    await act(async () => latest.update((prev) => prev.map((q) => ({ ...q, text: "trimmed" }))));

    act(() => root.unmount());
    root = createRoot(container);
    await render("p1", "feat");
    expect(latest.quotes).toHaveLength(1);
    expect(latest.quotes[0].text).toBe("trimmed");
    expect(latest.quotes[0].original).toBe("answer");
  });

  it("keeps workspaces apart and swaps on switch", async () => {
    await render("p1", "feat");
    await act(async () => latest.update(() => [quote("B:3")]));
    await render("p1", null);
    expect(latest.quotes).toEqual([]);
    await render("p1", "feat");
    expect(latest.quotes.map((q) => q.key)).toEqual(["B:3"]);
  });

  it("writes to an explicit workspace slot without touching the one on screen", async () => {
    await render("p1", "feat");
    const featKey = latest.storageKey;
    await render("p1", "other");
    await act(async () => latest.update(() => [quote("B:9")], featKey));
    expect(latest.quotes).toEqual([]);
    await render("p1", "feat");
    expect(latest.quotes.map((q) => q.key)).toEqual(["B:9"]);
  });

  it("clears the slot once the last chip is gone", async () => {
    await render("p1", "feat");
    await act(async () => latest.update(() => [quote("B:3")]));
    await act(async () => latest.update(() => []));
    expect(window.localStorage.getItem(sendBackQuotesStorageKey("p1", "feat")!)).toBeNull();
  });
});

describe("send-back quote storage hygiene", () => {
  afterEach(() => window.localStorage.clear());

  it("drops expired chips and malformed entries on read", () => {
    const key = sendBackQuotesStorageKey("p1", null)!;
    const now = 10 * QUOTE_TTL_MS;
    window.localStorage.setItem(key, JSON.stringify([
      quote("fresh", { createdAt: now - 1000 }),
      quote("stale", { createdAt: now - QUOTE_TTL_MS - 1 }),
      { key: "broken" },
    ]));
    expect(readStoredQuotes(key, now).map((q) => q.key)).toEqual(["fresh"]);
  });

  it("tolerates corrupt JSON", () => {
    const key = sendBackQuotesStorageKey("p1", null)!;
    window.localStorage.setItem(key, "{not json");
    expect(readStoredQuotes(key)).toEqual([]);
  });

  it("caps size by dropping the oldest first", () => {
    const big = "x".repeat(400);
    const quotes = [
      quote("mid", { createdAt: 2, text: big, original: big }),
      quote("old", { createdAt: 1, text: big, original: big }),
      quote("new", { createdAt: 3, text: big, original: big }),
    ];
    const kept = capQuotes(quotes, JSON.stringify(quotes.slice(0, 2)).length);
    expect(kept.map((q) => q.key)).toEqual(["mid", "new"]);
  });
});
