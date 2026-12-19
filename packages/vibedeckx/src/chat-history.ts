/**
 * What the Main Chat commander is shown of its conversation (design §11).
 *
 * - The open turn is sent in full: every stream's assistant messages, tool
 *   calls and tool results, so a later stream of the same turn sees what the
 *   earlier ones found out.
 * - Ended turns are sent as their words plus each tool call with a short form
 *   of its result (endedTurnHistory), so it stays visible that the steps were
 *   run by calls, not by narrating them.
 * - Once more than KEEP_RECENT_TURNS have ended, the older ones are folded
 *   into one rolling summary, so a long conversation keeps going without a
 *   Clear.
 */
import type { ModelMessage } from "ai";
import type { AgentMessage } from "./agent-types.js";

/** Ended turns kept as text before they are folded into the summary. */
export const KEEP_RECENT_TURNS = 3;

/** One tool result in the open turn is cut down to this. */
export const MAX_TOOL_RESULT_CHARS = 8_000;

/** The open turn's messages are kept under this, dropping the oldest tool outputs first. */
export const MAX_TURN_CHARS = 120_000;

/** Ended-turn text handed to the summarizer in one call; longer backlogs go in several batches. */
export const MAX_SUMMARY_INPUT_CHARS = 60_000;

const DROPPED_OUTPUT = "(output dropped to keep the conversation within its context budget; call the tool again if you need it)";

/** The user/assistant words of entries [from, to). */
export function textHistory(entries: readonly AgentMessage[], from: number, to: number): ModelMessage[] {
  const messages: ModelMessage[] = [];
  for (let i = Math.max(0, from); i < Math.min(to, entries.length); i++) {
    const entry = entries[i];
    if (!entry || (entry.type !== "user" && entry.type !== "assistant")) continue;
    const content = typeof entry.content === "string"
      ? entry.content
      : entry.content.filter((part) => part.type === "text").map((part) => (part as { text: string }).text).join("\n");
    messages.push({ role: entry.type, content });
  }
  return messages;
}

/** A string inside an ended turn's tool input is cut down to this; the input keeps its shape. */
export const MAX_ENDED_TOOL_INPUT_STRING_CHARS = 300;

/** An ended turn's tool result is cut down to this. */
export const MAX_ENDED_TOOL_RESULT_CHARS = 400;

/**
 * Every field kept and only long strings cut: a past call still reads as one
 * the schema accepts (required fields, arrays and all), so it is no wrong example.
 */
function compactInput(input: unknown): unknown {
  if (typeof input === "string") {
    return input.length > MAX_ENDED_TOOL_INPUT_STRING_CHARS ? `${input.slice(0, MAX_ENDED_TOOL_INPUT_STRING_CHARS)}…(truncated)` : input;
  }
  if (Array.isArray(input)) return input.map(compactInput);
  if (input && typeof input === "object") {
    return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, compactInput(value)]));
  }
  return input ?? {};
}

/**
 * Entries [from, to) of ended turns as the model is shown them: the words,
 * and each tool call with a short form of its result. Without the calls an
 * ended turn reads as if narrating a step ("Starting 'Git commit'.") had run
 * it, and the model goes on to imitate that. A call without a recorded result
 * (refused approval, aborted stream) is left out: a call must be answered.
 */
export function endedTurnHistory(entries: readonly AgentMessage[], from: number, to: number): ModelMessage[] {
  const end = Math.min(to, entries.length);
  const answered = new Set<string>();
  for (let i = Math.max(0, from); i < end; i++) {
    const entry = entries[i];
    if (entry?.type === "tool_result" && entry.toolUseId) answered.add(entry.toolUseId);
  }
  const messages: ModelMessage[] = [];
  type AssistantPart = { type: "text"; text: string } | { type: "tool-call"; toolCallId: string; toolName: string; input: unknown };
  type ResultPart = { type: "tool-result"; toolCallId: string; toolName: string; output: { type: "text"; value: string } };
  let assistant: AssistantPart[] = [];
  let results: ResultPart[] = [];
  const called = new Set<string>();
  const stepOf = new Map<string, string | undefined>();
  const flush = () => {
    // Pair strictly within the step: a call goes out only with its result, and a result only with its call.
    const resultIds = new Set(results.map((part) => part.toolCallId));
    assistant = assistant.filter((part) => part.type === "text" || resultIds.has(part.toolCallId));
    const callIds = new Set(assistant.flatMap((part) => part.type === "tool-call" ? [part.toolCallId] : []));
    results = results.filter((part) => callIds.has(part.toolCallId));
    if (assistant.length > 0) {
      const onlyText = assistant.every((part) => part.type === "text");
      messages.push({
        role: "assistant",
        content: onlyText ? assistant.map((part) => (part as { text: string }).text).join("\n") : assistant,
      } as ModelMessage);
    }
    if (results.length > 0) messages.push({ role: "tool", content: results } as ModelMessage);
    assistant = [];
    results = [];
  };
  for (let i = Math.max(0, from); i < end; i++) {
    const entry = entries[i];
    if (!entry) continue;
    if (entry.type === "user") {
      flush();
      const content = typeof entry.content === "string"
        ? entry.content
        : entry.content.filter((part) => part.type === "text").map((part) => (part as { text: string }).text).join("\n");
      messages.push({ role: "user", content });
    } else if (entry.type === "assistant") {
      // Words after results start the next step.
      if (results.length > 0) flush();
      const text = String(entry.content);
      if (text) assistant.push({ type: "text", text });
    } else if (entry.type === "tool_use") {
      if (!entry.toolUseId || !answered.has(entry.toolUseId)) continue;
      // A call of another model step starts a new step; calls of the same step stay
      // together even when their results interleave. Unmarked calls: results end the step.
      const lastCall = [...assistant].reverse().find((part) => part.type === "tool-call");
      const sameStep = entry.step !== undefined && lastCall !== undefined && stepOf.get(lastCall.toolCallId) === entry.step;
      if (results.length > 0 && !sameStep) flush();
      stepOf.set(entry.toolUseId, entry.step);
      called.add(entry.toolUseId);
      assistant.push({ type: "tool-call", toolCallId: entry.toolUseId, toolName: entry.tool, input: compactInput(entry.input) });
    } else if (entry.type === "tool_result") {
      if (!entry.toolUseId || !called.has(entry.toolUseId)) continue;
      const value = entry.output.length > MAX_ENDED_TOOL_RESULT_CHARS
        ? `${entry.output.slice(0, MAX_ENDED_TOOL_RESULT_CHARS)}…(truncated)` : entry.output;
      results.push({ type: "tool-result", toolCallId: entry.toolUseId, toolName: entry.tool, output: { type: "text", value } });
    }
  }
  flush();
  return messages;
}

