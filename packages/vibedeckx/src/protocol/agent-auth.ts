/**
 * Agent CLI login — the agent-agnostic contract (design: .dev/agent-login-design.md §3).
 *
 * Each agent declares an AgentAuthSpec in `protocol/<agent>/auth.ts`: how to
 * read its login status, how to recognise a login failure in a session, and
 * which login commands exist. The worker's flow executor
 * (agent-auth/flow-manager.ts) runs a method in a PTY; the UI only knows the
 * step kinds below. The contract is append-only once shipped: new step kinds
 * and fields may be added, nothing renamed or removed.
 */
import type { AgentType } from "../agent-types.js";

export type AuthState = "ok" | "missing" | "expired" | "unknown";

export interface AuthStatus {
  state: AuthState;
  /** e.g. "chatgpt" / "claude.ai" / "fx_login" — whatever the CLI reports. */
  method?: string;
  account?: string;
  /** The CLI's own hint, e.g. fx's `auth_help`. */
  detail?: string;
}

export interface CliOutput {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

/** What a provider learned from a login failure; rides on the session's error entry. */
export interface AgentAuthHint {
  agentType: AgentType;
  /** Absent when the configured login source is unknown — the card then lists every method. */
  suggestedMethodId?: string;
}

/**
 * Reads everything the login CLI printed so far — ANSI-stripped, line endings
 * normalised to `\n` (see `normalizePtyText`) — and returns the step it shows,
 * or null while it has not (fully) printed it yet. Whole-text rather than
 * per-line so a link and a code on different lines combine. Must not match a
 * half-printed line: the PTY delivers output in arbitrary chunks.
 */
export type StepMatcher = (text: string, ctx: { now: number }) => StepMatch | null;

export interface StepMatch {
  step: AuthStep;
  /** Worker-only (never sent): what a pasted callback URL must match. Set for `loopback_paste`. */
  loopback?: LoopbackExpectation;
}

/**
 * Where a browser-callback login waits, taken from the authorize URL's
 * `redirect_uri` and `state`: the callback the user pastes back must be this
 * loopback port and path and carry this state (design §4).
 */
export interface LoopbackExpectation {
  /** The redirect_uri's origin, e.g. `http://127.0.0.1:1455` — the one address the worker requests. */
  origin: string;
  port: number;
  path: string;
  state: string;
}

export interface AuthMethod {
  /** Globally stable, e.g. "fx.vercel-device". */
  id: string;
  /** Shown in the UI; English. */
  label: string;
  /** CLI arguments (the binary is the agent's own, resolved on the worker). */
  argv: string[];
  pty: boolean;
  matchers: StepMatcher[];
  /**
   * An API-key login: the UI collects the key before the flow starts and the
   * worker writes it to the CLI's stdin — in a PTY once `prompt` has been
   * printed (a hidden-input prompt may flush anything typed earlier), over a
   * pipe (pty: false) right away, followed by end-of-input.
   */
  secretInput?: { label: string; prompt?: RegExp };
  /** Extra environment for the login process. */
  env?: Record<string, string>;
}

export interface AgentAuthSpec {
  agentType: AgentType;
  status: { argv: string[]; parse(out: CliOutput): AuthStatus };
  /**
   * Null when `raw` is not a login failure. `raw` is whatever the provider has:
   * an error message string or a parsed protocol object.
   */
  classifyError(raw: unknown): { suggestedMethodId?: string } | null;
  /** The first one is the default. */
  methods: AuthMethod[];
  /**
   * What a user runs in a terminal on the machine to sign in by hand, e.g.
   * "codex login" — named in the login error every agent shows.
   */
  manualCommand: string;
  /**
   * npm package the agent sessions fall back to (`npx -y <pkg>`) when the CLI
   * is not on PATH — login and status use the same fallback. Absent: none.
   */
  npxPackage?: string;
}

export type AuthStep =
  | { kind: "open_url"; id: string; url: string; code?: string; expiresAt?: number }
  | { kind: "ask_text"; id: string; label: string; secret: boolean }
  | { kind: "loopback_paste"; id: string; port: number }
  | { kind: "raw_terminal"; id: string };

export type AuthFlowResult = "succeeded" | "failed" | "cancelled" | "timeout";

/**
 * `steps` starts EMPTY for a method with matchers ("starting", nothing
 * recognised yet) and becomes `open_url` once a matcher hits, or
 * `raw_terminal` when none does within the fallback window. `output` carries
 * the PTY bytes in every mode, so the UI can switch to the terminal at any
 * time ("Use terminal instead") without losing what was printed.
 */
export type AuthFlowEvent =
  | { type: "steps"; steps: AuthStep[] }
  | { type: "output"; data: string }
  | { type: "done"; result: AuthFlowResult; status: AuthStatus; message?: string };

/** Browser → worker frames on the flow channel (raw_terminal). */
export type AuthFlowClientMessage =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number };

