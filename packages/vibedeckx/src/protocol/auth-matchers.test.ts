import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { normalizePtyText, type AuthMethod, type AuthStep } from "./agent-auth.js";
import { findAuthMethod } from "./auth-specs.js";

/** PTY output recorded from the real CLIs (2026-12-12; codes replaced). */
const fixture = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const FX_VERCEL = fixture("./fx/__fixtures__/login-vercel-device.pty.txt");
const CODEX_DEVICE = fixture("./codex/__fixtures__/login-device-auth.pty.txt");
const NOW = 1_800_000_000_000;

function run(method: AuthMethod, raw: string): AuthStep[] {
  const text = normalizePtyText(raw);
  return method.matchers.map((m) => m(text, { now: NOW })).filter((s): s is AuthStep => s !== null);
}

const FX_STEP = { kind: "open_url", id: "open_url", url: "https://vercel.com/oauth/device?user_code=ABCD-EFGH", code: "ABCD-EFGH" };
const CODEX_STEP = { kind: "open_url", id: "open_url", url: "https://auth.openai.com/codex/device", code: "ABCD-12345", expiresAt: NOW + 15 * 60_000 };

const cases = [
  { name: "fx vercel-device", method: findAuthMethod("fx", "fx.vercel-device")!, raw: FX_VERCEL, step: FX_STEP },
  { name: "codex device", method: findAuthMethod("codex", "codex.device")!, raw: CODEX_DEVICE, step: CODEX_STEP },
];

describe.each(cases)("$name matcher (recorded PTY output)", ({ method, raw, step }) => {
  it("finds the link and the code", () => {
    expect(run(method, raw)).toEqual([step]);
  });

  it("tolerates plain \\n line endings as well as the PTY's \\r\\n", () => {
    expect(raw).toContain("\r\n");
    expect(run(method, raw.replace(/\r\n/g, "\n"))).toEqual([step]);
  });

  it("never matches a half-printed prefix: every prefix yields nothing or the full step", () => {
    for (let i = 0; i <= raw.length; i++) {
      const steps = run(method, raw.slice(0, i));
      if (steps.length) expect(steps).toEqual([step]);
    }
  });

  it("ignores unrelated output", () => {
    expect(run(method, "WARNING: something unrelated\r\nError: network unreachable\r\n")).toEqual([]);
  });
});

describe("matchers", () => {
  it("codex: link and code on separate lines, after WARNING lines and ANSI colour", () => {
    expect(CODEX_DEVICE).toMatch(/^WARNING:/);
    expect(CODEX_DEVICE).toContain("\x1b[94m");
  });

  it("refuses a non-https link (the UI opens it in a new tab)", () => {
    const method = findAuthMethod("fx", "fx.vercel-device")!;
    expect(run(method, "Open javascript:alert(1)\r\nCode: ABCD-EFGH\r\n")).toEqual([]);
    expect(run(method, "Open http://vercel.com/oauth/device\r\nCode: ABCD-EFGH\r\n")).toEqual([]);
  });

  it("methods without a structured view declare no matchers", () => {
    expect(findAuthMethod("fx", "fx.grok")!.matchers).toEqual([]);
    expect(findAuthMethod("claude-code", "claude.claudeai")!.matchers).toEqual([]);
  });
});

describe("normalizePtyText", () => {
  it("strips CSI, OSC and two-byte escapes and normalises line endings", () => {
    expect(normalizePtyText("\x1b[1;94mhi\x1b[0m\r\n\x1b]8;;https://x\x07link\x1b]8;;\x07\rnext\x1b=\n")).toBe("hi\nlink\nnext\n");
  });
});
