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

/** Regex over ANSI-stripped PTY output → step. P1 declares none (terminal only). */
export interface StepMatcher {
  pattern: RegExp;
  kind: AuthStep["kind"];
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