/**
 * The one login-error text every agent shows (the CLI's own wording varies
 * from "Not logged in · Please run /login" to a raw HTTP 401). The CLI's
 * original text rides along in the error entry's `detail`. Written for the
 * new UI, which shows Sign in below it, and still actionable on an old UI
 * that shows only this text.
 */
export function loginErrorMessage(displayName: string, manualCommand: string): string {
  return `${displayName} isn't signed in on this machine. Sign in below, or run \`${manualCommand}\` in a terminal on that machine as the user running the worker. Then resend your message.`;
}

/** What the UI needs to offer a method — no argv, no matchers. */
export interface PublicAuthMethod {
  id: string;
  label: string;
  /** False when it cannot be completed in-window. Every method can since P3; kept for older UIs. */
  available: boolean;
  /** Present for an API-key method: the UI asks for the key (labelled so) before starting. */
  secretInput?: { label: string };
}

export function publicMethods(spec: AgentAuthSpec): PublicAuthMethod[] {
  return spec.methods.map((m) => ({
    id: m.id,
    label: m.label,
    available: true,
    ...(m.secretInput ? { secretInput: { label: m.secretInput.label } } : {}),
  }));
}

/**
 * PTY output as matchers see it: ANSI escapes (CSI, OSC, two-byte ESC)
 * removed, `\r\n` (every PTY, ConPTY included) and lone `\r` turned into `\n`.
 */
export function normalizePtyText(raw: string): string {
  return raw
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[0-Z\\-_]/g, "")
    .replace(/\r\n?/g, "\n");
}

/**
 * A device-code login: the CLI prints a verification link and a one-time
 * code, then waits until the user approves in a browser. Each pattern's group
 * 1 is the value; both must be followed by a line break (complete line) and
 * the link must be https — the UI opens it in a new tab. `expiresInMinutes`
 * (group 1 = minutes) dates the code from the moment it was recognised.
 */
export function deviceCodeMatcher(opts: { url: RegExp; code: RegExp; expiresInMinutes?: RegExp }): StepMatcher {
  return (text, { now }) => {
    const url = opts.url.exec(text)?.[1];
    const code = opts.code.exec(text)?.[1];
    if (!url || !code) return null;
    try {
      if (new URL(url).protocol !== "https:") return null;
    } catch {
      return null;
    }
    const minutes = opts.expiresInMinutes ? Number(opts.expiresInMinutes.exec(text)?.[1]) : NaN;
    return {
      step: {
        kind: "open_url",
        id: "open_url",
        url,
        code,
        ...(Number.isFinite(minutes) && minutes > 0 ? { expiresAt: now + minutes * 60_000 } : {}),
      },
    };
  };
}

