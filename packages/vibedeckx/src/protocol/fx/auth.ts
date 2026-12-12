import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { askTextMatcher, authorizeUrlMatcher, deviceCodeMatcher, errorText, loopbackPasteMatcher, parseJsonObject, type AgentAuthSpec, type AuthMethod, type AuthStatus, type CliOutput } from "../agent-auth.js";

/**
 * fx login (measured 2026-12-10, fx 0.0.20). `fx login` prints nothing and
 * hangs without a TTY, so every method runs in a PTY.
 */
const FX_ENV = { FX_AUTO_UPGRADE: "0" };

const FX_GOOGLE_URL = /sign in with Google:[^\n]*\n\s*(https:\/\/\S+)[ \t]*\n/i;
const FX_CODEX_URL = /sign in with Codex:[^\n]*\n\s*(https:\/\/\S+)[ \t]*\n/i;

export const FX_AUTH_METHODS: AuthMethod[] = [
  {
    id: "fx.vercel-device",
    label: "Vercel AI Gateway (device code)",
    argv: ["login", "vercel"],
    pty: true,
    // Recorded: __fixtures__/login-vercel-device.pty.txt. No expiry is printed.
    matchers: [deviceCodeMatcher({ url: /^\s*Open\s+(https:\/\/\S+)[ \t]*\n/m, code: /^\s*Code:\s*([A-Za-z0-9]+(?:-[A-Za-z0-9]+)+)[ \t]*\n/m })],
    env: FX_ENV,
  },
  // Recorded: __fixtures__/login-grok.pty.txt. The xAI URL (callback on a
  // random 127.0.0.1 port), then it accepts the code xAI shows — preferred
  // over the callback: one paste of a short code.
  {
    id: "fx.grok",
    label: "Grok subscription",
    argv: ["login", "grok"],
    pty: true,
    matchers: [
      authorizeUrlMatcher({ url: /sign in with Grok:[^\n]*\n\s*(https:\/\/\S+)[ \t]*\n/i }),
      askTextMatcher({ prompt: /Paste the code shown by xAI[^\n]*\n/i, label: "Code shown by xAI" }),
    ],
    env: FX_ENV,
  },
  // Recorded: __fixtures__/login-codex.pty.txt. Redirects to the worker's
  // localhost:1455 — the user pastes the callback address back.
  {
    id: "fx.codex",
    label: "ChatGPT subscription",
    argv: ["login", "codex"],
    pty: true,
    matchers: [authorizeUrlMatcher({ url: FX_CODEX_URL }), loopbackPasteMatcher({ url: FX_CODEX_URL })],
    env: FX_ENV,
  },
  // Recorded: __fixtures__/login-google.pty.txt. Callback on a random
  // 127.0.0.1 port — pasted back like fx.codex.
  {
    id: "fx.google",
    label: "Google account (AI Ultra)",
    argv: ["login", "google"],
    pty: true,
    matchers: [authorizeUrlMatcher({ url: FX_GOOGLE_URL }), loopbackPasteMatcher({ url: FX_GOOGLE_URL })],
    env: FX_ENV,
  },
  // API keys: fx needs a TTY to read them and hides the input (it echoes
  // bullets). Recorded: __fixtures__/login-vercel-api-key.pty.txt.
  {
    id: "fx.vercel-key",
    label: "Vercel AI Gateway API key",
    argv: ["login", "vercel", "--api-key"],
    pty: true,
    matchers: [],
    secretInput: { label: "AI Gateway API key", prompt: /Paste AI Gateway API key[^\n]*:/i },
    env: FX_ENV,
  },
  {
    id: "fx.google-key",
    label: "Gemini API key",
    argv: ["login", "google", "--api-key"],
    pty: true,
    matchers: [],
    secretInput: { label: "Gemini API key", prompt: /Paste Gemini API key[^\n]*:/i },
    env: FX_ENV,
  },
];

/**
 * A login failure at handshake time. Identified from explicit evidence, never
 * from -32600 alone (which also means an invalid ACP request).
 */
export const FX_NEEDS_LOGIN_RE = /\bnot authenticated\b|\bnot logged in\b|\b(?:run|use)\s+[`'"]?fx login\b|\bfx login is selected but unavailable\b/i;

/** fx's `provider` setting / error wording → the login method that serves it. */
export function fxMethodForSource(source: string | undefined | null): string | undefined {
  if (!source) return undefined;
  const s = source.toLowerCase();
  if (/\bgrok\b|\bxai\b/.test(s)) return "fx.grok";
  if (/\bcodex\b|\bchatgpt\b|\bopenai\b/.test(s)) return "fx.codex";
  if (/\bgoogle\b|\bgemini\b/.test(s)) return "fx.google";
  if (/\bgateway\b|\bvercel\b/.test(s)) return "fx.vercel-device";
  return undefined;
}

/** The `provider` from $FX_HOME/settings.json (default ~/.fx), or undefined. */
export function readFxConfiguredProvider(env: NodeJS.ProcessEnv = process.env): string | undefined {
  try {
    const home = env.FX_HOME || path.join(homedir(), ".fx");
    const settings = JSON.parse(readFileSync(path.join(home, "settings.json"), "utf8")) as { provider?: unknown };
    return typeof settings.provider === "string" ? settings.provider : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `fx status --json`: `"auth":"missing"` plus `auth_help` when logged out.
 * The logged-in value of `auth` was not recorded, so anything that is neither
 * missing/expired nor accompanied by an `auth_help` hint counts as ok.
 */
export function parseFxStatus(out: CliOutput): AuthStatus {
  const json = parseJsonObject(out.stdout);
  if (!json) return { state: "unknown", detail: (out.stderr || out.stdout).trim().slice(0, 500) || undefined };
  const auth = typeof json.auth === "string" ? json.auth : undefined;
  const help = typeof json.auth_help === "string" && json.auth_help.trim() ? json.auth_help : undefined;
  if (auth === "missing") return { state: "missing", detail: help };
  if (auth === "expired" || json.auth_expired === true) return { state: "expired", detail: help };
  if (help) return { state: "missing", method: auth, detail: help };
  if (auth) return { state: "ok", method: auth };
  return { state: "unknown" };
}

export function createFxAuthSpec(readProvider: () => string | undefined = readFxConfiguredProvider): AgentAuthSpec {
  return {
    agentType: "fx",
    manualCommand: "fx login",
    status: { argv: ["status", "--json"], parse: parseFxStatus },
    classifyError(raw) {
      const text = errorText(raw);
      if (!FX_NEEDS_LOGIN_RE.test(text)) return null;
      // The configured source wins over the error wording: fx's message names
      // Vercel even for some non-gateway setups.
      const suggestedMethodId = fxMethodForSource(readProvider()) ?? fxMethodForSource(text);
      return suggestedMethodId ? { suggestedMethodId } : {};
    },
    methods: FX_AUTH_METHODS,
  };
}

export const fxAuthSpec = createFxAuthSpec();
