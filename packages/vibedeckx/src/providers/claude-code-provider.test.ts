import { WORKSPACE_INSTRUCTIONS } from "../workspace-instructions.js";
import { describe, it, expect } from "vitest";
import { ClaudeCodeProvider } from "./claude-code-provider.js";

/**
 * Background-task lifecycle parsing. Fixture lines are real stream-json
 * output captured from Claude Code 2.1.198 (`--output-format stream-json
 * --verbose`) during a run where the main agent launched a background
 * subagent (Agent tool with run_in_background: true) and was auto-resumed
 * by its completion notification.
 */
const SESSION = "test-session";

const TASK_STARTED_AGENT = JSON.stringify({
  type: "system",
  subtype: "task_started",
  task_id: "aa462d9841ec77a13",
  tool_use_id: "toolu_01M21wx2oyVzZSY4M3HWrHAv",
  description: "Sleep 15 then reply DONE",
  subagent_type: "claude",
  task_type: "local_agent",
  prompt: "Run the bash command 'sleep 15' and then reply with the single word DONE.",
  uuid: "85005f62-c256-416a-8ac9-927cf1e1afce",
  session_id: "c80619f4-511a-4dba-9a4d-4c1d499c40af",
});

const TASK_STARTED_BASH = JSON.stringify({
  type: "system",
  subtype: "task_started",
  task_id: "bjpgos1hw",
  tool_use_id: "toolu_019pZw4sw7V3r8QMWJRrtQGX",
  description: "Sleep for 15 seconds",
  task_type: "local_bash",
  uuid: "3668156d-f0e7-450c-b25d-ace30f3fa8c6",
  session_id: "c80619f4-511a-4dba-9a4d-4c1d499c40af",
});

const TASK_NOTIFICATION = JSON.stringify({
  type: "system",
  subtype: "task_notification",
  task_id: "aa462d9841ec77a13",
  tool_use_id: "toolu_01M21wx2oyVzZSY4M3HWrHAv",
  status: "completed",
  output_file: "/tmp/tasks/aa462d9841ec77a13.output",
  summary: "DONE",
  usage: { total_tokens: 16233, tool_uses: 1, duration_ms: 25961 },
  uuid: "e96b54c7-b3fd-41ed-91e4-36084cc2a24f",
  session_id: "c80619f4-511a-4dba-9a4d-4c1d499c40af",
});

const TASK_PROGRESS = JSON.stringify({
  type: "system",
  subtype: "task_progress",
  task_id: "aa462d9841ec77a13",
  tool_use_id: "toolu_01M21wx2oyVzZSY4M3HWrHAv",
  description: "Running Sleep for 15 seconds",
  subagent_type: "claude",
  usage: { total_tokens: 12864, tool_uses: 1, duration_ms: 5830 },
  last_tool_name: "Bash",
  uuid: "f5b1f1ac-cc14-4d9d-8aaa-967f48974796",
  session_id: "c80619f4-511a-4dba-9a4d-4c1d499c40af",
});

