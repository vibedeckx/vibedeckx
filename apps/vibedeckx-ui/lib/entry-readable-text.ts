/**
 * Readable text of a transcript entry and case-insensitive hit finding —
 * the browser-side twin of `entrySearchText` / `findQuery` in the backend's
 * session-content-search.ts, so the reveal fallback panel shows the same text
 * the search matched and excerpted.
 */
import type { AgentMessage } from "@/hooks/use-agent-session";

const PREFERRED_INPUT_KEYS = ["command", "file_path", "path", "pattern", "url", "query", "prompt", "description"];

function stringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function valueText(value: unknown): string {
  return typeof value === "string" ? value : stringify(value);
}

function readableInput(input: unknown): string {
  if (typeof input === "string") return input;
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return input === undefined || input === null ? "" : stringify(input);
  }
  const record = input as Record<string, unknown>;
  const lines: string[] = [];
  for (const key of PREFERRED_INPUT_KEYS) {
    if (record[key] !== undefined && record[key] !== null) lines.push(valueText(record[key]));
  }
  for (const [key, value] of Object.entries(record)) {
    if (PREFERRED_INPUT_KEYS.includes(key) || value === undefined || value === null) continue;
    lines.push(`${key}: ${valueText(value)}`);
  }
  return lines.join("\n");
}

/** Text blocks of an image content array output (see the backend twin), else null. */
function imageToolOutputText(output: string): string | null {
  if (!output.startsWith("[") || !output.includes('"image"')) return null;
  let blocks: unknown;
  try {
    blocks = JSON.parse(output);
  } catch {
    return null;
  }
  if (!Array.isArray(blocks)) return null;
  const records = blocks.filter((block): block is Record<string, unknown> => typeof block === "object" && block !== null);
  if (!records.some((block) => block.type === "image")) return null;
  return records.flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : [])).join("\n");
}

export function entryReadableText(message: AgentMessage): string {
  const record = message as unknown as Record<string, unknown>;
  switch (message.type) {
    case "user":
      return typeof message.content === "string"
        ? message.content
        : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
    case "tool_use":
      return readableInput(message.input);
    case "tool_result":
      return typeof message.output === "string"
        ? imageToolOutputText(message.output) ?? message.output
        : valueText(message.output ?? "");
    case "error":
      return message.message ?? "";
    case "approval_request": {
      if (typeof record.command === "string" && record.command) return record.command;
      // Each path followed by its diff, matching what the search matched.
      const changes = Array.isArray(record.changes) ? record.changes as Array<{ path?: unknown; diff?: unknown }> : [];
      return changes.flatMap((change) => [
        ...(typeof change?.path === "string" ? [change.path] : []),
        ...(typeof change?.diff === "string" && change.diff ? [change.diff] : []),
      ]).join("\n");
    }
    default: {
      const content = record.content ?? record.text;
      return typeof content === "string" ? content : content === undefined || content === null ? "" : stringify(content);
    }
  }
}

/** Case-insensitive position of `query` in `text`, or -1. */
export function findQuery(text: string, query: string): number {
  const needle = query.trim().toLowerCase();
  if (!needle) return -1;
  const lowered = text.toLowerCase();
  // toLowerCase can change length for a few non-ASCII letters; only trust the
  // index when it maps 1:1, otherwise fall back to an exact-case search.
  if (lowered.length === text.length) return lowered.indexOf(needle);
  return text.indexOf(query.trim());
}

/**
 * Image payloads inside text (a `data:image/…;base64,` URI, an `imageBase64`
 * field of printed JSON) reduced to their prefix — the twin of the backend's
 * `stripImagePayloads`, whose search never matches inside them.
 */
const DATA_URI_PAYLOAD = /(data:image\/[a-z0-9.+-]+;base64,)[A-Za-z0-9+/=]{16,}/gi;
const IMAGE_BASE64_FIELD = /(\\*"imageBase64\\*"\s*:\s*\\*")[A-Za-z0-9+/=]{16,}/g;
/** [start, end) spans of image payload data in `text` (prefixes excluded). */
export function imagePayloadSpans(text: string): Array<[number, number]> {
  if (!text.includes("base64") && !text.includes("Base64")) return [];
  const spans: Array<[number, number]> = [];
  for (const pattern of [DATA_URI_PAYLOAD, IMAGE_BASE64_FIELD]) {
    for (const match of text.matchAll(new RegExp(pattern.source, pattern.flags))) {
      const start = (match.index ?? 0) + match[1].length;
      spans.push([start, (match.index ?? 0) + match[0].length]);
    }
  }
  return spans;
}

export function stripImagePayloads(text: string): string {
  if (!text.includes("base64") && !text.includes("Base64")) return text;
  return text.replace(DATA_URI_PAYLOAD, "$1").replace(IMAGE_BASE64_FIELD, "$1");
}

/**
 * A `limit`-character window of `text` centred on the first hit of `query`
 * outside image payloads (which are dropped from the window, as the search
 * never matched them). `null` when there is no hit.
 */
export function windowAroundHit(
  rawText: string,
  query: string,
  limit: number,
): { before: string; hit: string; after: string; clippedStart: boolean; clippedEnd: boolean } | null {
  const text = stripImagePayloads(rawText);
  const at = findQuery(text, query);
  if (at < 0) return null;
  const length = query.trim().length;
  const room = Math.max(0, limit - length);
  let start = Math.max(0, at - Math.floor(room / 2));
  const end = Math.min(text.length, start + length + room);
  start = Math.max(0, Math.min(start, end - length - room));
  return {
    before: text.slice(start, at),
    hit: text.slice(at, at + length),
    after: text.slice(at + length, end),
    clippedStart: start > 0,
    clippedEnd: end < text.length,
  };
}

/** Splits `text` around every case-insensitive hit of `query`, for highlighting. */
export function splitOnHits(text: string, query: string): Array<{ text: string; hit: boolean }> {
  const needle = query.trim();
  if (!needle) return [{ text, hit: false }];
  const parts: Array<{ text: string; hit: boolean }> = [];
  let rest = text;
  for (let guard = 0; guard < 200; guard++) {
    const at = findQuery(rest, needle);
    if (at < 0) break;
    if (at > 0) parts.push({ text: rest.slice(0, at), hit: false });
    parts.push({ text: rest.slice(at, at + needle.length), hit: true });
    rest = rest.slice(at + needle.length);
  }
  if (rest) parts.push({ text: rest, hit: false });
  return parts;
}
