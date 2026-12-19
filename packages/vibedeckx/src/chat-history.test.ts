import { describe, expect, it } from "vitest";
import type { ModelMessage } from "ai";
import type { AgentMessage } from "./agent-types.js";
import { capToolResults, endedTurnHistory, fitTurnBudget, summaryBatch, summaryMessage, textHistory } from "./chat-history.js";

const toolMessage = (value: unknown, type: "json" | "text" = "json"): ModelMessage => ({
  role: "tool",
  content: [{ type: "tool-result", toolCallId: "c1", toolName: "getExecutorStatus", output: { type, value } as never }],
});
const outputOf = (message: ModelMessage) => (message.content as Array<{ output: { type: string; value: unknown } }>)[0].output;

describe("textHistory", () => {
  const entries: AgentMessage[] = [
    { type: "user", content: "hi", timestamp: 0 },
    { type: "tool_use", tool: "x", input: {}, timestamp: 0 },
    { type: "assistant", content: "hello", timestamp: 0 },
    { type: "turn_end", timestamp: 0 },
    { type: "user", content: "again", timestamp: 0 },
  ];

  it("keeps only the words of the range", () => {
    expect(textHistory(entries, 0, 4)).toEqual([{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }]);
    expect(textHistory(entries, 3, 99)).toEqual([{ role: "user", content: "again" }]);
  });

  it("renders a range as a transcript for the summarizer", () => {
    expect(summaryBatch(entries, 0, 5)).toEqual({ text: "User: hi\n\nAssistant: hello\n\nUser: again", end: 5 });
  });

  it("frames the summary as earlier conversation", () => {
    expect(summaryMessage("built the login page")).toMatchObject({ role: "user", content: expect.stringContaining("[Earlier conversation, summarized]\nbuilt the login page") });
  });
});

describe("endedTurnHistory", () => {
  const t = 0;
  it("keeps each answered tool call with its result, between the words", () => {
    const entries: AgentMessage[] = [
      { type: "user", content: "run commit then push", timestamp: t },
      { type: "assistant", content: "Starting 'Git commit'.", timestamp: t },
      { type: "tool_use", tool: "runExecutor", input: { executorName: "Git commit" }, toolUseId: "c1", timestamp: t },
      { type: "tool_result", tool: "runExecutor", output: '{"success":true}', toolUseId: "c1", timestamp: t },
      { type: "user", content: "[Executor Event: Process Finished] Git commit", timestamp: t },
      { type: "assistant", content: "Now 'Push to remote'.", timestamp: t },
      { type: "tool_use", tool: "runExecutor", input: { executorName: "Push to remote" }, toolUseId: "c2", timestamp: t },
      { type: "tool_result", tool: "runExecutor", output: "x".repeat(1000), toolUseId: "c2", timestamp: t },
      { type: "assistant", content: "Done.", timestamp: t },
      { type: "turn_end", timestamp: t },
    ];
    const messages = endedTurnHistory(entries, 0, entries.length);
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "tool", "user", "assistant", "tool", "assistant"]);
    expect(messages[1].content).toEqual([
      { type: "text", text: "Starting 'Git commit'." },
      { type: "tool-call", toolCallId: "c1", toolName: "runExecutor", input: { executorName: "Git commit" } },
    ]);
    expect(outputOf(messages[2])).toEqual({ type: "text", value: '{"success":true}' });
    expect(String(outputOf(messages[5]).value)).toMatch(/^x{400}…\(truncated\)$/);
    expect(messages[6]).toEqual({ role: "assistant", content: "Done." });
  });

  it("leaves out a call that has no result, and a result whose call is not in the range", () => {
    const entries: AgentMessage[] = [
      { type: "tool_result", tool: "runExecutor", output: "orphan", toolUseId: "c0", timestamp: t },
      { type: "user", content: "go", timestamp: t },
      { type: "assistant", content: "Asking first.", timestamp: t },
      { type: "tool_use", tool: "setPlan", input: {}, toolUseId: "c1", timestamp: t },
      { type: "tool_use", tool: "runExecutor", input: {}, timestamp: t },
    ];
    expect(endedTurnHistory(entries, 0, entries.length)).toEqual([
      { role: "user", content: "go" },
      { role: "assistant", content: "Asking first." },
    ]);
  });

  it("never sends a call whose result comes only after another message", () => {
    const entries: AgentMessage[] = [
      { type: "user", content: "go", timestamp: t },
      { type: "tool_use", tool: "runExecutor", input: {}, toolUseId: "c1", timestamp: t },
      { type: "user", content: "[event]", timestamp: t },
      { type: "tool_result", tool: "runExecutor", output: "late", toolUseId: "c1", timestamp: t },
    ];
    expect(endedTurnHistory(entries, 0, entries.length)).toEqual([{ role: "user", content: "go" }, { role: "user", content: "[event]" }]);
  });

  it("cuts long strings in an input but keeps every field", () => {
    const input = { stepId: "s1", message: "p".repeat(2000), steps: [{ id: "a", title: "t" }], dispatch: true };
    const entries: AgentMessage[] = [
      { type: "tool_use", tool: "sendToAgentSession", input, toolUseId: "c1", timestamp: t },
      { type: "tool_result", tool: "sendToAgentSession", output: "ok", toolUseId: "c1", timestamp: t },
    ];
    const [assistant] = endedTurnHistory(entries, 0, entries.length);
    expect((assistant.content as Array<{ input?: unknown }>)[0].input).toEqual({
      stepId: "s1", message: `${"p".repeat(300)}…(truncated)`, steps: [{ id: "a", title: "t" }], dispatch: true,
    });
  });

  const call = (id: string, step?: string): AgentMessage => ({ type: "tool_use", tool: "runExecutor", input: { executorName: id }, toolUseId: id, timestamp: t, step });
  const result = (id: string): AgentMessage => ({ type: "tool_result", tool: "runExecutor", output: `ok ${id}`, toolUseId: id, timestamp: t });
  const ids = (message: ModelMessage) => (message.content as Array<{ toolCallId: string }>).map((part) => part.toolCallId);

  it("keeps parallel calls of one step together when their results interleave", () => {
    const messages = endedTurnHistory([call("A", "0.1"), call("B", "0.1"), result("A"), call("C", "0.1"), result("B"), result("C")], 0, 6);
    expect(messages.map((message) => message.role)).toEqual(["assistant", "tool"]);
    expect(ids(messages[0])).toEqual(["A", "B", "C"]);
    expect(ids(messages[1])).toEqual(["A", "B", "C"]);
  });

  it("keeps calls of successive steps apart", () => {
    for (const [first, second] of [["0.1", "0.2"], [undefined, undefined]]) {
      const messages = endedTurnHistory([call("A", first), result("A"), call("B", second), result("B")], 0, 4);
      expect(messages.map((message) => message.role)).toEqual(["assistant", "tool", "assistant", "tool"]);
      expect(ids(messages[0])).toEqual(["A"]);
      expect(ids(messages[2])).toEqual(["B"]);
    }
  });
});

