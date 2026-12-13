/**
 * Shared pieces of session content search: the worker route that scans a
 * project's transcripts and the hub's `get_agent_session(query)` both turn a
 * matching entry into a short excerpt centred on the hit, so the model reads
 * the relevant passage instead of an entry's (often huge) head.
 */

export const CONTENT_SEARCH_QUERY_MAX_CHARS = 256;
export const CONTENT_SEARCH_MAX_SESSIONS = 20;
/** The content-search dialog's cap on sessions in one result. */
export const CONTENT_SEARCH_UI_MAX_SESSIONS = 50;
export const CONTENT_SEARCH_UI_DEFAULT_SESSIONS = 20;
/** Worker route cap: the largest hub cap plus one to detect truncation. */
export const CONTENT_SEARCH_WORKER_MAX_SESSIONS = CONTENT_SEARCH_UI_MAX_SESSIONS + 1;
export const CONTENT_SEARCH_DEFAULT_SESSIONS = 10;
/**
 * Dialog budgets. One project gets 10 s because a cold page cache makes a
 * single large project take ~5.5 s; all projects keep 5 s and settle for a
 * partial result.
 */
export const CONTENT_SEARCH_PROJECT_BUDGET_MS = 10_000;
export const CONTENT_SEARCH_ALL_BUDGET_MS = 5_000;
export const CONTENT_SEARCH_MAX_EXCERPTS = 5;
export const CONTENT_SEARCH_DEFAULT_EXCERPTS = 3;
export const CONTENT_SEARCH_EXCERPT_RADIUS = 160;
/**
 * UTF-8 cap on one search result, well under Project Chat's 64 KB per-turn
 * tool budget so a broad search still leaves room for detail reads.
 */
export const CONTENT_SEARCH_RESULT_BYTE_LIMIT = 24 * 1024;

export interface ContentSearchExcerpt {
  entryIndex: number;
  /** Reader-facing label: the tool name, or user / assistant / error / … */
  kind: string;
  excerpt: string;
}

/** Wire shape of one session in the worker's `session-content-search` reply. */
export interface ContentSearchSessionHit {
  id: string;
  branch: string | null;
  title: string | null;
  status: string;
  agentType: string | null;
  lastActiveAt: number | null;
  hitCount: number;
  matches: ContentSearchExcerpt[];
}

/**
 * Image payloads that sit inside ordinary text — a `data:image/…;base64,`
 * URI, an `imageBase64` field of JSON printed as text (escaped or not) —
 * reduced to their prefix so a short query never hits the base64 itself.
 * A base64 run the user typed without such a prefix is left alone.
 */
const DATA_URI_PAYLOAD = /(data:image\/[a-z0-9.+-]+;base64,)[A-Za-z0-9+/=]{16,}/gi;
const IMAGE_BASE64_FIELD = /(\\*"imageBase64\\*"\s*:\s*\\*")[A-Za-z0-9+/=]{16,}/g;
export function stripImagePayloads(text: string): string {
  if (!text.includes("base64") && !text.includes("Base64")) return text;
  return text.replace(DATA_URI_PAYLOAD, "$1").replace(IMAGE_BASE64_FIELD, "$1");
}

/** Name of the SQL function wrapping `entryMatches` for the storage scan. */
export const CONTENT_MATCH_SQL_FUNCTION = "vdx_entry_text_match";

/** Registers `CONTENT_MATCH_SQL_FUNCTION(data, query)` on a better-sqlite3 handle. */
export function registerContentMatchFunction(db: {
  function(name: string, options: { deterministic: boolean }, fn: (...args: unknown[]) => unknown): unknown;
}): void {
  db.function(CONTENT_MATCH_SQL_FUNCTION, { deterministic: true }, (data, query) => {
    if (typeof data !== "string" || typeof query !== "string") return 0;
    try {
      return entryMatches(JSON.parse(data), query) ? 1 : 0;
    } catch {
      return 0;
    }
  });
}

function stringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * The text blocks of a tool output that is an image content array (the
 * `[{type:"image",source:{…base64…}}, …]` shape Read/ImageView return for an
 * image), or null for any other output. Image data is never searchable.
 */
export function imageToolOutputText(output: string): string | null {
  if (!output.startsWith("[") || !output.includes('"image"')) return null;
  let blocks: unknown;
  try {
    blocks = JSON.parse(output);
  } catch {
    return null;
  }
  if (!Array.isArray(blocks) || !blocks.some((block) => asRecord(block)?.type === "image")) return null;
  return blocks.map((block) => asRecord(block))
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block!.text as string)
    .join("\n");
}

function outputText(output: string): string {
  return imageToolOutputText(output) ?? output;
}

/** Changed paths, each followed by its diff — what a file-change approval shows. */
function changesText(changes: unknown): string {
  if (!Array.isArray(changes)) return "";
  const lines: string[] = [];
  for (const change of changes) {
    const record = asRecord(change);
    if (!record) continue;
    if (typeof record.path === "string") lines.push(record.path);
    if (typeof record.diff === "string" && record.diff) lines.push(record.diff);
  }
  return lines.join("\n");
}

/**
 * The searchable body of an entry, split the way the storage scan splits it
 * (see `contentHitSql` in storage/repositories/agent-sessions.ts): `raw`
 * fields are plain strings matched with the query as typed; `structured`
 * fields are JSON values matched in their serialized form with the query
 * JSON-escaped. Metadata (type, timestamps, ids) and image data are absent.
 */