/** Group 1 of `re` in `text` when it is an https URL, else null. */
function httpsUrl(re: RegExp, text: string): URL | null {
  const raw = re.exec(text)?.[1];
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * A browser sign-in link (OAuth authorize URL) with no code to enter on the
 * page. `url` group 1 is the link and must be followed by a line break.
 */
export function authorizeUrlMatcher(opts: { url: RegExp }): StepMatcher {
  return (text) => {
    const url = httpsUrl(opts.url, text);
    return url ? { step: { kind: "open_url", id: "open_url", url: url.href } } : null;
  };
}

/**
 * The CLI asks for a line of text — typically the authorization code the
 * sign-in page shows. `prompt` must match only once the prompt is fully
 * printed; prompts often end without a line break (`... >`).
 */
export function askTextMatcher(opts: { prompt: RegExp; label: string; secret?: boolean }): StepMatcher {
  return (text) => (opts.prompt.test(text)
    ? { step: { kind: "ask_text", id: "ask_text", label: opts.label, secret: opts.secret ?? false } }
    : null);
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

/**
 * A browser sign-in whose callback lands on the WORKER's loopback (the
 * authorize URL's `redirect_uri`), which the user's browser cannot reach. The
 * user pastes back the address the browser ended up on; the worker delivers
 * it. Matches only when the redirect is `http://localhost|127.0.0.1:<port>`
 * and the URL carries a `state` — without one a pasted URL can't be tied to
 * this sign-in, so the method then stays in the terminal.
 */
export function loopbackPasteMatcher(opts: { url: RegExp }): StepMatcher {
  return (text) => {
    const url = httpsUrl(opts.url, text);
    const redirect = url?.searchParams.get("redirect_uri");
    const state = url?.searchParams.get("state");
    if (!redirect || !state) return null;
    let cb: URL;
    try {
      cb = new URL(redirect);
    } catch {
      return null;
    }
    const port = Number(cb.port);
    if (cb.protocol !== "http:" || !LOOPBACK_HOSTS.has(cb.hostname) || !Number.isInteger(port) || port <= 0) return null;
    return {
      step: { kind: "loopback_paste", id: "loopback", port },
      loopback: { origin: cb.origin, port, path: cb.pathname, state },
    };
  };
}

/**
 * Check a callback URL the user pasted against what this flow's authorize
 * URL declared (design §4): http, localhost or 127.0.0.1, the same port and
 * path, exactly one `state` equal to the expected one, no credentials. The
 * returned `target` is rebuilt on the DECLARED origin, so the request can
 * only ever go to the port the CLI itself said it listens on.
 */
export function validateLoopbackCallback(
  raw: string,
  expect: LoopbackExpectation,
): { ok: true; target: string } | { ok: false; error: string } {
  const value = raw.trim();
  if (!value || value.length > 8192) return { ok: false, error: "Paste the full address from the browser's address bar." };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: "That isn't a web address. Paste the full address from the browser's address bar, starting with http://" };
  }
  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname) || url.username || url.password) {
    return { ok: false, error: `The address must start with http://localhost:${expect.port}/ — paste the page the browser landed on after you approved.` };
  }
  if (Number(url.port) !== expect.port || url.pathname !== expect.path) {
    return { ok: false, error: `That address doesn't belong to this sign-in (expected http://localhost:${expect.port}${expect.path}…).` };
  }
  const states = url.searchParams.getAll("state");
  if (states.length !== 1 || states[0] !== expect.state) {
    return { ok: false, error: "That address is from a different sign-in attempt. Open the sign-in page from this card and paste the address you land on." };
  }
  return { ok: true, target: `${expect.origin}${url.pathname}${url.search}` };
}

/**
 * A line of user input to type into the CLI (a pasted code, an API key):
 * trimmed; refused when empty, oversized, or carrying control characters —
 * a newline inside would answer prompts the user never saw.
 */
export function cleanTextInput(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  // eslint-disable-next-line no-control-regex
  if (!value || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) return null;
  return value;
}

/** First JSON object in `text`, or null. CLIs sometimes print a banner before it. */
export function parseJsonObject(text: string): Record<string, unknown> | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const value: unknown = JSON.parse(text.slice(start, end + 1));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Error text from a string, an Error, or an object with a `message`. */
export function errorText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw instanceof Error) return raw.message;
  if (raw && typeof raw === "object" && typeof (raw as { message?: unknown }).message === "string") {
    return (raw as { message: string }).message;
  }
  return "";
}
