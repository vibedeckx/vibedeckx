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
import { isCodexLoginTransportWarning } from "./codex/auth.js";

const status = JSON.parse(readFileSync(new URL("./__fixtures__/auth-status.json", import.meta.url), "utf8")) as Record<string, CliOutput>;
const lines = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8").trim().split("\n").map((l) => JSON.parse(l));

describe("auth status parsing (recorded CLI output)", () => {
  it("fx: missing auth with auth_help", () => {
    expect(getAuthSpec("fx").status.parse(status.fx_missing)).toMatchObject({ state: "missing", detail: expect.stringContaining("fx login") });
    expect(getAuthSpec("fx").status.parse(status.fx_selected_unavailable).state).toBe("missing");
  });
  it("fx: the recorded logged-in status is ok", () => {
    expect(getAuthSpec("fx").status.parse(status.fx_ok)).toEqual({ state: "ok", method: "fx login" });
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
  it("codex: an API key saved with --with-api-key (measured: stderr, exit 0)", () => {
    const out = { stdout: "", stderr: "WARNING: proceeding, even though we could not create PATH aliases\nAPI key configured - ***\nAuthentication is checked when you send a request.\n", exitCode: 0 };
    expect(getAuthSpec("codex").status.parse(out)).toEqual({ state: "ok", method: "api_key" });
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
    expect(fxMethodForSource("google")).toBe("fx.google");
    expect(fxMethodForSource("something else")).toBeUndefined();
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
  it("every method is available in-window; API-key methods expose only their label", () => {
    for (const agent of ["fx", "codex", "claude-code"] as const) {
      expect(publicMethods(getAuthSpec(agent)).every((m) => m.available)).toBe(true);
    }
    const key = publicMethods(getAuthSpec("codex")).find((m) => m.id === "codex.api-key");
    expect(key).toEqual({ id: "codex.api-key", label: "OpenAI API key", available: true, secretInput: { label: "OpenAI API key" } });
    expect(publicMethods(getAuthSpec("fx")).find((m) => m.id === "fx.codex")).not.toHaveProperty("secretInput");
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
  it("codex: the recorded 401 transport warning is not shown; other warnings are", () => {
    const provider = new CodexProvider();
    provider.onSessionCreated?.("s1", "edit");
    const warning = lines("./codex/__fixtures__/unauthenticated-app-server.jsonl").find((m) => m.method === "warning");
    expect(warning.params.message).toContain("401 Unauthorized");
    expect(provider.parseStdoutLine(JSON.stringify(warning), "s1")).toEqual([]);

    const other = { method: "warning", params: { message: "Model gpt-x is deprecated; use gpt-y." } };
    expect(provider.parseStdoutLine(JSON.stringify(other), "s1")).toEqual([{ type: "system", content: "Model gpt-x is deprecated; use gpt-y." }]);
  });
  it("codex: a 401 from something other than the model endpoint still shows", () => {
    expect(isCodexLoginTransportWarning("MCP server docs: unexpected status 401 Unauthorized, url: https://mcp.example.com/sse")).toBe(false);
    expect(isCodexLoginTransportWarning("unexpected status 401 Unauthorized, url: https://chatgpt.com/backend-api/codex/responses")).toBe(true);
    expect(isCodexLoginTransportWarning("unexpected status 500, url: wss://api.openai.com/v1/responses")).toBe(false);
  });
  it("codex: the first 401 ends the turn at once and interrupts the reconnects; the rest is dropped", () => {
    const provider = new CodexProvider();
    provider.onSessionCreated?.("s1", "edit");
    const notes = lines("./codex/__fixtures__/unauthenticated-app-server.jsonl")
      .filter((m) => m.method === "error" || m.method === "turn/completed");
    expect(notes.filter((m) => m.method === "error").length).toBeGreaterThan(3);
    const perLine = notes.map((m) => provider.parseStdoutLine(JSON.stringify(m), "s1"));
    // Everything happens on the FIRST error notification.
    const first = perLine[0];
    const interrupt = first.find((e) => e.type === "stdin_write");
    expect(interrupt && JSON.parse((interrupt as { content: string }).content)).toMatchObject({
      method: "turn/interrupt",
      params: { threadId: notes[0].params.threadId, turnId: notes[0].params.turnId },
    });
    const result = first.find((e) => e.type === "result");
    expect(result).toMatchObject({ subtype: "error", auth: { agentType: "codex", suggestedMethodId: "codex.device" } });
    expect((result as { error: string }).error).toContain("401 Unauthorized");
    // Later reconnect errors and the final turn/completed add nothing.
    expect(perLine.slice(1).flat()).toEqual([]);
  });
  it("codex: a non-401 error notification still waits for the turn's own completion", () => {
    const provider = new CodexProvider();
    provider.onSessionCreated?.("s1", "edit");
    const err = { method: "error", params: { threadId: "t", turnId: "u", willRetry: true, error: { message: "Reconnecting... 1/5", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } } } } };
    expect(provider.parseStdoutLine(JSON.stringify(err), "s1")).toEqual([]);
  });
  it("one login wording for every agent", () => {
    expect(loginErrorMessage("Codex", "codex login")).toBe(
      "Codex isn't signed in on this machine. Sign in below, or run `codex login` in a terminal on that machine as the user running the worker. Then resend your message.",
    );
  });
  it("claude-code: an expired session (recorded; different result text) is still a login error via the flag", () => {
    const provider = new ClaudeCodeProvider();
    // Recorded 2026-12-12 (claude 2.1.333) with an expired, unrefreshable OAuth credential.
    const [assistant, result] = lines("./claude-code/__fixtures__/expired-session-stream.jsonl");
    // The text alone would not be recognised — the flag is what carries it.
    expect(getAuthSpec("claude-code").classifyError(result)).toBeNull();
    expect(provider.parseStdoutLine(JSON.stringify(assistant), "s1")).toEqual([]);
    expect(provider.parseStdoutLine(JSON.stringify(result), "s1").find((e) => e.type === "result"))
      .toMatchObject({ subtype: "error", auth: { agentType: "claude-code", suggestedMethodId: "claude.claudeai" } });
    // The flag belongs to that turn only: the next failure without it is a plain error.
    const next = { type: "result", subtype: "success", is_error: true, result: "API Error: 529 overloaded" };
    expect(provider.parseStdoutLine(JSON.stringify(next), "s1").find((e) => e.type === "result")).not.toHaveProperty("auth");
    // And it is per session.
    provider.parseStdoutLine(JSON.stringify(assistant), "s2");
    expect(provider.parseStdoutLine(JSON.stringify(next), "s3").find((e) => e.type === "result")).not.toHaveProperty("auth");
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