describe("ClaudeCodeProvider background-task lifecycle parsing", () => {
  const provider = new ClaudeCodeProvider();

  it("parses system/task_started (background subagent) into task_started", () => {
    const events = provider.parseStdoutLine(TASK_STARTED_AGENT, SESSION);
    expect(events).toEqual([
      {
        type: "task_started",
        taskId: "aa462d9841ec77a13",
        taskType: "local_agent",
        description: "Sleep 15 then reply DONE",
      },
    ]);
  });

  it("parses system/task_started (background bash) into task_started", () => {
    const events = provider.parseStdoutLine(TASK_STARTED_BASH, SESSION);
    expect(events).toEqual([
      {
        type: "task_started",
        taskId: "bjpgos1hw",
        taskType: "local_bash",
        description: "Sleep for 15 seconds",
      },
    ]);
  });

  it("parses system/task_notification into task_finished", () => {
    const events = provider.parseStdoutLine(TASK_NOTIFICATION, SESSION);
    expect(events).toEqual([
      { type: "task_finished", taskId: "aa462d9841ec77a13", status: "completed" },
    ]);
  });

  it("ignores system/task_progress (no ledger effect)", () => {
    expect(provider.parseStdoutLine(TASK_PROGRESS, SESSION)).toEqual([]);
  });

  it("parses system/task_updated with terminal status as redundant task_finished", () => {
    const line = JSON.stringify({
      type: "system",
      subtype: "task_updated",
      task_id: "aa462d9841ec77a13",
      patch: { status: "completed", end_time: 1783126857624 },
      uuid: "37f09ecf-3516-4e4e-a886-43999351dcdb",
      session_id: "c80619f4-511a-4dba-9a4d-4c1d499c40af",
    });
    expect(provider.parseStdoutLine(line, SESSION)).toEqual([
      { type: "task_finished", taskId: "aa462d9841ec77a13", status: "completed" },
    ]);
  });

  it("ignores system/task_updated with a non-terminal status", () => {
    const line = JSON.stringify({
      type: "system",
      subtype: "task_updated",
      task_id: "aa462d9841ec77a13",
      patch: { status: "in_progress" },
    });
    expect(provider.parseStdoutLine(line, SESSION)).toEqual([]);
  });

  it("still surfaces plain system messages with a message field", () => {
    const line = JSON.stringify({ type: "system", subtype: "info", message: "hello" });
    expect(provider.parseStdoutLine(line, SESSION)).toEqual([
      { type: "system", content: "hello" },
    ]);
  });

  // Tool results come back on `user` lines. Text results are dropped (they
  // would double the transcript for nothing), but an image result — the
  // screenshot the agent just looked at via Read/ImageView — is surfaced so
  // the conversation can show it inline. The tool name is left empty; the
  // session manager fills it from the matching tool_use entry.
  it("surfaces an image-bearing tool_result from a user line", () => {
    const content = [
      { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
    ];
    const line = JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_img", content }] },
    });
    expect(provider.parseStdoutLine(line, SESSION)).toEqual([
      { type: "tool_result", tool: "", output: JSON.stringify(content), toolUseId: "toolu_img" },
    ]);
  });

  it("still ignores text-only tool results and plain user echoes", () => {
    const textResult = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_txt", content: [{ type: "text", text: "1\tconst x = 1;" }] },
          { type: "tool_result", tool_use_id: "toolu_str", content: "(Bash completed with no output)" },
        ],
      },
    });
    expect(provider.parseStdoutLine(textResult, SESSION)).toEqual([]);
    const echo = JSON.stringify({ type: "user", message: { role: "user", content: "hello" } });
    expect(provider.parseStdoutLine(echo, SESSION)).toEqual([]);
  });

  it("ignores task events missing task_id", () => {
    const line = JSON.stringify({ type: "system", subtype: "task_notification", status: "completed" });
    expect(provider.parseStdoutLine(line, SESSION)).toEqual([]);
  });

  // Real capture from Claude Code 2.1.205 — fires on every change to the set
  // of running background tasks, including tasks launched by subagents.
  it("parses system/background_tasks_changed into task_list_changed", () => {
    const line = JSON.stringify({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [
        { task_id: "a2c8b3b8fef0c5b25", task_type: "local_agent", description: "Return OK immediately" },
        { task_id: "a0b37e04e9bcdb02a", task_type: "local_agent", description: "Return OK immediately" },
      ],
      uuid: "3b01f301-faa4-44a9-86eb-5f2d156492e8",
      session_id: "cdc13acc-4319-48b4-8003-f0fc1ac347b7",
    });
    expect(provider.parseStdoutLine(line, SESSION)).toEqual([
      { type: "task_list_changed", tasks: [
        { taskId: "a2c8b3b8fef0c5b25", taskType: "local_agent", description: "Return OK immediately" },
        { taskId: "a0b37e04e9bcdb02a", taskType: "local_agent", description: "Return OK immediately" },
      ] },
    ]);
  });

  it("parses an empty background_tasks_changed snapshot", () => {
    const line = JSON.stringify({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [],
      uuid: "8e498186-8b2f-4f04-905d-149031a578d3",
      session_id: "cdc13acc-4319-48b4-8003-f0fc1ac347b7",
    });
    expect(provider.parseStdoutLine(line, SESSION)).toEqual([
      { type: "task_list_changed", tasks: [] },
    ]);
  });

  it("ignores background_tasks_changed without a tasks array (drift guard)", () => {
    const line = JSON.stringify({ type: "system", subtype: "background_tasks_changed" });
    expect(provider.parseStdoutLine(line, SESSION)).toEqual([]);
  });

  // Real capture (2.1.205): every turn — including auto-resume turns injected
  // by background-task completions — starts with a system/init. It arrives
  // ~20ms after the previous turn's result (measured live), long before the
  // resume's first assistant event (a full LLM roundtrip later), so it is the
  // signal that cancels a grace-held completion in time.
  it("parses system/init into turn_started plus the CLI's own session id", () => {
    const line = JSON.stringify({
      type: "system",
      subtype: "init",
      session_id: "cdc13acc-4319-48b4-8003-f0fc1ac347b7",
      model: "claude-fable-5",
      cwd: "/tmp/scratch",
    });
    expect(provider.parseStdoutLine(line, SESSION)).toEqual([
      { type: "turn_started" },
      { type: "native_session_id", id: "cdc13acc-4319-48b4-8003-f0fc1ac347b7" },
    ]);
  });

  it("still emits turn_started when system/init carries no session_id", () => {
    const line = JSON.stringify({ type: "system", subtype: "init" });
    expect(provider.parseStdoutLine(line, SESSION)).toEqual([{ type: "turn_started" }]);
  });

  it("omits --mcp-config when no cross-remote config is given", () => {
    const provider = new ClaudeCodeProvider();
    const config = provider.buildSpawnConfig("/tmp", "edit");
    expect(config.args).not.toContain("--mcp-config");
  });

  it("appends --mcp-config with the cross-remote server when given", () => {
    const provider = new ClaudeCodeProvider();
    const config = provider.buildSpawnConfig("/tmp", "edit", {
      url: "https://app.example.com/api/cross-remote-mcp",
      token: "tok",
    });

    const flagIndex = config.args.indexOf("--mcp-config");
    expect(flagIndex).toBeGreaterThan(-1);

    const blob = JSON.parse(config.args[flagIndex + 1]);
    expect(blob.mcpServers["cross-remote"].url).toBe("https://app.example.com/api/cross-remote-mcp");
    expect(blob.mcpServers["cross-remote"].headers.Authorization).toBe("Bearer tok");
    // Nothing to allowlist without the session tools.
    expect(config.args).not.toContain("--allowedTools");
  });

  it("carries both MCP servers in one --mcp-config and allowlists the session tools", () => {
    const config = new ClaudeCodeProvider().buildSpawnConfig(
      "/tmp",
      "plan",
      { url: "https://app.example.com/api/cross-remote-mcp", token: "cross-tok" },
      null,
      { url: "http://127.0.0.1:5173/api/session-mcp", token: "session-tok" },
    );

    const blob = JSON.parse(config.args[config.args.indexOf("--mcp-config") + 1]);
    expect(Object.keys(blob.mcpServers).sort()).toEqual(["cross-remote", "vibedeckx"]);
    expect(blob.mcpServers.vibedeckx.url).toBe("http://127.0.0.1:5173/api/session-mcp");
    expect(blob.mcpServers.vibedeckx.headers.Authorization).toBe("Bearer session-tok");
    expect(config.args[config.args.indexOf("--allowedTools") + 1].split(",")).toEqual([
      "mcp__vibedeckx__propose_schedule",
      "mcp__vibedeckx__propose_task",
      "mcp__vibedeckx__list_tasks",
      "mcp__vibedeckx__get_task",
      "mcp__vibedeckx__propose_task_update",
      "mcp__vibedeckx__list_projects",
    ]);
    const hint = config.args[config.args.indexOf("--append-system-prompt") + 1];
    expect(hint).toContain("mcp__vibedeckx__propose_task_update");
  });

  it("injects the session tools alone when there is no cross-remote config", () => {
    const config = new ClaudeCodeProvider().buildSpawnConfig("/tmp", "edit", undefined, null, {
      url: "http://127.0.0.1:5173/api/session-mcp",
      token: "session-tok",
    });

    const blob = JSON.parse(config.args[config.args.indexOf("--mcp-config") + 1]);
    expect(Object.keys(blob.mcpServers)).toEqual(["vibedeckx"]);
  });

  it("states the scheduling rule in the system prompt when the session tool is mounted", () => {
    const config = new ClaudeCodeProvider().buildSpawnConfig("/tmp", "edit", undefined, null, {
      url: "http://127.0.0.1:5173/api/session-mcp",
      token: "session-tok",
    });

    const hint = config.args[config.args.indexOf("--append-system-prompt") + 1];
    expect(hint).toContain("mcp__vibedeckx__propose_schedule");
    expect(hint).toContain(WORKSPACE_INSTRUCTIONS);
  });

  it("allowlists and describes only the proposals for a worker's proposals-only config", () => {
    const config = new ClaudeCodeProvider().buildSpawnConfig("/tmp", "plan", undefined, null, {
      url: "http://127.0.0.1:5173/api/session-mcp", token: "session-tok", proposalsOnly: true,
    });

    const blob = JSON.parse(config.args[config.args.indexOf("--mcp-config") + 1]);
    // The flag is ours, not part of the CLI's server config.
    expect(blob.mcpServers.vibedeckx.proposalsOnly).toBeUndefined();
    expect(config.args[config.args.indexOf("--allowedTools") + 1])
      .toBe("mcp__vibedeckx__propose_schedule,mcp__vibedeckx__propose_task");
    const hint = config.args[config.args.indexOf("--append-system-prompt") + 1];
    expect(hint).toContain("mcp__vibedeckx__propose_task");
    expect(hint).not.toContain("list_tasks");
  });

  it("says nothing about scheduling when the session tool is absent", () => {
    // Advertising a tool the session doesn't have would be worse than silence.
    const config = new ClaudeCodeProvider().buildSpawnConfig("/tmp", "edit");
    const hint = config.args[config.args.indexOf("--append-system-prompt") + 1];
    // The workspace rules don't depend on any tool, so they are still there.
    expect(hint).toBe(WORKSPACE_INSTRUCTIONS);
  });

  // The frame shape is the contract with the CLI, verified live against
  // claude 2.1.238: it answers control_response success, empties its task
  // list, and the process really dies. A typo here fails silently — the CLI
  // just ignores an unknown control_request.
  it("formats stop_task as the Agent SDK control_request", () => {
    const provider = new ClaudeCodeProvider();
    expect(JSON.parse(provider.formatStopBackgroundTask("bia7w8yz2", "s1"))).toEqual({
      type: "control_request",
      request_id: "stop_task-bia7w8yz2",
      request: { subtype: "stop_task", task_id: "bia7w8yz2" },
    });
  });
});

