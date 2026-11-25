import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compatRequired } from "./runner.js";
import { FxProvider } from "../../providers/fx-provider.js";
import { buildPrompt, withFxPlanModeInstructions } from "../fx/codec.js";
import { RESPONSE_LANGUAGE_HINT_ABOVE } from "../../response-language-hint.js";
import { buildRemoteGrantContext } from "../../cross-remote-grant-context.js";
import type { RemoteServer } from "../../storage/types.js";
import type { ContentPart } from "../../agent-types.js";

const available = new FxProvider().detectBinary();
if (!available && compatRequired()) throw new Error("VIBEDECKX_COMPAT_REQUIRED=1 but no fx binary available");

/**
 * fx rejects a final answer whose language differs from the one it infers for
 * the whole prompt (`ResponseLanguageMismatch`). The hub appends English
 * context blocks to user messages; without the response-language hint a short
 * Chinese question plus such a block reads as English and the turn fails.
 * Guards the hint against fx upgrades changing the detector.
 */
const QUESTION = "你好，用一句话介绍一下你自己，不要调用任何工具。";

const JAPANESE_REQUEST = "请用日语回答：用一句话介绍一下你自己，不要调用任何工具。";

/** The real block for one granted exec-tier machine, so a builder that drops the hint fails here. */
async function vremotes(): Promise<string> {
  const server: RemoteServer = { id: "8629d781-b09d-4e8b-a5a3-96cbc860e115", name: "Mac", status: "connected",
    cross_remote_access: "exec", created_at: "", updated_at: "" };
  const block = await buildRemoteGrantContext({
    sessionRemoteGrants: { list: async () => [server.id] },
    remoteServers: { getById: async () => server },
  } as unknown as Parameters<typeof buildRemoteGrantContext>[0], "lang", undefined);
  expect(block).toContain(RESPONSE_LANGUAGE_HINT_ABOVE);
  return block!;
}

async function ask(content: string | ContentPart[]): Promise<{ error?: string; stopReason?: string; text: string }> {
  const cwd = mkdtempSync(join(tmpdir(), "fx-lang-live-"));
  const provider = new FxProvider();
  provider.onSessionCreated("lang", "edit");
  const config = provider.buildSpawnConfig(cwd, "edit");
  const child = spawn(config.command, config.args, { cwd, env: { ...process.env, ...config.env }, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.resume();
  const send = (message: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  let text = "";
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`fx timed out; partial reply: ${text}`)), 110_000);
      child.on("exit", () => reject(new Error("fx exited before the prompt completed")));
      createInterface({ input: child.stdout }).on("line", line => {
        if (!line.trim()) return;
        const m = JSON.parse(line);
        if (m.id === 1) send({ id: 2, method: "session/new", params: { cwd, mcpServers: [] } });
        else if (m.id === 2) {
          if (m.error) { clearTimeout(timer); reject(new Error(JSON.stringify(m.error))); return; }
          child.stdin.write(buildPrompt(3, m.result.sessionId, content));
        } else if (m.id === 3) {
          clearTimeout(timer);
          resolve(m.error ? { error: `${m.error.code}: ${m.error.message}`, text } : { stopReason: m.result?.stopReason, text });
        } else if (m.method === "session/update" && m.params?.update?.sessionUpdate === "agent_message_chunk") {
          text += m.params.update.content?.text ?? "";
        } else if (m.method === "session/request_permission") {
          send({ id: m.id, result: { outcome: { outcome: "cancelled" } } });
        }
      });
      send({ id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
    });
  } finally {
    child.kill();
    rmSync(cwd, { recursive: true, force: true });
  }
}

type Reply = Awaited<ReturnType<typeof ask>>;
const reply = (r: Reply) => r.text.replace(/\[context\][^\n]*\n?/g, "");
/** A cancelled or errored prompt is a failed turn in production, whatever text streamed before it. */
const completed = (r: Reply) => {
  expect(r.error).toBeUndefined();
  expect(r.stopReason, `fx stopped: ${r.stopReason}; reply: ${r.text}`).toBe("end_turn");
};
const answeredInChinese = (r: Reply) => {
  completed(r);
  expect(reply(r)).toMatch(/\p{Script=Han}/u);
};
const answeredInJapanese = (r: Reply) => {
  completed(r);
  expect(reply(r)).toMatch(/[\p{Script=Hiragana}\p{Script=Katakana}]/u);
};

describe.skipIf(!available)("fx response language with hub context blocks", () => {
  it("answers a Chinese question in Chinese when an English <vremotes> block follows it", async () => {
    answeredInChinese(await ask(`${QUESTION}\n\n${await vremotes()}`));
  });

  it("answers in the language the user asks for, not the one they wrote in, with <vremotes>", async () => {
    answeredInJapanese(await ask(`${JAPANESE_REQUEST}\n\n${await vremotes()}`));
  });

  it("answers a Chinese question in Chinese under the plan-mode instructions", async () => {
    answeredInChinese(await ask(withFxPlanModeInstructions(QUESTION)));
  });

  it("answers in the language the user asks for under the plan-mode instructions", async () => {
    answeredInJapanese(await ask(withFxPlanModeInstructions(JAPANESE_REQUEST)));
  });
});
