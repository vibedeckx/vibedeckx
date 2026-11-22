import { describe, it, expect } from "vitest";
import {
  buildSendBackBlock, isQuoteEdited, prependSendBackQuotes, sendBackQuoteKey, unwrapQuoteIntoInput,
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
    expect(block).toContain("另一个 agent（Codex）在分支会话中给出的意见，非用户本人观点");
    expect(block).toContain('<branch-opinion agent="Codex">\nUse a mutex.\nAlso add a test.\n</branch-opinion>');
    expect(block).not.toContain("经用户删改");
  });

  it("marks an edited quote as such", () => {
    const q = quote({ text: "Use a mutex." });
    expect(isQuoteEdited(q)).toBe(true);
    const block = buildSendBackBlock(q);
    expect(block).toContain("经用户删改");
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