/**
 * Turn-ending result lines. The failure shape is real output from Claude Code
 * with an invalid ANTHROPIC_API_KEY (2026-11-01): auth and usage-limit errors
 * arrive as `subtype: "success"` with `is_error: true`, not as `subtype: "error"`.
 */
describe("ClaudeCodeProvider result parsing", () => {
  const provider = new ClaudeCodeProvider();
  const parse = (line: object) => provider.parseStdoutLine(JSON.stringify(line), SESSION);

  it("treats is_error: true as a failed turn carrying the result text", () => {
    expect(parse({
      type: "result", subtype: "success", is_error: true, result: "Invalid API key · Fix external API key",
      terminal_reason: "api_error", duration_ms: 12, total_cost_usd: 0,
    })).toEqual([{ type: "result", subtype: "error", error: "Invalid API key · Fix external API key", duration_ms: 12, cost_usd: undefined }]);
  });

  it("names the terminal reason when an is_error result has no text", () => {
    expect(parse({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "api_error" }))
      .toEqual([expect.objectContaining({ type: "result", subtype: "error", error: "Claude Code ended the turn with an error (api_error)" })]);
  });

  it("keeps the legacy subtype: error shape, with the error once (on the result, not as a second event)", () => {
    expect(parse({ type: "result", subtype: "error", error: "boom" }))
      .toEqual([expect.objectContaining({ type: "result", subtype: "error", error: "boom" })]);
  });

  it("leaves an ordinary success alone and does not copy its text into error", () => {
    expect(parse({ type: "result", subtype: "success", is_error: false, result: "Hello", duration_ms: 5 }))
      .toEqual([{ type: "result", subtype: "success", error: undefined, duration_ms: 5, cost_usd: undefined }]);
  });
});
