import { CLAUDE_NPM_PACKAGE } from "./schema.js";
import { askTextMatcher, authorizeUrlMatcher, errorText, parseJsonObject, type AgentAuthSpec, type StepMatcher, type AuthStatus, type CliOutput } from "../agent-auth.js";

/**
 * `claude auth status --json` (measured, 2.1.333): logged out →
 * `{"loggedIn":false,"authMethod":"none",...}`, exit 1.
 */
export function parseClaudeStatus(out: CliOutput): AuthStatus {
  const json = parseJsonObject(out.stdout);
  if (!json || typeof json.loggedIn !== "boolean") {
    return { state: "unknown", detail: (out.stderr || out.stdout).trim().slice(0, 500) || undefined };
  }
  const method = typeof json.authMethod === "string" && json.authMethod !== "none" ? json.authMethod : undefined;
  const account = typeof json.email === "string" ? json.email : undefined;
  if (!json.loggedIn) return { state: "missing", ...(method ? { method } : {}) };
  // `loginExpiresAt` is the access token's expiry; the CLI refreshes it, so
  // a past date does not mean logged out.
  return { state: "ok", ...(method ? { method } : {}), ...(account ? { account } : {}) };
}

/**
 * A logged-out session (recorded: __fixtures__/unauthenticated-stream.jsonl):
 * the assistant message carries `"error":"authentication_failed"` and the
 * result is `"is_error":true,"result":"Not logged in · Please run /login"`.
 */
export function isClaudeAuthError(raw: unknown): boolean {
  if (raw && typeof raw === "object" && (raw as { error?: unknown }).error === "authentication_failed") return true;
  const text = typeof raw === "object" && raw !== null && typeof (raw as { result?: unknown }).result === "string"
    ? (raw as { result: string }).result
    : errorText(raw);
  return /\bnot logged in\b.*\/login\b|\bplease run \/login\b|\binvalid api key\b.*\/login\b/i.test(text);
}

/**
 * `claude auth login` (recorded: __fixtures__/login-claudeai.pty.txt): the
 * link under `If the browser didn't open, visit:` (an OSC 8 hyperlink), then
 * `Paste code here if prompted >` with no line break. The pasted code is
 * echoed back by the CLI — the flow redacts it.
 */
export const CLAUDE_LOGIN_MATCHERS: StepMatcher[] = [
  authorizeUrlMatcher({ url: /visit:[^\n]*\n\s*(https:\/\/\S+)[ \t]*\n/i }),
  askTextMatcher({ prompt: /Paste code here if prompted\s*>/i, label: "Authorization code from the sign-in page" }),
];

export const claudeAuthSpec: AgentAuthSpec = {
  agentType: "claude-code",
  manualCommand: "claude auth login",
  npxPackage: CLAUDE_NPM_PACKAGE,
  status: { argv: ["auth", "status", "--json"], parse: parseClaudeStatus },
  classifyError(raw) {
    return isClaudeAuthError(raw) ? { suggestedMethodId: "claude.claudeai" } : null;
  },
  methods: [
    // Prints the claude.ai URL, then `Paste code here if prompted >`.
    { id: "claude.claudeai", label: "Claude account", argv: ["auth", "login"], pty: true, matchers: CLAUDE_LOGIN_MATCHERS },
    { id: "claude.console", label: "Anthropic Console (API billing)", argv: ["auth", "login", "--console"], pty: true, matchers: CLAUDE_LOGIN_MATCHERS },
  ],
};
