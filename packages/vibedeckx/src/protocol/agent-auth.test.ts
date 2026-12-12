import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { CliOutput } from "./agent-auth.js";
import { publicMethods } from "./agent-auth.js";
import { getAuthSpec } from "./auth-specs.js";
import { createFxAuthSpec, fxMethodForSource } from "./fx/auth.js";
import { ClaudeCodeProvider } from "../providers/claude-code-provider.js";
import { CodexProvider } from "../providers/codex-provider.js";
import { FxProvider } from "../providers/fx-provider.js";
import { loginErrorMessage } from "./agent-auth.js";

const status = JSON.parse(readFileSync(new URL("./__fixtures__/auth-status.json", import.meta.url), "utf8")) as Record<string, CliOutput>;
const lines = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8").trim().split("\n").map((l) => JSON.parse(l));

describe("auth status parsing (recorded CLI output)", () => {
  it("fx: missing auth with auth_help", () => {
    expect(getAuthSpec("fx").status.parse(status.fx_missing)).toMatchObject({ state: "missing", detail: expect.stringContaining("fx login") });
    expect(getAuthSpec("fx").status.parse(status.fx_selected_unavailable).state).toBe("missing");
  });
  it("fx: a status without a login hint counts as ok", () => {
    expect(getAuthSpec("fx").status.parse({ stdout: '{"kind":"status","auth":"fx_login"}', stderr: "", exitCode: 0 })).toEqual({ state: "ok", method: "fx_login" });
  });
  it("fx: unparseable output is unknown, never ok", () => {
    expect(getAuthSpec("fx").status.parse({ stdout: "", stderr: "boom", exitCode: 1 }).state).toBe("unknown");
  });
  it("codex: 'Not logged in' is on stderr with empty stdout", () => {
    expect(status.codex_missing.stdout).toBe("");
    expect(getAuthSpec("codex").status.parse(status.codex_missing)).toEqual({ state: "missing" });
  });
  it("codex: logged in using ChatGPT", () => {
    expect(getAuthSpec("codex").status.parse(status.codex_ok)).toEqual({ state: "ok", method: "chatgpt" });
  });
  it("claude: loggedIn false / true", () => {
    expect(getAuthSpec("claude-code").status.parse(status.claude_missing).state).toBe("missing");
    expect(getAuthSpec("claude-code").status.parse(status.claude_ok)).toMatchObject({ state: "ok", method: "claude.ai" });
  });
});

describe("classifyError", () => {
  it("fx: recorded initialize failure → vercel unless the configured provider says otherwise", () => {
    const original = lines("./fx/__fixtures__/unauthenticated.jsonl").find((r) => r.direction === "stdout").message.error.message;
    expect(createFxAuthSpec(() => undefined).classifyError(original)).toEqual({ suggestedMethodId: "fx.vercel-device" });
    expect(createFxAuthSpec(() => "grok").classifyError(original)).toEqual({ suggestedMethodId: "fx.grok" });
    expect(createFxAuthSpec(() => "codex").classifyError(original)).toEqual({ suggestedMethodId: "fx.codex" });
    expect(createFxAuthSpec(() => undefined).classifyError("Run fx login to reconnect")).toEqual({});
    expect(createFxAuthSpec(() => undefined).classifyError("-32600: Invalid request")).toBeNull();
  });
  it("fx: provider names map to methods", () => {
    expect(fxMethodForSource("gateway")).toBe("fx.vercel-device");
    expect(fxMethodForSource("google")).toBeUndefined();
  });
  it("claude: recorded authentication_failed result", () => {
    const [assistant, result] = lines("./claude-code/__fixtures__/unauthenticated-stream.jsonl");
    expect(getAuthSpec("claude-code").classifyError(assistant)).toEqual({ suggestedMethodId: "claude.claudeai" });
    expect(getAuthSpec("claude-code").classifyError(result)).toEqual({ suggestedMethodId: "claude.claudeai" });
    expect(getAuthSpec("claude-code").classifyError("API Error: 529 overloaded")).toBeNull();
  });
  it("codex: recorded 401 turn failure", () => {
    const completed = lines("./codex/__fixtures__/unauthenticated-app-server.jsonl").find((m) => m.method === "turn/completed");
    expect(getAuthSpec("codex").classifyError(completed.params.turn.error)).toEqual({ suggestedMethodId: "codex.device" });
    expect(getAuthSpec("codex").classifyError({ message: "stream disconnected", codexErrorInfo: { other: { httpStatusCode: 500 } } })).toBeNull();
  });
  it("browser-callback methods are listed but not available", () => {
    expect(publicMethods(getAuthSpec("fx")).find((m) => m.id === "fx.codex")?.available).toBe(false);
    expect(publicMethods(getAuthSpec("codex")).find((m) => m.id === "codex.device")?.available).toBe(true);
  });
});

describe("providers put `auth` on the login failure", () => {
  it("claude-code result", () => {
    const provider = new ClaudeCodeProvider();
    const events = lines("./claude-code/__fixtures__/unauthenticated-stream.jsonl")
      .flatMap((m) => provider.parseStdoutLine(JSON.stringify(m), "s1"));
    const result = events.find((e) => e.type === "result");
    expect(result).toMatchObject({ subtype: "error", error: "Not logged in · Please run /login", auth: { agentType: "claude-code", suggestedMethodId: "claude.claudeai" } });
  });
  it("claude-code drops the synthetic 'Not logged in' assistant line (the error entry says it)", () => {
    const provider = new ClaudeCodeProvider();
    const [assistant] = lines("./claude-code/__fixtures__/unauthenticated-stream.jsonl");
    expect(provider.parseStdoutLine(JSON.stringify(assistant), "s1")).toEqual([]);
  });
  it("fx handshake failure carries fx's own words without the JSON-RPC code", () => {
    const provider = new FxProvider();
    provider.onSessionCreated("s1", "edit");
    provider.getInitializationMessages("s1", { cwd: "/tmp" });
    const response = lines("./fx/__fixtures__/unauthenticated.jsonl").find((r) => r.direction === "stdout").message;
    const result = provider.parseStdoutLine(JSON.stringify(response), "s1").find((e) => e.type === "result");
    expect(result).toMatchObject({ subtype: "error", restartRequired: true, auth: { agentType: "fx" } });
    expect(result?.type === "result" && result.error).toBe(response.error.message.replace(/^-?\d+:\s*/, ""));
    expect(result?.type === "result" && result.error).not.toMatch(/^-?\d+:/);
  });
  it("one login wording for every agent", () => {
    expect(loginErrorMessage("Codex", "codex login")).toBe(
      "Codex isn't signed in on this machine. Sign in below, or run `codex login` in a terminal on that machine as the user running the worker. Then resend your message.",
    );
  });
  it("codex turn/completed", () => {
    const provider = new CodexProvider();
    provider.onSessionCreated?.("s1", "edit");
    const events = lines("./codex/__fixtures__/unauthenticated-app-server.jsonl")
      .filter((m) => m.method === "turn/completed")
      .flatMap((m) => provider.parseStdoutLine(JSON.stringify(m), "s1"));
    expect(events.find((e) => e.type === "result")).toMatchObject({ subtype: "error", auth: { agentType: "codex", suggestedMethodId: "codex.device" } });
  });
});