/**
 * The next piece of entries [from, to) for the summarizer, oldest first: as
 * many whole entries as fit in `max`, and `end`, the index the summary may
 * advance to once this text has been folded in. Nothing is skipped: what does
 * not fit waits for the next batch. A single entry longer than `max` keeps its
 * head and tail (the head is where goals and constraints usually are) and
 * loses only its middle.
 */
export function summaryBatch(
  entries: readonly AgentMessage[], from: number, to: number, max = MAX_SUMMARY_INPUT_CHARS,
): { text: string; end: number } {
  const parts: string[] = [];
  let size = 0;
  let end = from;
  for (let i = Math.max(0, from); i < Math.min(to, entries.length); i++) {
    const [message] = textHistory(entries, i, i + 1);
    if (message) {
      let line = `${message.role === "user" ? "User" : "Assistant"}: ${message.content as string}`;
      if (parts.length > 0 && size + line.length + 2 > max) break;
      if (line.length > max) {
        const head = Math.floor(max * 0.7);
        line = `${line.slice(0, head)}\n…(middle omitted)…\n${line.slice(line.length - (max - head))}`;
      }
      parts.push(line);
      size += line.length + 2;
    }
    end = i + 1;
  }
  return { text: parts.join("\n\n"), end };
}

/** The summary as the opening message of what the model is shown. */
export function summaryMessage(summary: string): ModelMessage {
  return {
    role: "user",
    content: `[Earlier conversation, summarized]\n${summary}\n[End of summary — the conversation continues below.]`,
  };
}

export const SUMMARY_SYSTEM_PROMPT = [
  "You maintain the running summary of a conversation between a user and a coding-workspace assistant (the commander), so the assistant can keep working without the full transcript.",
  "Fold the new part of the conversation into the previous summary. Keep what later turns may refer back to: the user's goals and preferences, decisions made and why, what was built, run or changed (executor names, branches, files), outcomes and failures, and anything still open.",
  "Drop chit-chat and step-by-step narration. Write compact plain prose or short bullets, at most about 400 words. Output only the summary.",
].join("\n");

export function summaryPrompt(previous: string | null, transcript: string): string {
  return [
    previous ? `Previous summary:\n${previous}` : "There is no previous summary yet.",
    "",
    `New part of the conversation to fold in:\n${transcript}`,
  ].join("\n");
}

type ToolResultPart = { type: "tool-result"; output: { type: string; value?: unknown } };

function outputText(output: ToolResultPart["output"]): string | null {
  switch (output.type) {
    case "text":
    case "error-text":
      return typeof output.value === "string" ? output.value : null;
    case "json":
    case "error-json":
      return JSON.stringify(output.value);
    default:
      return null;
  }
}

/** Response messages as kept in the open turn: each tool result cut to MAX_TOOL_RESULT_CHARS. */
export function capToolResults(messages: ModelMessage[], max = MAX_TOOL_RESULT_CHARS): ModelMessage[] {
  return messages.map((message) => {
    if (message.role !== "tool") return message;
    let changed = false;
    const content = message.content.map((part) => {
      if (part.type !== "tool-result") return part;
      const text = outputText((part as ToolResultPart).output);
      if (text === null || text.length <= max) return part;
      changed = true;
      return { ...part, output: { type: "text" as const, value: `${text.slice(0, max)}…(truncated)` } };
    });
    return changed ? { ...message, content } : message;
  });
}

/**
 * Keep the open turn under MAX_TURN_CHARS by replacing its oldest tool outputs
 * with a note. Mutates `messages`; the newest results are the last to go.
 */
export function fitTurnBudget(messages: ModelMessage[], max = MAX_TURN_CHARS): void {
  let size = JSON.stringify(messages).length;
  for (let i = 0; i < messages.length && size > max; i++) {
    const message = messages[i];
    if (message.role !== "tool") continue;
    const content = message.content.map((part) => {
      if (part.type !== "tool-result") return part;
      const text = outputText((part as ToolResultPart).output);
      if (text === null || text === DROPPED_OUTPUT) return part;
      return { ...part, output: { type: "text" as const, value: DROPPED_OUTPUT } };
    });
    messages[i] = { ...message, content };
    size = JSON.stringify(messages).length;
  }
}
