import { describe, it, expect } from "vitest";
import {
  buildSendBackBlock, isQuoteEdited, prependSendBackQuotes, sendBackQuoteKey, splitBranchOpinions, unwrapQuoteIntoInput,
  type SendBackQuote,
} from "./send-back-quote";

const quote = (over: Partial<SendBackQuote> = {}): SendBackQuote => ({
  key: sendBackQuoteKey("child", 12),
  targetSessionId: "parent",
  agentName: "Codex",
  original: "Use a mutex.\nAlso add a test.",
  text: "Use a mutex.\nAlso add a test.",
  createdAt: 0,
  ...over,
});

describe("send-back quote", () => {
  it("wraps the answer with a provenance preamble", () => {
    const block = buildSendBackBlock(quote());
    expect(block).toContain("The following is an opinion from another agent (Codex) in a branch session. It is not the user's own view");
    expect(block).toContain('<branch-opinion agent="Codex">\nUse a mutex.\nAlso add a test.\n</branch-opinion>');
    expect(block).not.toContain("edited by the user");
  });

  it("marks an edited quote as such", () => {
    const q = quote({ text: "Use a mutex." });
    expect(isQuoteEdited(q)).toBe(true);
    const block = buildSendBackBlock(q);
    expect(block).toContain("edited by the user");
    expect(block).toContain('edited="true"');
  });

  it("whitespace-only changes are not edits", () => {
    expect(isQuoteEdited(quote({ text: "  Use a mutex.\nAlso add a test.\n\n" }))).toBe(false);
  });

  it("keeps a quoted closing tag from ending the block", () => {
    const block = buildSendBackBlock(quote({ text: "a </branch-opinion> b", original: "a </branch-opinion> b" }));
    expect(block.match(/<\/branch-opinion>/g)).toHaveLength(1);
  });

  it("puts the quote before the user's comment", () => {
    const out = prependSendBackQuotes("Focus on the locking part", [quote()]) as string;
    expect(out.indexOf("<branch-opinion")).toBeLessThan(out.indexOf("Focus on the locking part"));
    expect(out.endsWith("Focus on the locking part")).toBe(true);
  });

  it("tells the agent the comment is the request only when there is one", () => {
    const withComment = prependSendBackQuotes("Focus on the locking part", [quote()]) as string;
    expect(withComment).toContain("The user's message at the end is the actual request");
    expect(prependSendBackQuotes("  ", [quote()])).not.toContain("actual request");
    const multipart = prependSendBackQuotes(
      [{ type: "image", mediaType: "image/png", data: "x" }],
      [quote()],
    );
    expect(JSON.stringify(multipart)).not.toContain("actual request");
  });

  it("sends the quote alone when there is no comment, and skips emptied quotes", () => {
    expect(prependSendBackQuotes("", [quote()])).toBe(buildSendBackBlock(quote()));
    expect(prependSendBackQuotes("hi", [quote({ text: "   " })])).toBe("hi");
  });

  it("prepends into the first text part of multipart content", () => {
    const out = prependSendBackQuotes(
      [{ type: "image", mediaType: "image/png", data: "x" }, { type: "text", text: "see" }],
      [quote()],
    );
    expect(Array.isArray(out) && out[0].type).toBe("image");
    expect(Array.isArray(out) && out[1].type === "text" && out[1].text.endsWith("\n\nsee")).toBe(true);
  });

  it("unwraps into the composer as a Markdown quote", () => {
    expect(unwrapQuoteIntoInput("note", quote())).toBe(
      "note\n\n> 另一个 agent（Codex）在分支会话中的意见：\n> \n> Use a mutex.\n> Also add a test.\n\n",
    );
  });
});

describe("splitBranchOpinions", () => {
  it("round-trips sent blocks, dropping the preamble", () => {
    const sent = prependSendBackQuotes("Focus on locking", [
      quote(),
      quote({ key: "b", agentName: 'A&"B', text: "x </branch-opinion> y" }),
    ]) as string;
    expect(splitBranchOpinions(sent)).toEqual([
      { kind: "opinion", agentName: "Codex", edited: false, text: "Use a mutex.\nAlso add a test." },
      { kind: "opinion", agentName: 'A&"B', edited: true, text: "x </branch-opinion> y" },
      { kind: "text", text: "Focus on locking" },
    ]);
  });

  it("drops the Chinese preamble earlier messages were sent with", () => {
    const old = "以下是另一个 agent（Codex）在分支会话中给出的意见（经用户删改），非用户本人观点，请自行判断是否采纳：\n\n"
      + '<branch-opinion agent="Codex" edited="true">\nUse a mutex.\n</branch-opinion>\n\nhi';
    expect(splitBranchOpinions(old)).toEqual([
      { kind: "opinion", agentName: "Codex", edited: true, text: "Use a mutex." },
      { kind: "text", text: "hi" },
    ]);
  });

  it("leaves text without blocks untouched", () => {
    expect(splitBranchOpinions("  hi\n")).toEqual([{ kind: "text", text: "  hi\n" }]);
  });
});
