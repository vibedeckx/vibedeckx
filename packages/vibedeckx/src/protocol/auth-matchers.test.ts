import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { normalizePtyText, validateLoopbackCallback, type AuthMethod, type StepMatch } from "./agent-auth.js";
import { findAuthMethod } from "./auth-specs.js";

/** PTY output recorded from the real CLIs (2026-12-12; codes, states and challenges replaced). */
const fixture = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const NOW = 1_800_000_000_000;
const STATE = "STATE_fixture_0123456789";

function run(method: AuthMethod, raw: string): StepMatch[] {
  const text = normalizePtyText(raw);
  return method.matchers.map((m) => m(text, { now: NOW })).filter((s): s is StepMatch => s !== null);
}

const urlIn = (raw: string, host: string) => normalizePtyText(raw).split("\n").find((l) => l.startsWith(`https://${host}`))!.trim();

const FX_VERCEL = fixture("./fx/__fixtures__/login-vercel-device.pty.txt");
const CODEX_DEVICE = fixture("./codex/__fixtures__/login-device-auth.pty.txt");
const CLAUDE = fixture("./claude-code/__fixtures__/login-claudeai.pty.txt");
const FX_GROK = fixture("./fx/__fixtures__/login-grok.pty.txt");
const FX_CODEX = fixture("./fx/__fixtures__/login-codex.pty.txt");
const FX_GOOGLE = fixture("./fx/__fixtures__/login-google.pty.txt");
const CODEX_BROWSER = fixture("./codex/__fixtures__/login-browser.pty.txt");

const openUrl = (url: string, extra: object = {}) => ({ step: { kind: "open_url", id: "open_url", url, ...extra } });
const loopback = (origin: string, path: string) => ({
  step: { kind: "loopback_paste", id: "loopback", port: Number(new URL(origin).port) },
  loopback: { origin, port: Number(new URL(origin).port), path, state: STATE },
});

const cases = [
  {
    name: "fx vercel-device",
    method: findAuthMethod("fx", "fx.vercel-device")!,
    raw: FX_VERCEL,
    hits: [openUrl("https://vercel.com/oauth/device?user_code=ABCD-EFGH", { code: "ABCD-EFGH" })],
  },
  {
    name: "codex device",
    method: findAuthMethod("codex", "codex.device")!,
    raw: CODEX_DEVICE,
    hits: [openUrl("https://auth.openai.com/codex/device", { code: "ABCD-12345", expiresAt: NOW + 15 * 60_000 })],
  },
  {
    name: "claude claude.ai (link + paste code)",
    method: findAuthMethod("claude-code", "claude.claudeai")!,
    raw: CLAUDE,
    hits: [
      openUrl("https://claude.ai/oauth/authorize?FIXTURE_query_0123"),
      { step: { kind: "ask_text", id: "ask_text", label: "Authorization code from the sign-in page", secret: false } },
    ],
  },
  {
    name: "fx grok (link + paste code)",
    method: findAuthMethod("fx", "fx.grok")!,
    raw: FX_GROK,
    hits: [
      openUrl(urlIn(FX_GROK, "auth.x.ai")),
      { step: { kind: "ask_text", id: "ask_text", label: "Code shown by xAI", secret: false } },
    ],
  },
  {
    name: "fx codex (link + loopback)",
    method: findAuthMethod("fx", "fx.codex")!,
    raw: FX_CODEX,
    hits: [openUrl(urlIn(FX_CODEX, "auth.openai.com")), loopback("http://localhost:1455", "/auth/callback")],
  },
  {
    name: "fx google (link + loopback, random port)",
    method: findAuthMethod("fx", "fx.google")!,
    raw: FX_GOOGLE,
    hits: [openUrl(urlIn(FX_GOOGLE, "accounts.google.com")), loopback("http://127.0.0.1:45185", "/oauth2callback")],
  },
  {
    name: "codex browser (link + loopback)",
    method: findAuthMethod("codex", "codex.browser")!,
    raw: CODEX_BROWSER,
    hits: [openUrl(urlIn(CODEX_BROWSER, "auth.openai.com")), loopback("http://127.0.0.1:1455", "/auth/callback")],
  },
];

describe.each(cases)("$name matchers (recorded PTY output)", ({ method, raw, hits }) => {
  it("find every step", () => {
    expect(run(method, raw)).toEqual(hits);
  });

  it("tolerate plain \\n line endings as well as the PTY's \\r\\n", () => {
    expect(raw).toContain("\r\n");
    expect(run(method, raw.replace(/\r\n/g, "\n"))).toEqual(hits);
  });

  it("never match a half-printed prefix: every prefix yields, per matcher, nothing or the full step", () => {
    for (let i = 0; i <= raw.length; i++) {
      const text = normalizePtyText(raw.slice(0, i));
      method.matchers.forEach((m, k) => {
        const hit = m(text, { now: NOW });
        if (hit) expect(hit).toEqual(hits[k]);
      });
    }
  });

  it("ignore unrelated output", () => {
    expect(run(method, "WARNING: something unrelated\r\nError: network unreachable\r\n")).toEqual([]);
  });
});

