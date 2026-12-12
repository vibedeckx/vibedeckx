import { CODEX_NPM_PACKAGE } from "./schema.js";
import { authorizeUrlMatcher, deviceCodeMatcher, errorText, loopbackPasteMatcher, type AgentAuthSpec, type AuthStatus, type CliOutput } from "../agent-auth.js";

/**
 * `codex login status` (measured, codex-cli 0.175): logged out → stdout EMPTY,
 * `Not logged in` on STDERR, exit 1. Logged in → `Logged in using ChatGPT`
 * (or `... using an API key`); after `--with-api-key` it is `API key configured
 * - ***` on stderr, exit 0 (measured 2026-12-12). Both streams are read.
 */
export function parseCodexStatus(out: CliOutput): AuthStatus {
  const text = `${out.stdout}\n${out.stderr}`;
  if (/\bnot logged in\b/i.test(text)) return { state: "missing" };
  if (/\bAPI key configured\b/i.test(text)) return { state: "ok", method: "api_key" };
  const loggedIn = /\blogged in using (?:an? )?([^\r\n]+)/i.exec(text);
  if (loggedIn) {
    const how = loggedIn[1].trim().replace(/[.\s]+$/, "");
    return { state: "ok", method: /chatgpt/i.test(how) ? "chatgpt" : /api key/i.test(how) ? "api_key" : how };
  }
  if (/\bexpired\b/i.test(text)) return { state: "expired" };
  return { state: "unknown", detail: text.trim().slice(0, 500) || undefined };
}

/**
 * A logged-out app-server fails the turn with a 401 (recorded:
 * __fixtures__/unauthenticated-app-server.jsonl): `turn.error` carries
 * `codexErrorInfo.<kind>.httpStatusCode: 401` and a message starting
 * `unexpected status 401 Unauthorized`.
 */
/** The HTTP status in a codex error's `codexErrorInfo.<kind>.httpStatusCode`, if any. */
export function codexErrorHttpStatus(raw: unknown): number | undefined {
  const info = raw && typeof raw === "object" ? (raw as { codexErrorInfo?: unknown }).codexErrorInfo : undefined;
  if (!info || typeof info !== "object") return undefined;
  for (const detail of Object.values(info as Record<string, unknown>)) {
    const status = detail && typeof detail === "object" ? (detail as { httpStatusCode?: unknown }).httpStatusCode : undefined;
    if (typeof status === "number") return status;
  }
  return undefined;
}

export function isCodexAuthError(raw: unknown): boolean {
  if (raw && typeof raw === "object") {
    const info = (raw as { codexErrorInfo?: unknown }).codexErrorInfo;
    if (info && typeof info === "object") {
      for (const detail of Object.values(info as Record<string, unknown>)) {
        if (detail && typeof detail === "object" && (detail as { httpStatusCode?: unknown }).httpStatusCode === 401) return true;
      }
    }
  }
  return /\b401 Unauthorized\b|\bnot logged in\b|\bplease (?:run )?`?codex login\b/i.test(errorText(raw));
}

/**
 * A 401 from the model endpoint itself — Codex is not signed in. Codex emits
 * it as a transport warning ("Falling back from WebSockets to HTTPS
 * transport. unexpected status 401 …") before the turn fails; the sign-in
 * card that follows says it better. Both conditions are required so a 401
 * from anything else (an MCP server, say) still shows.
 */
const CODEX_MODEL_ENDPOINT = /\b(?:api\.openai\.com|chatgpt\.com)\/\S*\b(?:responses|backend-api)\b/i;
export function isCodexLoginTransportWarning(text: string): boolean {
  return /\b401 Unauthorized\b/.test(text) && CODEX_MODEL_ENDPOINT.test(text);
}

/**
 * `codex login --device-auth` (recorded: __fixtures__/login-device-auth.pty.txt):
 * the link and the code each sit on their own line under a numbered
 * instruction, possibly after unrelated WARNING lines.
 */
export const CODEX_DEVICE_MATCHER = deviceCodeMatcher({
  url: /Open this link[^\n]*\n\s*(https:\/\/\S+)[ \t]*\n/i,
  code: /one-time code[^\n]*\n\s*([A-Za-z0-9]+(?:-[A-Za-z0-9]+)+)[ \t]*\n/i,
  expiresInMinutes: /one-time code[^\n]*expires in (\d+) minutes?/i,
});

/**
 * `codex login` (recorded: __fixtures__/login-browser.pty.txt): a local login
 * server on :1455 and the authorize URL (redirect_uri
 * `http://127.0.0.1:1455/auth/callback`) after a blank line.
 */
const CODEX_BROWSER_URL = /navigate to this URL[^\n]*\n\s*(https:\/\/\S+)[ \t]*\n/i;

export const codexAuthSpec: AgentAuthSpec = {
  agentType: "codex",
  manualCommand: "codex login",
  npxPackage: CODEX_NPM_PACKAGE,
  status: { argv: ["login", "status"], parse: parseCodexStatus },
  classifyError(raw) {
    return isCodexAuthError(raw) ? { suggestedMethodId: "codex.device" } : null;
  },
  methods: [
    // Prints a link and a one-time code (valid 15 minutes).
    {
      id: "codex.device",
      label: "ChatGPT (device code)",
      argv: ["login", "--device-auth"],
      pty: true,
      matchers: [CODEX_DEVICE_MATCHER],
    },
    // Callback on the worker's localhost:1455 — the user pastes it back.
    {
      id: "codex.browser",
      label: "ChatGPT (browser)",
      argv: ["login"],
      pty: true,
      matchers: [authorizeUrlMatcher({ url: CODEX_BROWSER_URL }), loopbackPasteMatcher({ url: CODEX_BROWSER_URL })],
    },
    // `--with-api-key` refuses a TTY: the key goes in over a pipe, then EOF.
    {
      id: "codex.api-key",
      label: "OpenAI API key",
      argv: ["login", "--with-api-key"],
      pty: false,
      matchers: [],
      secretInput: { label: "OpenAI API key" },
    },
  ],
};
