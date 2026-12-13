/**
 * Shared pieces of session content search: the worker route that scans a
 * project's transcripts and the hub's `get_agent_session(query)` both turn a
 * matching entry into a short excerpt centred on the hit, so the model reads
 * the relevant passage instead of an entry's (often huge) head.
 */

export const CONTENT_SEARCH_QUERY_MAX_CHARS = 256;
export const CONTENT_SEARCH_MAX_SESSIONS = 20;
export const CONTENT_SEARCH_DEFAULT_SESSIONS = 10;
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
  type: string;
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

function stringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

/** The entry's type and the text a reader would search: its content, else the whole entry. */
export function entrySearchText(entry: unknown): { type: string; text: string } {
  if (typeof entry !== "object" || entry === null) return { type: "message", text: typeof entry === "string" ? entry : stringify(entry) };
  const record = entry as Record<string, unknown>;
  const type = typeof record.type === "string" && record.type ? record.type.slice(0, 32) : "message";
  const content = record.content ?? record.text;
  const text = typeof content === "string" ? content : content === undefined || content === null ? stringify(record) : stringify(content);
  return { type, text };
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
 * Same semantics as the storage scan: the query, JSON-escaped, occurs in the
 * entry's JSON. The parsed-text check finds plain-content hits directly.
 */
export function entryMatches(entry: unknown, query: string): boolean {
  if (findQuery(entrySearchText(entry).text, query) >= 0) return true;
  return findQuery(stringify(entry), jsonEscapedQuery(query)) >= 0;
}

/** `radius` characters either side of the first hit, ellipsised; the head when nothing matches. */
export function excerptAround(text: string, query: string, radius = CONTENT_SEARCH_EXCERPT_RADIUS): string {
  const at = findQuery(text, query);
  if (at < 0) return text.length > radius * 2 ? `${text.slice(0, radius * 2)}…` : text;
  const start = Math.max(0, at - radius);
  const end = Math.min(text.length, at + query.trim().length + radius);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

/** Excerpt one matching entry; raw JSON is the fallback when the hit sits outside the content. */
export function excerptEntry(
  entry: unknown,
  query: string,
  radius = CONTENT_SEARCH_EXCERPT_RADIUS,
): { type: string; excerpt: string } {
  const { type, text } = entrySearchText(entry);
  if (findQuery(text, query) >= 0) return { type, excerpt: excerptAround(text, query, radius) };
  // The hit sits in a non-content field (or inside JSON-encoded content).
  return { type, excerpt: excerptAround(stringify(entry), jsonEscapedQuery(query), radius) };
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
    const { type, excerpt } = excerptEntry(parsed, query);
    result.push({ entryIndex: row.entry_index, type, excerpt });
  }
  return result;
}

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}