describe("capToolResults", () => {
  it("cuts a long tool result and leaves short ones and other messages alone", () => {
    const short = toolMessage({ ok: true });
    const long = toolMessage({ log: "y".repeat(10_000) });
    const assistant: ModelMessage = { role: "assistant", content: "done" };
    const [a, b, c] = capToolResults([short, long, assistant], 100);
    expect(a).toBe(short);
    expect(c).toBe(assistant);
    expect(outputOf(b)).toMatchObject({ type: "text" });
    expect(String(outputOf(b).value)).toHaveLength(100 + "…(truncated)".length);
  });
});

describe("fitTurnBudget", () => {
  it("drops the oldest tool outputs first until the turn fits", () => {
    const messages = [toolMessage("a".repeat(500), "text"), toolMessage("b".repeat(500), "text"), toolMessage("c".repeat(500), "text")];
    fitTurnBudget(messages, 1_200);
    expect(String(outputOf(messages[0]).value)).toMatch(/^\(output dropped/);
    expect(outputOf(messages[2]).value).toBe("c".repeat(500));
  });

  it("leaves a turn within budget untouched", () => {
    const messages = [toolMessage({ ok: true })];
    const before = JSON.stringify(messages);
    fitTurnBudget(messages, 10_000);
    expect(JSON.stringify(messages)).toBe(before);
  });
});

describe("summaryBatch", () => {
  const say = (content: string, type: "user" | "assistant" = "user"): AgentMessage => ({ type, content, timestamp: 0 });

  it("hands over the oldest entries first and stops before the batch overflows, skipping nothing", () => {
    const entries = [say("Never touch the payments module."), say("a".repeat(40_000), "assistant"), say("b".repeat(40_000)), say("c".repeat(100))];
    const first = summaryBatch(entries, 0, 4, 60_000);
    expect(first.text.startsWith("User: Never touch the payments module.")).toBe(true);
    expect(first.end).toBe(2);
    const second = summaryBatch(entries, first.end, 4, 60_000);
    expect(second.text).toContain("b".repeat(100));
    expect(second.text).toContain("c".repeat(100));
    expect(second.end).toBe(4);
  });

  it("an entry too long for one batch keeps its head and tail", () => {
    const entries = [say(`Goal: ship the login page. ${"x".repeat(100_000)} Done when tests pass.`)];
    const batch = summaryBatch(entries, 0, 1, 1_000);
    expect(batch.end).toBe(1);
    expect(batch.text.length).toBeLessThan(1_100);
    expect(batch.text).toContain("Goal: ship the login page.");
    expect(batch.text).toContain("Done when tests pass.");
    expect(batch.text).toContain("(middle omitted)");
  });
});

