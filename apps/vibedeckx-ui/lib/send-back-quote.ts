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

/**
 * The block the source agent receives. The provenance preamble tells it this
 * is a consulted opinion, not the user speaking, so it weighs it accordingly;
 * an edited quote says so, since it is no longer the other agent's own words.
 */
export function buildSendBackBlock(quote: SendBackQuote): string {
  const edited = isQuoteEdited(quote);
  const preamble = edited
    ? `以下是另一个 agent（${quote.agentName}）在分支会话中给出的意见（经用户删改），非用户本人观点，请自行判断是否采纳：`
    : `以下是另一个 agent（${quote.agentName}）在分支会话中给出的意见，非用户本人观点，请自行判断是否采纳：`;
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
  const blocks = usable.map(buildSendBackBlock).join("\n\n");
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
