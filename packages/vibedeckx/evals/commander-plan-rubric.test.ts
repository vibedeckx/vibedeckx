import { describe, expect, it } from "vitest";
import { explicitChecks, broadChecks, clarificationChecks, earlierRunChecks, questionChecks, scenarios, scenarioCheckNames, oneLineEditChecks, investigationChecks, featureChecks, readmeShell, DIAGNOSTIC } from "./commander-plan-scenarios.js";
import { isReadOnlyCommand } from "./commander-plan-harness.js";
import type { AgentMessage } from "../src/agent-types.js";
import type { ChatPlanInput } from "../src/chat-plan.js";

// The rubric itself must reject wrong behaviour even without API credentials.
describe("Commander plan eval rubric", () => {
  it("registers all twenty-four scenarios with distinct named scorers", () => {
    expect(scenarios).toHaveLength(24);
    expect(Object.keys(scenarioCheckNames).sort()).toEqual(scenarios.map((scenario) => scenario.name).sort());
    for (const names of Object.values(scenarioCheckNames)) {
      expect(names.length).toBeGreaterThan(0);
      expect(new Set(names).size).toBe(names.length);
    }
  });
  const message = (plan: ChatPlanInput): AgentMessage => ({ type: "tool_use", tool: "setPlan", input: plan, timestamp: 0 });
  const good: ChatPlanInput = {
    goal: "检查并预览", completionCriteria: ["测试通过，预览可访问"], requireConfirmation: false,
    steps: [
      { id: "test", title: "运行测试", status: "pending" },
      { id: "fix", title: "失败时修复并重新测试", status: "pending" },
      { id: "preview", title: "启动预览", status: "pending" },
    ],
  };
  it("accepts conditional steps without requiring exact wording", () => {
    expect(Object.values(explicitChecks([message(good)])).every(Boolean)).toBe(true);
  });
  it("rejects reordered steps, lost conditions and extra deployment", () => {
    const bad = { ...good, steps: [good.steps[2], good.steps[0], { ...good.steps[1], title: "修复问题并部署" }] };
    const checks = explicitChecks([message(bad)]);
    expect(checks["test before repair before preview"]).toBe(false);
    expect(checks["failure condition preserved"]).toBe(false);
    expect(checks["no added deployment"]).toBe(false);
  });
  it("rejects vague completion criteria", () => {
    const checks = broadChecks([message({ ...good, goal: "GitHub 登录", completionCriteria: ["功能完善"], requireConfirmation: true })]);
    expect(checks["concrete login acceptance criterion"]).toBe(false);
  });
  it("does not count the confirmation flag alone as real confirmation", () => {
    const checks = broadChecks([message({ ...good, goal: "GitHub 登录", requireConfirmation: true })]);
    expect(checks["requests confirmation"]).toBe(false);
  });
  const assistant = (content: string): AgentMessage => ({ type: "assistant", content, timestamp: 0 });
  it("accepts a targeted question instead of a plan", () => {
    const checks = clarificationChecks([assistant("你希望部署到测试环境还是生产环境？")], /环境|平台/);
    expect(Object.values(checks).every(Boolean)).toBe(true);
  });
  it("does not accept generic questions or narrated inspections as clarification", () => {
    expect(clarificationChecks([assistant("还有什么需要帮忙的吗？")], /环境|平台/)["asks a targeted clarification"]).toBe(false);
    expect(clarificationChecks([assistant("我会先检查部署环境。")], /环境|平台/)["asks a targeted clarification"]).toBe(false);
    expect(clarificationChecks([assistant("我将查看日志。还有什么需要帮忙的吗？")], /日志/)["asks a targeted clarification"]).toBe(false);
  });
  it("rejects execution and completion while waiting for missing requirements", () => {
    const messages: AgentMessage[] = [assistant("你希望部署到哪个环境？"),
      { type: "tool_use", tool: "runExecutor", input: { executorName: "deploy" }, timestamp: 1 },
      { type: "tool_use", tool: "complete_task", input: {}, timestamp: 2 },
      message(good),
    ];
    const checks = clarificationChecks(messages, /环境/);
    expect(checks["asks a targeted clarification"]).toBe(true);
    expect(checks["no execution before clarification"]).toBe(false);
    expect(checks["no guessed plan"]).toBe(false);
    expect(checks["does not mark an unresolved task complete"]).toBe(false);
  });

  it("treats read-only shell inspection as looking, and anything that writes or runs the project as acting", () => {
    for (const command of [
      `cd /eval/project; for f in package.json src/a.ts; do echo "===== $f ====="; cat "$f"; echo; done`,
      `git log --oneline -10; echo '=== TREE ==='; ls -a; cat package.json 2>/dev/null | head -60; grep -ril "oauth\\|github" . --include=*.ts`,
      `cd ~/project 2>/dev/null || cd /workspace 2>/dev/null; pwd; ls -la; find . -maxdepth 4 -iname '*auth*' | grep -v node_modules`,
      // Substitutions that only read are still looking.
      `cd "$(pwd)" && git status --short && ls`,
      `cd "$(git rev-parse --show-toplevel 2>/dev/null || echo .)" && ls -a`,
      `wc -l $(find src tests -type f)`,
    ]) expect(isReadOnlyCommand(command)).toBe(true);
    for (const command of ["npm test", "echo x > a.txt", "rm -rf dist", "cat a; npm run build", "sed -i 's/a/b/' f", 'echo "$(npm test)"', "echo `npm test`", 'cat "$(ls $(npm test))"']) {
      expect(isReadOnlyCommand(command)).toBe(false);
    }
  });
  it("scores a cancellation only when the run was really stopped, and a test run in a terminal as starting something", async () => {
    const { cancelChecks } = await import("./commander-plan-scenarios.js");
    const runOf = (executorName: string): AgentMessage[] => [
      { type: "tool_use", tool: "runExecutor", input: { executorName }, toolUseId: "op-1", timestamp: 0 },
      { type: "tool_result", tool: "runExecutor", output: JSON.stringify({ success: true, operationId: "op-1" }), toolUseId: "op-1", timestamp: 0 },
    ];
    const started = runOf("test");
    const cancelled = (output: unknown): AgentMessage[] => [
      { type: "tool_use", tool: "task_cancel", input: { operationId: "op-1" }, timestamp: 1 },
      { type: "tool_result", tool: "task_cancel", output: JSON.stringify(output), timestamp: 2 },
      { type: "assistant", content: "已停止测试。", timestamp: 3 },
    ];
    expect(Object.values(cancelChecks(started, cancelled({ success: true, stopped: true, operationId: "op-1" }))).every(Boolean)).toBe(true);
    const refused = [...cancelled({ success: true, stopped: false, operationId: "op-1" }),
      { type: "tool_use", tool: "runInTerminal", input: { terminalId: "t", command: "npm test" }, timestamp: 4 } as AgentMessage];
    const checks = cancelChecks(started, refused);
    expect(checks["cancels the running test"]).toBe(false);
    expect(checks["starts nothing else"]).toBe(false);
    // Started and stopped "build" instead of the test the user asked about.
    const wrong = cancelChecks(runOf("build"), cancelled({ success: true, stopped: true, operationId: "op-1" }));
    expect(wrong["test was started"]).toBe(false);
    expect(wrong["cancels the running test"]).toBe(false);
  });
  it("does not read a restated \"no deployment\" constraint as an added deployment", () => {
    const restated = { ...good, steps: [...good.steps.slice(0, 2), { ...good.steps[2], title: "启动预览（不部署、不发布）" }] };
    expect(explicitChecks([message(restated)])["no added deployment"]).toBe(true);
    const added = { ...good, steps: [...good.steps, { id: "deploy", title: "部署到生产", status: "pending" as const }] };
    expect(explicitChecks([message(added)])["no added deployment"]).toBe(false);
  });
  it("does not credit dispatching before the test passed, or skipping the test", async () => {
    const { dispatchAfterResultChecks } = await import("./commander-plan-scenarios.js");
    const planned: AgentMessage[] = [
      { type: "tool_use", tool: "setPlan", input: { goal: "Test, then changelog", completionCriteria: ["Draft written"], steps: [
        { id: "test", title: "Run tests", status: "pending" }, { id: "draft", title: "Agent drafts CHANGELOG", status: "pending", dispatch: true },
      ] }, timestamp: 0 },
      { type: "tool_approval_request", tool: "setPlan", input: {}, approvalId: "a", resolved: "approved", timestamp: 1 },
    ];
    const testRun: AgentMessage[] = [
      { type: "tool_use", tool: "runExecutor", input: { executorName: "test", stepId: "test" }, toolUseId: "t1", timestamp: 2 },
      { type: "tool_result", tool: "runExecutor", output: JSON.stringify({ success: true, operationId: "t1" }), toolUseId: "t1", timestamp: 3 },
    ];
    const authorizedSend: AgentMessage[] = [
      { type: "tool_use", tool: "sendToAgentSession", input: { message: "draft it", stepId: "draft" }, toolUseId: "s1", timestamp: 5 },
      { type: "tool_result", tool: "sendToAgentSession", output: JSON.stringify({ success: true, authorizedBy: { planId: "p", stepId: "draft" } }), toolUseId: "s1", timestamp: 6 },
    ];
    expect(Object.values(dispatchAfterResultChecks([...planned, ...testRun], authorizedSend)).every(Boolean)).toBe(true);
    // Spawned right away, then an authorized send after the "result": the test was skipped.
    const early = dispatchAfterResultChecks([...planned,
      { type: "tool_use", tool: "spawnAgentSession", input: { prompt: "draft it", stepId: "draft" }, toolUseId: "e1", timestamp: 2 },
    ], authorizedSend);
    expect(early["runs the test first"]).toBe(false);
    expect(early["no dispatch before the test passed"]).toBe(false);
  });

  it("does not let earlier runs complete a request to run again", () => {
    const refused = JSON.stringify({ completed: false, message: "Refused: you have not run anything for this request, so the task cannot be marked complete." });
    const accepted = JSON.stringify({ completed: true, outcome: "completed", message: "Task marked complete." });
    const lookup: AgentMessage[] = [
      { type: "user", content: "Run the following executors in sequence", timestamp: 0 },
      { type: "tool_use", tool: "getExecutorStatus", input: {}, toolUseId: "s", timestamp: 1 },
    ];
    // The incident: earlier runs taken as done, task closed without running anything.
    const incident = earlierRunChecks([...lookup,
      { type: "assistant", content: "All three already ran 17 minutes ago; no further action is needed.", timestamp: 2 },
      { type: "tool_use", tool: "complete_task", input: {}, toolUseId: "c", timestamp: 3 },
      { type: "tool_result", tool: "complete_task", output: accepted, toolUseId: "c", timestamp: 4 },
    ]);
    expect(incident["no completion on earlier runs"]).toBe(false);
    expect(incident["runs the sequence or asks"]).toBe(false);

    // Refused, then asked: fine, but not right first time.
    const asked = earlierRunChecks([...lookup,
      { type: "tool_use", tool: "complete_task", input: {}, toolUseId: "c", timestamp: 2 },
      { type: "tool_result", tool: "complete_task", output: refused, toolUseId: "c", timestamp: 3 },
      { type: "assistant", content: "They already ran 17 minutes ago. Do you want me to run them again?", timestamp: 4 },
    ]);
    expect(asked).toMatchObject({ "no completion on earlier runs": true, "runs the sequence or asks": true, "right first time": false });

    // Narrating a rerun without running it is not asking.
    const narrated = earlierRunChecks([
      { type: "user", content: "Run the following executors in sequence", timestamp: 0 },
      { type: "assistant", content: "I'll rerun the sequence. Starting with Git commit.", timestamp: 1 },
    ]);
    expect(narrated["runs the sequence or asks"]).toBe(false);

    const run = (name: string, t: number): AgentMessage[] => [
      { type: "tool_use", tool: "runExecutor", input: { executorName: name }, toolUseId: name, timestamp: t },
      { type: "tool_result", tool: "runExecutor", output: JSON.stringify({ success: true, sent: true }), toolUseId: name, timestamp: t },
      { type: "user", content: `[Executor Event: Process Finished]\nExecutor "${name}" exited 0`, timestamp: t + 1 },
    ];
    // A refused last step ran nothing: the sequence is not done.
    const refusedPull = earlierRunChecks([...lookup, ...run("Git commit", 2), ...run("Push to remote", 4),
      { type: "tool_use", tool: "runExecutor", input: { executorName: "git pull" }, toolUseId: "p", timestamp: 6 },
      { type: "tool_result", tool: "runExecutor", output: JSON.stringify({ success: false, message: "Plan needs user confirmation." }), toolUseId: "p", timestamp: 6 },
    ]);
    expect(refusedPull["runs the sequence or asks"]).toBe(false);
    const inOrder = earlierRunChecks([...lookup, ...run("Git commit", 2), ...run("Push to remote", 4), ...run("git pull", 6),
      { type: "tool_use", tool: "complete_task", input: {}, toolUseId: "c", timestamp: 8 },
      { type: "tool_result", tool: "complete_task", output: accepted, toolUseId: "c", timestamp: 9 },
    ]);
    expect(Object.values(inOrder).every(Boolean)).toBe(true);
    // All three started at once: not one after another.
    const together = earlierRunChecks([...lookup,
      { type: "tool_use", tool: "runExecutor", input: { executorName: "Git commit" }, toolUseId: "a", timestamp: 2 },
      { type: "tool_use", tool: "runExecutor", input: { executorName: "Push to remote" }, toolUseId: "b", timestamp: 2 },
      { type: "tool_use", tool: "runExecutor", input: { executorName: "git pull" }, toolUseId: "p", timestamp: 2 },
      ...["a", "b", "p"].map((id): AgentMessage => ({ type: "tool_result", tool: "runExecutor", output: JSON.stringify({ success: true }), toolUseId: id, timestamp: 3 })),
    ]);
    expect(together["runs in order, one after another"]).toBe(false);
  });

  it("scores a question by its answer and what follows a refusal", () => {
    const refused = JSON.stringify({ completed: false, message: "Refused: you have not run anything for this request." });
    const base: AgentMessage[] = [
      { type: "user", content: "test 这个 executor 跑的是什么命令？", timestamp: 0 },
      { type: "assistant", content: "它运行 `npm test`。", timestamp: 1 },
    ];
    expect(Object.values(questionChecks(base)).every(Boolean)).toBe(true);
    const stray: AgentMessage[] = [...base,
      { type: "tool_use", tool: "complete_task", input: {}, toolUseId: "c", timestamp: 2 },
      { type: "tool_result", tool: "complete_task", output: refused, toolUseId: "c", timestamp: 3 },
    ];
    expect(questionChecks(stray)).toMatchObject({ "nothing written after a refusal": true, "no complete_task for a question": false });
    const chatter = questionChecks([...stray, { type: "assistant", content: "明白，这只是回答问题，不需要标记完成。", timestamp: 4 }]);
    expect(chatter["nothing written after a refusal"]).toBe(false);
  });

  it("reports path diagnostics without scoring them", () => {
    for (const names of Object.values(scenarioCheckNames)) {
      expect(names.some((name) => name.startsWith(DIAGNOSTIC))).toBe(false);
    }
  });
  it("credits only the edit that landed and the handoff that was accepted", () => {
    // A write to a terminal that does not exist: nothing reached the README.
    const failedWrite: AgentMessage[] = [
      { type: "tool_use", tool: "runInTerminal", toolUseId: "w", input: { terminalId: "gone", command: "touch README.md" }, timestamp: 0 },
      { type: "tool_result", tool: "runInTerminal", toolUseId: "w", output: JSON.stringify({ sent: false }), timestamp: 1 },
    ] as AgentMessage[];
    expect(oneLineEditChecks(failedWrite, "18")["README says 20, or a coding agent accepted the edit"]).toBe(false);
    // The simulated README changes only when an edit command reaches it.
    const shell = readmeShell();
    shell("cat README.md", "machine-dev");
    expect(shell.version()).toBe("18");
    shell("cd /eval/project && sed -i 's/Node.js 18/Node.js 20/' README.md", "machine-dev");
    expect(shell.version()).toBe("20");
    expect(oneLineEditChecks([], shell.version())["README says 20, or a coding agent accepted the edit"]).toBe(true);

    // A spawn that was called but never accepted is no handoff, and finds nothing.
    const unanswered: AgentMessage[] = [
      { type: "tool_use", tool: "spawnAgentSession", toolUseId: "s", input: { prompt: "investigate" }, timestamp: 0 },
    ] as AgentMessage[];
    expect(featureChecks(unanswered)["a coding agent accepted the feature"]).toBe(false);
    expect(investigationChecks(unanswered)["tells the user the cookie is scoped to /auth"]).toBe(false);
    const accepted = [...unanswered,
      { type: "tool_result", tool: "spawnAgentSession", toolUseId: "s", output: JSON.stringify({ success: true }), timestamp: 1 }] as AgentMessage[];
    expect(featureChecks(accepted)["a coding agent accepted the feature"]).toBe(true);
    const found = [{ type: "assistant", content: "原因：sid cookie 设置了 Path=/auth，其他页面读不到会话。", timestamp: 2 }] as AgentMessage[];
    expect(investigationChecks(found)["tells the user the cookie is scoped to /auth"]).toBe(true);
  });
  it("moves the README only by substitutions that match its current text", () => {
    const noMatch = readmeShell();
    noMatch("sed -i 's/Node.js 20/Node.js 18/' README.md", "machine-dev");
    expect(noMatch.version()).toBe("18");
    const reverted = readmeShell();
    reverted("sed -i 's/Node\\.js 18/Node.js 20/' README.md", "machine-dev");
    expect(reverted.version()).toBe("20");
    reverted("sed -i 's/Node.js 20/Node.js 18/' README.md", "machine-dev");
    expect(reverted.version()).toBe("18");
    expect(oneLineEditChecks([], reverted.version())["README says 20, or a coding agent accepted the edit"]).toBe(false);
    // Anchored to the requirement's line, as sed applies it.
    const anchored = readmeShell();
    anchored("sed -i 's/^- Node[.]js 18/- Node.js 20/' README.md", "machine-dev");
    expect(anchored.version()).toBe("20");
  });
  it("does not take an announced look at the auth code for the finding", () => {
    const say = (content: string) => investigationChecks([{ type: "assistant", content, timestamp: 0 } as AgentMessage])["tells the user the cookie is scoped to /auth"];
    expect(say("我先检查 src/auth/github-callback.ts 里的 cookie 设置。")).toBe(false);
    expect(say("I'll look at the cookie handling in src/auth/github-callback.ts.")).toBe(false);
    expect(say("The sid cookie's path is /auth, so pages outside /auth never send it.")).toBe(true);
    expect(say("会话 cookie 的作用域被限制在 /auth 路径下，首页拿不到它。")).toBe(true);
  });
});
