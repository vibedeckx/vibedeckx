import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { deviceCodeMatcher, errorText, parseJsonObject, type AgentAuthSpec, type AuthMethod, type AuthStatus, type CliOutput } from "../agent-auth.js";

/**
 * fx login (measured 2026-12-10, fx 0.0.20). `fx login` prints nothing and
 * hangs without a TTY, so every method runs in a PTY.
 */
const FX_ENV = { FX_AUTO_UPGRADE: "0" };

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
  // Prints the xAI URL and accepts the code xAI shows, pasted into the terminal.
  { id: "fx.grok", label: "Grok subscription (paste code)", argv: ["login", "grok"], pty: true, matchers: [], env: FX_ENV },
  // Redirects to the worker's localhost:1455 — needs loopback_paste (P3).
  { id: "fx.codex", label: "ChatGPT subscription", argv: ["login", "codex"], pty: true, matchers: [], env: FX_ENV, needsLoopbackCallback: true },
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