export function entryContentFields(entry: unknown): { raw: string[]; structured: string[] } {
  const record = asRecord(entry);
  if (!record) return { raw: typeof entry === "string" ? [entry] : [], structured: [] };
  const raw: string[] = [];
  const structured: string[] = [];
  const content = record.content;
  if (typeof content === "string") raw.push(content);
  else if (Array.isArray(content)) {
    for (const part of content) {
      const partRecord = asRecord(part);
      if (partRecord?.type === "text" && typeof partRecord.text === "string") raw.push(partRecord.text);
    }
  }
  if (typeof record.output === "string") raw.push(outputText(record.output));
  for (const key of ["message", "command"]) {
    if (typeof record[key] === "string") raw.push(record[key] as string);
  }
  for (const key of ["input", "changes"]) {
    const value = record[key];
    if (typeof value === "string") raw.push(value);
    else if (typeof value === "object" && value !== null) structured.push(stringify(value));
  }
  return { raw: raw.map(stripImagePayloads), structured: structured.map(stripImagePayloads) };
}

const PREFERRED_INPUT_KEYS = ["command", "file_path", "path", "pattern", "url", "query", "prompt", "description"];

function valueText(value: unknown): string {
  return typeof value === "string" ? value : stringify(value);
}

/** Tool input as readable lines: the telling fields first, the rest as `key: value`. */
function readableInput(input: unknown): string {
  if (typeof input === "string") return input;
  const record = asRecord(input);
  if (!record) return input === undefined || input === null ? "" : stringify(input);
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

function label(value: unknown, fallback: string): string {
  return typeof value === "string" && value ? value.slice(0, 32) : fallback;
}

/**
 * The entry's type, a reader-facing `kind`, and the text a reader would
 * search, extracted per entry type — never the raw JSON of a known entry.
 */
export function entrySearchText(entry: unknown): { type: string; kind: string; text: string } {
  const record = asRecord(entry);
  if (!record) {
    const text = typeof entry === "string" ? entry : stringify(entry);
    return { type: "message", kind: "message", text };
  }
  const type = label(record.type, "message");
  switch (type) {
    case "user": {
      const content = record.content;
      const text = typeof content === "string" ? content
        : Array.isArray(content)
          ? content.map((part) => asRecord(part)).filter((part) => part?.type === "text" && typeof part.text === "string")
            .map((part) => part!.text as string).join("\n")
          : "";
      return { type, kind: "user", text };
    }
    case "tool_use":
      return { type, kind: label(record.tool, "tool"), text: readableInput(record.input) };
    case "tool_approval_request":
      return { type, kind: "approval", text: readableInput(record.input) };
    case "tool_result":
      return {
        type,
        kind: `${label(record.tool, "tool")} output`,
        text: typeof record.output === "string" ? outputText(record.output) : valueText(record.output ?? ""),
      };
    case "error":
      return { type, kind: "error", text: valueText(record.message ?? "") };
    case "approval_request": {
      if (typeof record.command === "string" && record.command) return { type, kind: "approval", text: record.command };
      return { type, kind: "approval", text: changesText(record.changes) };
    }
    default: {
      const content = record.content ?? record.text;
      const text = typeof content === "string" ? content : content === undefined || content === null ? stringify(record) : stringify(content);
      return { type, kind: type, text };
    }
  }
}

/**
 * The query as it appears inside a JSON string (quotes, backslashes, control
 * characters escaped). Stored entries are `JSON.stringify` output, so this is
 * what a scan of the raw JSON must look for.
 */
export function jsonEscapedQuery(query: string): string {
  return JSON.stringify(query.trim()).slice(1, -1);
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
 * Same rule as the storage scan: the query occurs in the entry's text fields
 * (as typed) or its structured fields (JSON-escaped) — never only in
 * metadata or image data.
 */
export function entryMatches(entry: unknown, query: string): boolean {
  const { raw, structured } = entryContentFields(entry);
  if (raw.some((text) => findQuery(text, query) >= 0)) return true;
  const escaped = jsonEscapedQuery(query);
  return structured.some((text) => findQuery(text, escaped) >= 0);
}

/** `radius` characters either side of the first hit, ellipsised; the head when nothing matches. */
export function excerptAround(text: string, query: string, radius = CONTENT_SEARCH_EXCERPT_RADIUS): string {
  const at = findQuery(text, query);
  if (at < 0) return text.length > radius * 2 ? `${text.slice(0, radius * 2)}…` : text;
  const start = Math.max(0, at - radius);
  const end = Math.min(text.length, at + query.trim().length + radius);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

/**
 * Excerpt one matching entry from its readable text. Raw JSON is the last
 * resort, for the rare hit only a structured field's serialized form holds
 * (a key name inside a tool input).
 */
export function excerptEntry(
  entry: unknown,
  query: string,
  radius = CONTENT_SEARCH_EXCERPT_RADIUS,
): { type: string; kind: string; excerpt: string } {
  const { type, kind, text: rawText } = entrySearchText(entry);
  const text = stripImagePayloads(rawText);
  if (findQuery(text, query) >= 0) return { type, kind, excerpt: excerptAround(text, query, radius) };
  return { type, kind, excerpt: excerptAround(stripImagePayloads(stringify(entry)), jsonEscapedQuery(query), radius) };
}

/** Excerpts for stored entries (raw JSON rows), skipping rows that fail to parse. */
export function excerptStoredEntries(
  rows: Array<{ entry_index: number; data: string }>,
  query: string,
): ContentSearchExcerpt[] {
  const result: ContentSearchExcerpt[] = [];
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.data);
    } catch {
      parsed = row.data;
    }
    const { kind, excerpt } = excerptEntry(parsed, query);
    result.push({ entryIndex: row.entry_index, kind, excerpt });
  }
  return result;
}

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}