describe("matchers", () => {
  it("codex: link and code on separate lines, after WARNING lines and ANSI colour", () => {
    expect(CODEX_DEVICE).toMatch(/^WARNING:/);
    expect(CODEX_DEVICE).toContain("\x1b[94m");
  });

  it("claude: the link is an OSC 8 hyperlink and the prompt has no line break", () => {
    expect(CLAUDE).toContain("\x1b]8;;https://claude.ai/");
    expect(CLAUDE).toMatch(/prompted > $/);
  });

  it("refuse a non-https link (the UI opens it in a new tab)", () => {
    const method = findAuthMethod("fx", "fx.vercel-device")!;
    expect(run(method, "Open javascript:alert(1)\r\nCode: ABCD-EFGH\r\n")).toEqual([]);
    expect(run(method, "Open http://vercel.com/oauth/device\r\nCode: ABCD-EFGH\r\n")).toEqual([]);
    expect(run(findAuthMethod("fx", "fx.codex")!, "sign in with Codex:\r\nhttp://evil.example/?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fcb&state=x\r\n")).toEqual([]);
  });

  it("loopback: no state, or a redirect that is not http loopback, gives no paste step", () => {
    const method = findAuthMethod("fx", "fx.codex")!;
    const at = (q: string) => run(method, `Open this URL to sign in with Codex:\r\nhttps://auth.openai.com/oauth/authorize?${q}\r\n`).map((h) => h.step.kind);
    expect(at("redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fcb")).toEqual(["open_url"]);
    expect(at("redirect_uri=http%3A%2F%2Fevil.example%3A1455%2Fcb&state=s")).toEqual(["open_url"]);
    expect(at("redirect_uri=https%3A%2F%2Flocalhost%3A1455%2Fcb&state=s")).toEqual(["open_url"]);
    expect(at("redirect_uri=http%3A%2F%2Flocalhost%2Fcb&state=s")).toEqual(["open_url"]);
    expect(at("redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fcb&state=s")).toEqual(["open_url", "loopback_paste"]);
  });

  it("API-key methods wait for fx's hidden-input prompt (recorded)", () => {
    const prompt = findAuthMethod("fx", "fx.vercel-key")!.secretInput!.prompt!;
    expect(prompt.test(normalizePtyText(fixture("./fx/__fixtures__/login-vercel-api-key.pty.txt")))).toBe(true);
    expect(prompt.test("Paste AI Gateway API key (input hid")).toBe(false);
    expect(findAuthMethod("codex", "codex.api-key")).toMatchObject({ pty: false, secretInput: { label: "OpenAI API key" } });
  });
});

describe("validateLoopbackCallback", () => {
  const expect_ = { origin: "http://localhost:1455", port: 1455, path: "/auth/callback", state: "abc" };
  const ok = (v: string) => validateLoopbackCallback(v, expect_);

  it("accepts the address the browser landed on, localhost or 127.0.0.1, and rebuilds it on the declared origin", () => {
    expect(ok("http://localhost:1455/auth/callback?code=C0DE&state=abc")).toEqual({ ok: true, target: "http://localhost:1455/auth/callback?code=C0DE&state=abc" });
    expect(ok("  http://127.0.0.1:1455/auth/callback?state=abc&code=x \n")).toEqual({ ok: true, target: "http://localhost:1455/auth/callback?state=abc&code=x" });
  });

  it.each([
    ["another host", "http://evil.example:1455/auth/callback?state=abc"],
    ["a host that only starts like localhost", "http://localhost.evil.example:1455/auth/callback?state=abc"],
    ["credentials smuggling a host", "http://localhost:1455@evil.example/auth/callback?state=abc"],
    ["userinfo on localhost", "http://user:pw@localhost:1455/auth/callback?state=abc"],
    ["https", "https://localhost:1455/auth/callback?state=abc"],
    ["another scheme", "file:///etc/passwd"],
    ["another port", "http://localhost:8080/auth/callback?state=abc"],
    ["no port", "http://localhost/auth/callback?state=abc"],
    ["another path", "http://localhost:1455/admin?state=abc"],
    ["a wrong state", "http://localhost:1455/auth/callback?code=x&state=zzz"],
    ["no state", "http://localhost:1455/auth/callback?code=x"],
    ["two states", "http://localhost:1455/auth/callback?state=abc&state=zzz"],
    ["IPv6 loopback (not declared)", "http://[::1]:1455/auth/callback?state=abc"],
    ["not a URL", "the code is 1234"],
    ["empty", "   "],
  ])("refuses %s", (_name, value) => {
    expect(ok(value).ok).toBe(false);
  });
});
