import type { ContentPart } from "@/hooks/use-agent-session";
import { appendQuote } from "@/components/agent/quote-popover";

/**
 * Branch send-back as a quote: a branched session's turn answer is put into
 * the SOURCE session's composer as an editable quote chip, so the user can
 * trim it and add a comment saying what the source agent should look at —
 * instead of being posted there verbatim on one click.
 *
 * Chips are bound to the session they were quoted into (`targetSessionId`):
 * branch and source share one workspace, so the composer is the same
 * component, and only the target session shows (and sends) them.
 */
export interface SendBackQuote {
  /** `${sourceSessionId}:${entryIndex}` of the quoted turn_end — dedupes re-quoting. */
  key: string;
  targetSessionId: string;
  /** Display name of the agent that wrote the answer (the branch's agent). */
  agentName: string;
  /** The answer as quoted — kept to tell whether the user edited it. */
  original: string;
  text: string;
  /** Epoch ms of quoting — drives expiry of chips whose session never comes back. */
  createdAt: number;
}

export function sendBackQuoteKey(sourceSessionId: string, entryIndex: number): string {
  return `${sourceSessionId}:${entryIndex}`;
}

export function isQuoteEdited(quote: SendBackQuote): boolean {
  return quote.text.trim() !== quote.original.trim();
}

/** The quote can't close its own block early. */
const guardBody = (text: string) => text.replace(/<\/branch-opinion>/gi, "<\\/branch-opinion>");
const escapeAttr = (value: string) => value.replace(/[\r\n]+/g, " ").replace(/[&<>"]/g, (c) => (
  c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&quot;"
));

const COMMENT_FOCUS = "The user's message at the end is the actual request; treat this opinion as context for it";

/**
 * The block the source agent receives. The provenance preamble tells it this
 * is a consulted opinion, not the user speaking, so it weighs it accordingly;
 * an edited quote says so, since it is no longer the other agent's own words.
 */
export function buildSendBackBlock(quote: SendBackQuote, opts: { hasComment?: boolean } = {}): string {
  const edited = isQuoteEdited(quote);
  // With a comment, the comment is the request: without this the agent tends
  // to critique the opinion point by point instead of answering it.
  const focus = opts.hasComment ? `. ${COMMENT_FOCUS}` : "";
  const preamble = `The following is an opinion from another agent (${quote.agentName}) in a branch session${edited ? ", edited by the user" : ""}. It is not the user's own view; judge for yourself whether to adopt it${focus}:`;
  return [
    preamble,
    "",
    `<branch-opinion agent="${escapeAttr(quote.agentName)}"${edited ? ' edited="true"' : ""}>`,
    guardBody(quote.text.trim()),
    "</branch-opinion>",
  ].join("\n");
}

/**
 * Put the quote blocks before the user's own text: read top-down, the opinion
 * comes first and the user's comment on it follows.
 */
export function prependSendBackQuotes(
  content: string | ContentPart[],
  quotes: SendBackQuote[],
): string | ContentPart[] {
  const usable = quotes.filter((q) => q.text.trim());
  if (usable.length === 0) return content;
  const hasComment = typeof content === "string"
    ? content.trim().length > 0
    : content.some((p) => p.type === "text" && p.text.trim().length > 0);
  const blocks = usable.map((q) => buildSendBackBlock(q, { hasComment })).join("\n\n");
  if (typeof content === "string") return content.trim() ? `${blocks}\n\n${content}` : blocks;
  const firstText = content.findIndex((p) => p.type === "text");
  if (firstText === -1) return [{ type: "text", text: blocks }, ...content];
  return content.map((p, i) => (
    i === firstText && p.type === "text" ? { ...p, text: `${blocks}\n\n${p.text}` } : p
  ));
}

/**
 * "Convert to text": unwrap the chip into the composer as a Markdown quote,
 * for interleaving comments within it. The provenance line travels along —
 * from here on it is ordinary text the user owns.
 */
export function unwrapQuoteIntoInput(input: string, quote: SendBackQuote): string {
  return appendQuote(input, `另一个 agent（${quote.agentName}）在分支会话中的意见：\n\n${quote.text.trim()}`);
}

export type BranchOpinionSegment =
  | { kind: "text"; text: string }
  | { kind: "opinion"; agentName: string; edited: boolean; text: string };

/**
 * The block as sent, optionally led by its provenance preamble. The preamble
 * is for the agent only; the transcript shows the block as a card and drops it.
 * The Chinese form is what earlier messages were sent with.
 */
const BRANCH_OPINION_RE =
  /(?:(?:The following is an opinion from another agent \([^\n]*?\) in a branch session(?:, edited by the user)?\. It is not the user's own view; judge for yourself whether to adopt it(?:\. The user's message at the end is the actual request; treat this opinion as context for it)?:|以下是另一个 agent（[^\n]*?）在分支会话中给出的意见(?:（经用户删改）)?，非用户本人观点，请自行判断是否采纳：)\n\n)?<branch-opinion agent="([^"\n]*)"( edited="true")?>\n?([\s\S]*?)\n?<\/branch-opinion>/g;

const unescapeAttr = (value: string) => value.replace(/&(amp|lt|gt|quot);/g, (_, e: string) => (
  e === "amp" ? "&" : e === "lt" ? "<" : e === "gt" ? ">" : '"'
));

/** Split sent user text into plain text and the `<branch-opinion>` blocks in it. */
export function splitBranchOpinions(text: string): BranchOpinionSegment[] {
  const segments: BranchOpinionSegment[] = [];
  let last = 0;
  for (const m of text.matchAll(BRANCH_OPINION_RE)) {
    const before = text.slice(last, m.index);
    if (before.trim()) segments.push({ kind: "text", text: before.trim() });
    segments.push({
      kind: "opinion",
      agentName: unescapeAttr(m[1]),
      edited: m[2] !== undefined,
      text: m[3].replace(/<\\\/branch-opinion>/gi, "</branch-opinion>"),
    });
    last = m.index + m[0].length;
  }
  if (last === 0) return [{ kind: "text", text }];
  const rest = text.slice(last);
  if (rest.trim()) segments.push({ kind: "text", text: rest.trim() });
  return segments;
}
