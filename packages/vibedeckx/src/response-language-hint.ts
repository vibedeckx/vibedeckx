/**
 * The line every hub-injected English context block carries so fx keeps
 * answering in the user's language.
 *
 * fx infers the request language from the whole prompt and hard-rejects a
 * final answer in any other language (`ResponseLanguageMismatch`, retried
 * once, then the turn fails). A short non-English message followed by a few
 * hundred characters of English context reads as English to it, so a correct
 * Chinese answer gets thrown away. Measured against fx 0.0.17: this exact
 * kind of English sentence inside the block fixes it, while a Chinese-language hint
 * does not, and nothing outside the user text (separate text block, resource
 * block, resume-time systemPrompt) works without losing per-message updates.
 * Harmless for Claude Code and Codex, so it goes in unconditionally.
 *
 * The frontend's composer blocks (`<vschedule>`, `<vtask>`) repeat the same
 * text in apps/vibedeckx-ui/lib/response-language-hint.ts.
 */
export const RESPONSE_LANGUAGE_HINT_ABOVE = "Reply in the language the user's own message above this block asks for; if it names none, reply in the language it is written in.";

/** For a block placed ahead of the user's text (fx plan mode). */
export const RESPONSE_LANGUAGE_HINT_BELOW = "Reply in the language the user's own message below this block asks for; if it names none, reply in the language it is written in.";
