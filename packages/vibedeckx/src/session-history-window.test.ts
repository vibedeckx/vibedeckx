import { describe, expect, it } from "vitest";
import type { AgentMessage } from "./agent-types.js";
import { buildHistoryWindow, historyHead } from "./session-history-window.js";

const user = (content: string): AgentMessage => ({ type: "user", content, timestamp: 1 });
const assistant = (content: string): AgentMessage => ({ type: "assistant", content, timestamp: 1 });
const end = (): AgentMessage => ({ type: "turn_end", timestamp: 1, outcome: "completed" });

describe("session history windows", () => {
  it("reports the persisted head in the current epoch", () => {
    const entries: AgentMessage[] = [user("a"), assistant("b"), end(), assistant("active")];
    expect(historyHead(entries, 7)).toEqual({
      historyEpoch: 7,
      latestEntryIndex: 3,
      lastTurnEndEntryIndex: 2,
    });
  });

  it("returns a dense bounded tail and keeps absolute entry indices", () => {
    const entries: AgentMessage[] = [];
    for (let turn = 0; turn < 8; turn++) entries.push(user(`u${turn}`), assistant(`a${turn}`), end());
    entries.push(assistant("active"));
    const window = buildHistoryWindow(entries, 2, { turns: 3 });
    expect(window.entries[0].entryIndex).toBe(12);
    expect(window.entries.at(-1)).toMatchObject({ entryIndex: 24, message: { content: "active" } });
    expect(window.hasMore).toBe(true);
    expect(window.previousCursor).toBe(12);
  });

  it("includes extra boundary context so a queued user stays with later output", () => {
    const entries: AgentMessage[] = [
      user("first"), assistant("first result"), end(),
      user("second"), assistant("second result"), user("queued third"), end(),
      assistant("third result"), end(),
    ];
    const tail = buildHistoryWindow(entries, 0, { turns: 1 });
    expect(tail.entries).toContainEqual({ entryIndex: 5, message: entries[5] });
    expect(tail.entries).toContainEqual({ entryIndex: 7, message: entries[7] });
  });

  describe("from", () => {
    const entries: AgentMessage[] = [];
    // turn k occupies indices 3k..3k+2 (user, assistant, turn_end)
    for (let turn = 0; turn < 8; turn++) entries.push(user(`u${turn}`), assistant(`a${turn}`), end());
    entries.push(assistant("active"));

    it("starts at the beginning of the turn containing the target and runs to the end", () => {
      const window = buildHistoryWindow(entries, 3, { from: 10, turns: 1 });
      expect(window.entries[0].entryIndex).toBe(9);
      expect(window.entries.at(-1)?.entryIndex).toBe(24);
      expect(window.entries.map((entry) => entry.entryIndex)).toEqual(
        Array.from({ length: 16 }, (_, offset) => 9 + offset),
      );
      expect(window.hasMore).toBe(true);
      expect(window.previousCursor).toBe(9);
      expect(window.historyEpoch).toBe(3);
    });

    it("starts at 0 when the target precedes the first turn_end", () => {
      const window = buildHistoryWindow(entries, 0, { from: 1 });
      expect(window.entries[0].entryIndex).toBe(0);
      expect(window.hasMore).toBe(false);
      expect(window.previousCursor).toBeNull();
    });

    it("stops before `before` so it fills exactly the gap", () => {
      const window = buildHistoryWindow(entries, 0, { from: 4, before: 15 });
      expect(window.entries[0].entryIndex).toBe(3);
      expect(window.entries.at(-1)?.entryIndex).toBe(14);
      expect(window.hasMore).toBe(true);
      expect(window.previousCursor).toBe(3);
    });

    it("a target that is itself a turn_end stays in its own turn", () => {
      const window = buildHistoryWindow(entries, 0, { from: 5, before: 9 });
      expect(window.entries.map((entry) => entry.entryIndex)).toEqual([3, 4, 5, 6, 7, 8]);
    });

    it("skips holes but keeps absolute indices", () => {
      const sparse: Array<AgentMessage | undefined> = [user("a"), undefined, assistant("b"), end(), user("c")];
      const window = buildHistoryWindow(sparse, 0, { from: 2 });
      expect(window.entries.map((entry) => entry.entryIndex)).toEqual([0, 2, 3, 4]);
    });
  });
});
