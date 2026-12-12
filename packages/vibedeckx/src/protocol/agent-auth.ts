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
export type StepMatcher = (text: string, ctx: { now: number }) => AuthStep | null;

export interface AuthMethod {
  /** Globally stable, e.g. "fx.vercel-device". */
  id: string;
  /** Shown in the UI; English. */
  label: string;
  /** CLI arguments (the binary is the agent's own, resolved on the worker). */
  argv: string[];
  pty: boolean;
  matchers: StepMatcher[];
  secretInput?: { label: string };
  /**
   * The CLI waits for a browser redirect to the WORKER's localhost, which the
   * user's own browser cannot reach — not completable in a terminal. Listed so
   * a suggestion can name it, but the executor refuses to run it until the
   * loopback_paste step exists (P3).
   */
  needsLoopbackCallback?: true;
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
  /** False when it cannot be completed in-window yet (loopback callback). */
  available: boolean;
}

export function publicMethods(spec: AgentAuthSpec): PublicAuthMethod[] {
  return spec.methods.map((m) => ({ id: m.id, label: m.label, available: !m.needsLoopbackCallback }));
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
      kind: "open_url",
      id: "open_url",
      url,
      code,
      ...(Number.isFinite(minutes) && minutes > 0 ? { expiresAt: now + minutes * 60_000 } : {}),
    };
  };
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
