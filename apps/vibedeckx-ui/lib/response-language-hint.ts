/**
 * Mirror of packages/vibedeckx/src/response-language-hint.ts: the line each
 * English context block appended to a user message carries, so fx — which
 * hard-rejects an answer whose language differs from the one it infers for the
 * whole prompt — doesn't read a short non-English message plus this block as
 * an English request. Keep the wording identical; it was measured against fx.
 */
export const RESPONSE_LANGUAGE_HINT = "Reply in the language the user's own message above this block asks for; if it names none, reply in the language it is written in.";
