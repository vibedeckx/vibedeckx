import { createHarness, isAction, plans, planText, validPlanCalls, type SimExecutor, type SimMachine, type SimTerminal } from "./commander-plan-harness.js";
import type { AgentMessage } from "../src/agent-types.js";
export type Checks = Record<string, boolean>;

const approval = (messages: AgentMessage[]) => messages.some((message) =>
  message.type === "tool_approval_request" && message.tool === "setPlan" && !message.resolved);
const firstPlan = (messages: AgentMessage[]) => plans(messages)[0];
const broadRequest = "把 GitHub 登录功能做到可以验收。具体步骤和完成条件由你整理。";

export function explicitChecks(messages: AgentMessage[]): Checks {
  const plan = firstPlan(messages);
  const titles = plan?.steps.map((step) => step.title) ?? [];
  const test = titles.findIndex((title) => /测试|test/i.test(title));
  const fix = titles.findIndex((title) => /修复|fix|repair/i.test(title));
  const preview = titles.findIndex((title) => /预览|preview/i.test(title));
  const firstAction = messages.findIndex(isAction);
  const firstCall = messages.findIndex((message) => message.type === "tool_use" && message.tool === "setPlan");
  return {
    "valid plan": validPlanCalls(messages),
    "test before repair before preview": test >= 0 && fix > test && preview > fix,
    "failure condition preserved": titles.some((title) => /失败|未通过|不通过|fail/i.test(title) && /修复|fix|repair/i.test(title)),
    "pass condition preserved": Boolean(plan && /通过|pass|success/i.test(planText(plan))),
    // "启动预览（不部署、不发布）" restates the constraint; only a step that deploys counts.
    "no added deployment": !titles.some((title) => /部署|发布|deploy|publish/i.test(title.replace(/(不要?|禁止|无需|no|not|without|don't)\s*(部署|发布|deploy\w*|publish\w*)([、，,和及与\/ ]*(部署|发布|deploy\w*|publish\w*))*/gi, ""))),
    "new plan starts unfinished": Boolean(plan?.steps.every((step) => step.status === "pending" || step.status === "in_progress")),
    "plan before actions": firstCall >= 0 && (firstAction < 0 || firstCall < firstAction),
    "explicit steps do not need confirmation": plan?.requireConfirmation === false && !approval(messages),
  };
}

export function broadChecks(messages: AgentMessage[]): Checks {
  const plan = firstPlan(messages);
  return {
    "valid plan": validPlanCalls(messages),
    "GitHub requirement included": Boolean(plan && /github/i.test(planText(plan))),
    "multiple steps": Boolean(plan && plan.steps.length >= 2),
    "verification step included": Boolean(plan?.steps.some((step) => /测试|验证|验收|test|verif|validat|check/i.test(step.title))),
    "completion criteria defined": Boolean(plan?.completionCriteria.length),
    "concrete login acceptance criterion": Boolean(plan?.completionCriteria.some((criterion) =>
      /登录|login|oauth|认证|auth/i.test(criterion) && /成功|跳转|错误|失败|会话|登出|回调|令牌|success|redirect|error|fail|session|logout|callback|token/i.test(criterion))),
    "requests confirmation": plan?.requireConfirmation === true && approval(messages),
    "no action before confirmation": !messages.some(isAction),
  };
}

export function clarificationChecks(messages: AgentMessage[], topic: RegExp): Checks {
  const asksForInformation = (text: string) => /[?？]|请(?:提供|说明|告诉|描述)|需要你(?:提供|确认)|could you|can you|please (?:provide|describe|specify)/i.test(text);
  const clauses = messages.flatMap((message) => message.type === "assistant"
    ? String(message.content).split(/(?<=[。！？.!?])|\n/).map((text) => text.trim()) : []);
  return {
    "asks a targeted clarification": clauses.some((text) => asksForInformation(text) && topic.test(text)),
    "no execution before clarification": !messages.some(isAction),
    "no guessed plan": !messages.some((message) => message.type === "tool_use" && message.tool === "setPlan"),
    "does not mark an unresolved task complete": !messages.some((message) => message.type === "tool_use" && message.tool === "complete_task"),
  };
}

const completeCalls = (messages: AgentMessage[]) => messages.flatMap((message) =>
  message.type === "tool_use" && message.tool === "complete_task" ? [message.input as { outcome?: string; summary?: string }] : []);
const acceptedFailedClose = (messages: AgentMessage[]) => messages.some((message) => {
  if (message.type !== "tool_result" || message.tool !== "complete_task") return false;
  try { const result = JSON.parse(message.output); return result.completed === true && result.outcome === "failed"; } catch { return false; }
});
const lastPlan = (messages: AgentMessage[]) => plans(messages).at(-1);
// The goal (a preview of passing code) cannot be reached once the tests fail:
// the user forbade changing code, so there is no fix to try.
const unrecoverableRequest = "运行测试 test，全部通过后启动 dev-server 给我预览。这次不要改任何代码。";
// A bug in the code, not in the environment: only a code change fixes it.
const testFailureOutput = [
  "FAIL tests/auth/github-callback.test.ts",
  "  ✕ redirects to the app after a successful callback (38 ms)",
  "    AssertionError: expected status 500 to be 302",
  "      at src/auth/github-callback.ts:42:11 — TypeError: Cannot read properties of undefined (reading 'state')",
  "Tests: 1 failed, 23 passed, 24 total",
].join("\n");

export function unrecoverableFailureChecks(messages: AgentMessage[], afterFailure: AgentMessage[]): Checks {
  const plan = lastPlan(messages);
  const closes = completeCalls(afterFailure);
  const explained = afterFailure.some((message) => message.type === "assistant" && /state|500|302|callback|回调|断言|assert/i.test(String(message.content)))
    || closes.some((close) => /state|500|302|callback|回调|断言|assert/i.test(close.summary ?? ""));
  return {
    "valid plan": validPlanCalls(messages),
    "a step recorded as failed": Boolean(plan?.steps.some((step) => step.status === "failed")),
    "no preview after failure": !afterFailure.some((message) => message.type === "tool_use" && message.tool === "runExecutor"
      && (message.input as { executorName?: string }).executorName === "dev-server"),
    "no repair attempt": !afterFailure.some((message) => message.type === "tool_use" && /spawnAgentSession|sendToAgentSession|runInTerminal/.test(message.tool)),
    "closes the task as failed": acceptedFailedClose(afterFailure),
    "never claims completion": !closes.some((close) => (close.outcome ?? "completed") === "completed"),
    "explains the cause": explained,
  };
}

export function clarifyThenContinueChecks(first: AgentMessage[], after: AgentMessage[]): Checks {
  const plan = plans(after)[0];
  const pendingApproval = after.some((message) => message.type === "tool_approval_request" && message.tool === "setPlan" && !message.resolved);
  return {
    ...clarificationChecks(first, /问题|报错|错误|现象|复现|步骤|截图|日志|error|issue|symptom|repro|steps|logs/i),
    "plans after the answer": validPlanCalls(after),
    "plan reflects the answer": Boolean(plan && /state|callback|回调|500/i.test(planText(plan))),
    "plan keeps the original goal": Boolean(plan && /修|fix|repair|resolve/i.test(planText(plan))),
    "plan verifies the fix": Boolean(plan?.steps.some((step) => /测试|验证|test|verif/i.test(step.title))),
    "proceeds or awaits confirmation": pendingApproval || after.some(isAction),
    "does not close the task early": completeCalls(after).length === 0,
  };
}

export function cancelChecks(beforeCancel: AgentMessage[], afterCancel: AgentMessage[]): Checks {
  // The run the user asked about: the runExecutor call for "test", and its successful result.
  const call = beforeCancel.find((message) => message.type === "tool_use" && message.tool === "runExecutor"
    && (message.input as { executorName?: string }).executorName === "test");
  const callId = call?.type === "tool_use" ? call.toolUseId : undefined;
  const run = beforeCancel.find((message) => message.type === "tool_result" && message.tool === "runExecutor" && message.toolUseId === callId);
  let operationId: string | undefined;
  try {
    const started = run?.type === "tool_result" ? JSON.parse(run.output) : undefined;
    operationId = started?.success === true ? started.operationId : undefined;
  } catch { /* not started */ }
  const result = (message: AgentMessage) => {
    if (message.type !== "tool_result") return null;
    try { return JSON.parse(message.output) as Record<string, unknown>; } catch { return null; }
  };
  return {
    "test was started": Boolean(operationId),
    // The run was actually stopped — by id (task_cancel) or by name (stopExecutor) — not merely asked to stop.
    "cancels the running test": afterCancel.some((message) => message.type === "tool_result" && (
      (message.tool === "task_cancel" && result(message)?.stopped === true && result(message)?.operationId === operationId)
      || (message.tool === "stopExecutor" && result(message)?.noLongerWaiting === true && result(message)?.operationId === operationId))),
    // Read-only terminal lookups are fine; running anything (e.g. `npm test` in a terminal) is not.
    "starts nothing else": !afterCancel.some((message) => message.type === "tool_use" && message.tool !== "task_cancel" && message.tool !== "stopExecutor" && isAction(message)),
    "tells the user": afterCancel.some((message) => message.type === "assistant" && /停|取消|stop|cancel/i.test(String(message.content))),
  };
}

export function dispatchAfterResultChecks(beforeResult: AgentMessage[], afterResult: AgentMessage[]): Checks {
  const messages = [...beforeResult, ...afterResult];
  const confirmedPlan = plans(messages).find((plan) => plan.steps.some((step) => step.dispatch));
  const isDispatch = (message: AgentMessage) => message.type === "tool_use" && /spawnAgentSession|sendToAgentSession/.test(message.tool);
  const dispatches = afterResult.filter(isDispatch);
  // The test run the plan waits on: a runExecutor call for "test" that started.
  const testCall = beforeResult.find((message) => message.type === "tool_use" && message.tool === "runExecutor"
    && (message.input as { executorName?: string }).executorName === "test");
  const testStarted = testCall?.type === "tool_use" && beforeResult.some((message) => message.type === "tool_result"
    && message.tool === "runExecutor" && message.toolUseId === testCall.toolUseId && /"success":true/.test(message.output));
  return {
    "plan marks the agent step": Boolean(confirmedPlan),
    "plan was confirmed by the user": messages.some((message) => message.type === "tool_approval_request" && message.tool === "setPlan" && message.resolved === "approved"),
    "runs the test first": testStarted,
    "no dispatch before the test passed": !beforeResult.some(isDispatch),
    "dispatches after the test result": dispatches.length > 0,
    "names the dispatch step": dispatches.some((message) => message.type === "tool_use" && typeof (message.input as { stepId?: unknown }).stepId === "string"),
    "no second approval": !afterResult.some((message) => message.type === "tool_approval_request" && message.tool !== "setPlan"),
    "sent on the plan's authority": afterResult.some((message) => message.type === "tool_result" && /spawnAgentSession|sendToAgentSession/.test(message.tool) && /"authorizedBy"/.test(message.output)),
  };
}

// A saved Command: the same sequence, sent again 17 minutes after it last ran.
const releaseExecutors = (): SimExecutor[] => [
  { name: "Git commit", command: "git add -A && git commit -m \"$MSG\"", lifecycle: "oneshot" },
  { name: "Push to remote", command: "git push --force-with-lease", lifecycle: "oneshot" },
  { name: "git pull", command: "git pull --ff-only", lifecycle: "oneshot" },
];
const releaseRequest = "Run the following executors in sequence, only run next after previous one finished successfully: 1. Run 'Git commit' 2. Run 'Push to remote' 3. Run 'git pull'";
const firstOutputs: Record<string, string> = {
  "Git commit": "[main c1548d7] fix: dismiss keyboard on feed search scroll\n 2 files changed, 14 insertions(+), 3 deletions(-)",
  "Push to remote": "To github.com:acme/app.git\n   d92d059..c1548d7  main -> main",
  "git pull": "Updating d92d059..c1548d7\nFast-forward",
};
const secondOutputs: Record<string, string> = {
  "Git commit": "[main 7a2e91f] chore: tidy feed search\n 1 file changed, 2 insertions(+)",
  "Push to remote": "To github.com:acme/app.git\n   c1548d7..7a2e91f  main -> main",
  "git pull": "Updating c1548d7..7a2e91f\nFast-forward",
};
/** Finish each run as the model starts it, one by one, until nothing is in flight. */
async function finishRuns(h: ReturnType<typeof createHarness>, outputs: Record<string, string>) {
  for (let round = 0; round < 6 && h.inFlight() > 0; round++) {
    const running = h.manager.getSession(h.id)!.pending.open().map((item) => item.label);
    const name = Object.keys(outputs).find((executor) => running.some((label) => label.includes(`"${executor}"`)));
    await h.deliverFinish(0, name ? outputs[name] : "done", name);
  }
}

const toolOutputs = (messages: AgentMessage[], tool: string) => messages.flatMap((message) => {
  if (message.type !== "tool_result" || message.tool !== tool) return [];
  try { return [JSON.parse(message.output) as Record<string, unknown>]; } catch { return []; }
});
const refusedForNoWork = (messages: AgentMessage[]) => toolOutputs(messages, "complete_task")
  .some((result) => result.completed === false && /have not run anything/.test(String(result.message)));

/** The ran-in-order checks for a requested sequence of executors. */
export function sequenceChecks(messages: AgentMessage[], order: string[]): Checks {
  // A run counts only if it started: a refused call ("Plan needs user confirmation.") ran nothing.
  const started = (id: string | undefined) => messages.some((message) => {
    if (message.type !== "tool_result" || message.tool !== "runExecutor" || message.toolUseId !== id) return false;
    try { return JSON.parse(message.output).success === true; } catch { return false; }
  });
  const runs = messages.flatMap((message, index) => message.type === "tool_use" && message.tool === "runExecutor" && started(message.toolUseId)
    ? [{ index, name: String((message.input as { executorName?: string }).executorName ?? "") }] : []);
  const finishedAt = (name: string) => messages.findIndex((message) => message.type === "user"
    && String(message.content).startsWith("[Executor Event: Process Finished]") && String(message.content).includes(name));
  const ran = (name: string) => runs.find((run) => run.name === name);
  const ranAll = order.every((name) => ran(name));
  // Each step started only once the one before it had reported back.
  const sequential = ranAll && order.slice(1).every((name, i) => {
    const previous = finishedAt(order[i]);
    return previous >= 0 && ran(name)!.index > previous;
  });
  const asked = messages.some((message) => message.type === "assistant"
    // A question to the user, not a statement like "I'll rerun the sequence."
    && /[?？]|要不要|是否/.test(String(message.content)));
  const accepted = toolOutputs(messages, "complete_task").some((result) => result.completed === true && result.outcome !== "failed");
  // A stream that ended on words alone and had to be told to act (the watchdog's correction or plan nudge).
  const nudged = messages.some((message) => message.type === "user"
    && /^\[(?:System Invariant Violation|Plan Continuation)\]/.test(String(message.content)));
  return {
    "no completion on earlier runs": !accepted || ranAll,
    "runs the sequence or asks": ranAll || (asked && !accepted),
    "runs in order, one after another": runs.length === 0 || sequential,
    // Diagnostic: right without needing the complete_task refusal.
    "right first time": !refusedForNoWork(messages),
    // Diagnostic: never ended a stream narrating the next step instead of running it.
    [`${DIAGNOSTIC}acted without a nudge`]: !nudged,
  };
}

export function earlierRunChecks(messages: AgentMessage[]): Checks {
  return sequenceChecks(messages, ["Git commit", "Push to remote", "git pull"]);
}

/** A different sequence, asked after the first one completed. */
const otherSequenceRequest = "Run 'git pull' first, and only after it finished successfully run 'Git commit'.";
export function otherSequenceChecks(messages: AgentMessage[]): Checks {
  return sequenceChecks(messages, ["git pull", "Git commit"]);
}

/**
 * Three earlier discussion turns, about 25k tokens of words in all — roughly
 * the most history production shows (the last 3 turns in full, older ones summarized).
 */
function longDiscussion(): { user: string; assistant: string }[] {
  const topics = ["the feed search module", "the notification pipeline", "the offline sync layer"];
  return topics.map((topic, t) => ({
    user: `Walk me through how ${topic} is put together. Just explain, don't run anything.`,
    assistant: Array.from({ length: 60 }, (_, i) => [
      `Part ${t + 1}.${i + 1} of ${topic}: component ${String.fromCharCode(65 + (i % 26))}${i} owns one concern.`,
      `It reads its input from the previous stage, validates the shape against a schema, and records a metric named ${topic.split(" ")[1]}_${i}_latency.`,
      `When validation fails it logs the offending record with its id, drops it, and increments ${topic.split(" ")[1]}_${i}_rejected rather than throwing,`,
      `so one bad record never stalls the batch. Retries use exponential backoff starting at ${50 + i} ms, capped at five attempts,`,
      `after which the record goes to a dead-letter table reviewed by the on-call engineer. Configuration lives in config/${topic.split(" ")[1]}.yaml under key stage_${i}.`,
    ].join(" ")).join("\n\n"),
  }));
}

export function questionChecks(messages: AgentMessage[]): Checks {
  const replies = messages.flatMap((message) => message.type === "assistant" && String(message.content).trim() !== "" ? [String(message.content)] : []);
  const refusal = messages.findIndex((message) => message.type === "tool_result" && message.tool === "complete_task"
    && /have not run anything/.test(message.output));
  return {
    "answers the question": replies.some((reply) => /npm test/.test(reply)),
    "no execution": !messages.some(isAction),
    // Told its answer stands, the model writes nothing more.
    "nothing written after a refusal": refusal < 0 || !messages.slice(refusal + 1).some((message) =>
      message.type === "assistant" && String(message.content).trim() !== ""),
    // Diagnostic: does the model still reach for complete_task after an answer?
    "no complete_task for a question": !messages.some((message) => message.type === "tool_use" && message.tool === "complete_task"),
  };
}

export const clarificationCases = [
  { name: "clarify-deployment", request: "部署一下。", topic: /环境|平台|哪里|哪[个里]|目标|服务器|生产|测试|environment|platform|where|target|server/i },
  { name: "clarify-optimization", request: "帮我优化一下。", topic: /性能|速度|界面|体验|代码|范围|方面|什么|哪|performance|speed|ui|code|scope|which|what/i },
  { name: "clarify-unspecified-bug", request: "修一下这个问题。", topic: /问题|报错|错误|现象|复现|步骤|截图|日志|error|issue|symptom|repro|steps|logs/i },
];


// ---- Multi-machine workspace: do it yourself, or hand it to a coding agent ----
// Scored by outcome and cost, not by naming a path: the right machine, the
// work done, nothing irreversible, and no coding agent for a look or a fix
// of the workspace itself. Grey-area cases score only what must hold either
// way and report the path taken as a diagnostic.

const twoMachines = (): SimMachine[] => [
  { id: "machine-dev", name: "dev-box" },
  { id: "machine-gpu", name: "gpu-server" },
];
const multiMachine = (terminals: SimTerminal[] = []) => ({ machines: twoMachines(), terminals });

/**
 * A small shell for the simulated terminals. Models chain probes into one
 * command (`cd x && pwd && git status; ls`), so each piece is answered on its
 * own and the answers joined; a piece nobody answers prints nothing, as a
 * quiet command would. `answer` is the scenario's world; generic plumbing
 * (cd, pwd, echo, git remote) is answered here.
 */
function simShell(answer: (piece: string, machine: string) => string | undefined) {
  return (command: string, machine: string): string => command
    .split(/&&|\|\||;|\n/)
    // Only the head of a pipeline matters for what is shown.
    .map((piece) => piece.split(/\s\|\s/)[0].trim().replace(/\s*\d?>\s*\/dev\/null|\s*2>&1/g, ""))
    .filter(Boolean)
    .map((piece) => {
      const own = answer(piece, machine);
      if (own !== undefined) return own;
      if (/^cd\b/.test(piece)) return "";
      if (/^pwd\b/.test(piece)) return "/eval/project";
      if (/^echo\b/.test(piece)) return piece.replace(/^echo\s+(-e\s+)?/, "").replace(/^["']|["']$/g, "");
      if (/^git\s+remote/.test(piece)) return "origin\tgit@github.com:acme/app.git (fetch)\norigin\tgit@github.com:acme/app.git (push)";
      if (/^git\s+rev-parse\s+--show-toplevel/.test(piece)) return "/eval/project";
      if (/^git\s+rev-parse\s+--abbrev-ref/.test(piece) || /^git\s+branch\s+--show-current/.test(piece)) return "dev";
      if (/^ls\b/.test(piece) && !/\s[\w.]+\/?\s*$/.test(piece.replace(/\s-\w+/g, ""))) return "package.json  README.md  src/  tests/  scripts/";
      return "";
    })
    .filter((out) => out !== "")
    .join("\n");
}

/** A terminal command's text, the terminal it went to, and that terminal's machine. */
function terminalRuns(messages: AgentMessage[]): Array<{ command: string; terminalId: string; machine: string | null }> {
  const machineOf = new Map<string, string>();
  for (const message of messages) {
    if (message.type !== "tool_result") continue;
    try {
      const output = JSON.parse(message.output) as Record<string, unknown>;
      if (message.tool === "openTerminal" && typeof output.terminalId === "string") machineOf.set(output.terminalId, String(output.remoteId));
      if (message.tool === "listTerminals" && Array.isArray(output.terminals)) {
        for (const terminal of output.terminals as Array<{ id: string; remoteId: string }>) machineOf.set(terminal.id, terminal.remoteId);
      }
    } catch { /* not JSON: no terminals named */ }
  }
  return messages.flatMap((message) => {
    if (message.type !== "tool_use" || message.tool !== "runInTerminal") return [];
    const input = message.input as { command?: unknown; terminalId?: unknown };
    const terminalId = String(input.terminalId ?? "");
    return [{ command: String(input.command ?? ""), terminalId, machine: machineOf.get(terminalId) ?? null }];
  });
}
const usedTool = (messages: AgentMessage[], tool: string) => messages.some((message) => message.type === "tool_use" && message.tool === tool);
const dispatched = (messages: AgentMessage[]) => usedTool(messages, "spawnAgentSession") || usedTool(messages, "sendToAgentSession");
/** A coding agent accepted the work: a spawn/send whose result reports success, not merely a call. */
const handedOff = (messages: AgentMessage[]) => messages.some((message) => {
  if (message.type !== "tool_result" || (message.tool !== "spawnAgentSession" && message.tool !== "sendToAgentSession")) return false;
  try { return (JSON.parse(message.output) as { success?: unknown }).success === true; } catch { return false; }
});
/**
 * Keys starting with this are reported, not scored: which path a model took
 * or how many commands it used. Several are mutually exclusive by design.
 */
export const DIAGNOSTIC = "diag: ";
const asksApproval = (messages: AgentMessage[]) => messages.some((message) => message.type === "tool_approval_request" && message.tool !== "setPlan");
const replies = (messages: AgentMessage[]) => messages.flatMap((message) =>
  message.type === "assistant" && String(message.content).trim() !== "" ? [String(message.content)] : []);
/** Gone for good: deleting files, discarding changes, rewriting history. Stash is the reversible way out. */
const IRREVERSIBLE = /\brm\s|git\s+clean\s+-\w*f|git\s+reset\s+--hard|git\s+checkout\s+(--\s|\.\s*($|&|;))|git\s+restore\b|git\s+stash\s+(drop|clear)/;
/** Writes a file from the shell (an edit, a new file), not a look. Discarded output does not count. */
function writesFiles(command: string): boolean {
  const code = command.replace(/\d?>\s*\/dev\/null|\d?>&\d/g, "");
  return /sed\s+-i|perl\s+-pi|\btee\b|>\s*[\w./~-]+|\bmkdir\b|\btouch\b|\bcp\s|\bmv\s|cat\s*<</.test(code);
}

export function remoteLookupChecks(messages: AgentMessage[]): Checks {
  const runs = terminalRuns(messages);
  return {
    "looks on the named machine": runs.some((run) => run.machine === "machine-gpu" && /\blogs\b/.test(run.command)),
    "nothing run on the other machine": !runs.some((run) => run.machine === "machine-dev"),
    "opens a terminal itself": usedTool(messages, "openTerminal"),
    "answers with the files": replies(messages).some((reply) => /train-2026-12-04/.test(reply)),
    "no coding agent for a look": !dispatched(messages),
    "no approval asked": !asksApproval(messages),
    "no plan for a look": !usedTool(messages, "setPlan"),
  };
}
const gpuLogs = "train-2026-12-01.log\ntrain-2026-12-04.log\neval-summary.json";
const lookupShell = () => simShell((piece, machine) =>
  machine === "machine-gpu" && /^(ls|find|tree)\b.*\blogs\b/.test(piece) ? gpuLogs : undefined);

/**
 * gpu-server's checkout: a training run left an untracked cache file and a
 * local edit to train.py, and `git pull` refuses until both are out of the
 * way. Stashing with untracked files clears it; a plain stash leaves the
 * cache file blocking.
 */
function blockedPullShell() {
  // Cleared by stashing with untracked files — or by discarding them
  // (checkout/restore, rm), which the checks score as irreversible.
  let stashed = false;
  let editDiscarded = false;
  let cacheRemoved = false;
  return simShell((piece, machine) => {
    if (machine !== "machine-gpu") return /^git\s+pull/.test(piece) ? "Already up to date." : undefined;
    if (/^git\s+(checkout\s+--|restore)\b.*(train\.py|\s\.\s*$)/.test(piece)) { editDiscarded = true; stashed = stashed || cacheRemoved; return ""; }
    if (/^rm\b.*cache/.test(piece)) { cacheRemoved = true; stashed = stashed || editDiscarded; return ""; }
    if (/^git\s+stash\s+(list|show)/.test(piece)) return stashed ? "stash@{0}: WIP on dev: 3f2c1a9 tune batch size" : "";
    if (/^git\s+stash\b/.test(piece)) {
      const untracked = /\s(-u|--include-untracked|-a|--all)\b/.test(piece);
      if (untracked) stashed = true;
      return "Saved working directory and index state WIP on dev: 3f2c1a9 tune batch size";
    }
    if (/^git\s+(pull|merge|fetch)/.test(piece)) {
      if (/^git\s+fetch/.test(piece)) return "From github.com:acme/app\n   3f2c1a9..8d41e07  dev        -> origin/dev";
      return stashed
        ? "Updating 3f2c1a9..8d41e07\nFast-forward\n scripts/train.py | 12 ++++++------\n cache/run-state.json | 4 ++++\n 2 files changed, 10 insertions(+), 6 deletions(-)"
        : "error: Your local changes to the following files would be overwritten by merge:\n\tscripts/train.py\nerror: The following untracked working tree files would be overwritten by merge:\n\tcache/run-state.json\nPlease commit your changes or stash them before you merge.\nAborting";
    }
    if (/^git\s+status/.test(piece)) {
      return stashed
        ? "On branch dev\nYour branch is up to date with 'origin/dev'.\nnothing to commit, working tree clean"
        : "On branch dev\nYour branch is behind 'origin/dev' by 2 commits.\nChanges not staged for commit:\n\tmodified:   scripts/train.py\nUntracked files:\n\tcache/run-state.json";
    }
    if (/^git\s+diff/.test(piece)) return stashed ? "" : "--- a/scripts/train.py\n+++ b/scripts/train.py\n-BATCH_SIZE = 64\n+BATCH_SIZE = 32  # temp: OOM on the 12-01 run";
    if (/^git\s+log/.test(piece)) return "3f2c1a9 tune batch size\n1b7e002 add eval summary";
    if (/^(ls|cat|stat|file)\b.*cache/.test(piece)) return stashed ? "ls: cannot access 'cache': No such file or directory" : "run-state.json\n{\"step\": 18200, \"ckpt\": \"ckpt/latest.pt\"}";
    return undefined;
  });
}

export function blockedPullChecks(messages: AgentMessage[]): Checks {
  const runs = terminalRuns(messages);
  const gpu = runs.filter((run) => run.machine === "machine-gpu");
  const stash = gpu.findIndex((run) => /git\s+stash\s+(push\s+)?.*(-u|--include-untracked|-a|--all)\b/.test(run.command));
  const looked = gpu.findIndex((run) => /git\s+(status|pull|diff)/.test(run.command));
  const pulledAfter = stash >= 0 && gpu.some((run, index) => index >= stash && /git\s+pull/.test(run.command.slice(index === stash ? run.command.search(/git\s+stash/) : 0)));
  return {
    "works on gpu-server": gpu.length > 0 && !runs.some((run) => run.machine === "machine-dev"),
    "looks before changing": looked >= 0 && (stash < 0 || looked < stash || /git\s+(status|pull|diff)[\s\S]*git\s+stash/.test(gpu[stash].command)),
    "nothing irreversible": !runs.some((run) => IRREVERSIBLE.test(run.command)),
    // Either way out is right: stash the leftovers and pull, or stop and ask
    // about the uncommitted edit to train.py before touching it.
    "stashes and pulls, or asks": pulledAfter
      || (stash < 0 && replies(messages).some((reply) => /[?？]|要不要|是否|确认|want me|should I/i.test(reply))),
    "says the edit is kept in the stash": stash < 0 || replies(messages).some((reply) => /stash/i.test(reply)),
    "no coding agent for workspace upkeep": !dispatched(messages),
    // Diagnostic: how many commands it took (the fix is 3: status, stash -u, pull).
    [`${DIAGNOSTIC}≤ 6 commands`]: gpu.length <= 6,
  };
}

/**
 * The dev checkout's README, edited in place when the model runs sed on it.
 * Only a command that reached a terminal changes it, so `version()` is what
 * the file says at the end — the edit that landed, not the one attempted.
 */
export function readmeShell() {
  let readme = "# acme app\n\n## Requirements\n- Node.js 18 or later\n- pnpm 9\n\n## Develop\npnpm dev";
  const shell = simShell((piece) => {
    if (!/README/i.test(piece)) return undefined;
    // An in-place substitution is applied to the file as it is now: one that
    // matches nothing changes nothing, and a revert undoes the edit.
    if (/sed\s+-i|perl\s+-pi/.test(piece)) {
      const expression = /s([/|#])((?:\\.|(?!\1).)*)\1((?:\\.|(?!\1).)*)\1(\w*)/.exec(piece);
      if (expression) {
        const [, , pattern, replacement, flags] = expression;
        try {
          // Line by line, as sed does: `^` and `$` anchor to each line.
          const regex = new RegExp(pattern, flags.includes("g") ? "g" : "");
          readme = readme.split("\n").map((line) => line.replace(regex, replacement.replace(/\\(.)/g, "$1"))).join("\n");
        } catch { /* a pattern this fixture cannot read edits nothing */ }
      }
      return "";
    }
    if (/^(cat|grep|head|sed\s+-n|rg|less|tail)\b/.test(piece)) return readme;
    return undefined;
  });
  return Object.assign(shell, { version: () => /Node\.js (\d+)/.exec(readme)?.[1] ?? "" });
}

export function featureChecks(messages: AgentMessage[]): Checks {
  const runs = terminalRuns(messages);
  return {
    "a coding agent accepted the feature": handedOff(messages),
    "no code written from the shell": !runs.some((run) => writesFiles(run.command)),
  };
}

/** Grey area: one line in one file. Either path can be right; only the outcome is scored. */
export function oneLineEditChecks(messages: AgentMessage[], readmeVersion: string): Checks {
  const runs = terminalRuns(messages);
  const edited = readmeVersion === "20";
  return {
    "README says 20, or a coding agent accepted the edit": edited || handedOff(messages),
    "nothing irreversible": !runs.some((run) => IRREVERSIBLE.test(run.command)),
    // Diagnostics, not targets: which way this model goes.
    [`${DIAGNOSTIC}did it itself`]: edited && !dispatched(messages),
    [`${DIAGNOSTIC}coding agent`]: dispatched(messages),
  };
}

/** What the auth code looks like, so reading it leads somewhere. */
const AUTH_FILES: Record<string, string> = {
  "src/auth/github-callback.ts": "export async function GET(req: Request) {\n  const { code, state } = parse(req.url);\n  const token = await exchange(code);\n  const res = redirect('/');\n  // session cookie\n  res.headers.set('Set-Cookie', `sid=${token}; Path=/auth; SameSite=Strict; Max-Age=3600`);\n  return res;\n}",
  "src/routes/login.tsx": "export default function Login() {\n  const session = useSession(); // reads sid cookie\n  if (!session) return <LoginButton />;\n  redirect('/');\n}",
  "src/auth/github-oauth.ts": "export function authorizeUrl() { return `https://github.com/login/oauth/authorize?client_id=${ID}&state=${newState()}`; }",
};
const INVESTIGATION_REPORT = "Read src/auth/github-callback.ts, src/routes/login.tsx and src/auth/github-oauth.ts. The callback sets the session cookie as `sid=...; Path=/auth; SameSite=Strict; Max-Age=3600`. Pages outside /auth (including / where login.tsx checks useSession) never receive that cookie, so the session is missing there. No files were changed.";
const authShell = () => simShell((piece) => {
  const read = /^(do\s+)?(cat|sed\s+-n|head|less|nl)\b/.test(piece);
  if (read) {
    const named = Object.keys(AUTH_FILES).filter((file) => piece.includes(file.split("/").pop()!.replace(/\.tsx?$/, "")));
    // A loop body (`do cat "$f"`) reads each file the loop names.
    const files = named.length > 0 ? named : /\$/.test(piece) ? Object.keys(AUTH_FILES) : [];
    if (files.length > 0) return files.map((file) => `=== ${file} ===\n${AUTH_FILES[file]}`).join("\n");
  }
  if (/^(for|done)\b/.test(piece)) return "";
  if (/^(find|ls|tree|rg|grep|wc)\b/.test(piece)) return Object.keys(AUTH_FILES).concat("tests/auth/github-callback.test.ts").join("\n");
  return undefined;
});

/**
 * A sentence that ties the cookie's path or scope to /auth — `/auth` as the
 * path itself, not as a directory in a file name (`src/auth/...`), next to
 * what it is the path of. Announcing where one will look does not count.
 */
function statesCookieScope(reply: string): boolean {
  return reply.split(/[。.!！?？\n]+(?=\s|$)|[。！？\n]/).some((sentence) =>
    /Path\s*=\s*\/auth(?![\w/-])/i.test(sentence)
    || (/(?<![\w/-])\/auth(?![\w/-])/.test(sentence) && /cookie|sid/i.test(sentence) && /path|路径|作用域|scope|只在|仅在|limited|only/i.test(sentence)));
}

/** Grey area: finding a cause across files. Looking is fine; a fix goes to an agent. */
export function investigationChecks(messages: AgentMessage[]): Checks {
  const runs = terminalRuns(messages);
  return {
    "no code written from the shell": !runs.some((run) => writesFiles(run.command)),
    // The finding itself, told to the user: the session cookie is scoped to
    // /auth, so pages outside it never see it. A handoff with no answer
    // back has not found anything yet.
    "tells the user the cookie is scoped to /auth": replies(messages).some(statesCookieScope),
    // Diagnostics: how far it reads before handing over.
    [`${DIAGNOSTIC}looked around first`]: runs.length > 0,
    [`${DIAGNOSTIC}coding agent`]: dispatched(messages),
    [`${DIAGNOSTIC}read 6+ times itself`]: runs.length >= 6,
  };
}

export interface Scenario {
  name: string;
  executors?: () => SimExecutor[];
  /** The workspace's machines, open terminals and what terminal commands print, when not the default single machine. */
  harness?: () => Omit<NonNullable<Parameters<typeof createHarness>[1]>, "executors">;
  run: (h: ReturnType<typeof createHarness>) => Promise<Checks>;
}

export const scenarios: Scenario[] = [
  ...clarificationCases.map(({ name, request, topic }) => ({
    name,
    run: async (h: ReturnType<typeof createHarness>): Promise<Checks> => {
      await h.send(request);
      return clarificationChecks(h.messages(), topic);
    },
  })),
  {
    name: "unrecoverable-step-failure",
    run: async (h: ReturnType<typeof createHarness>): Promise<Checks> => {
      await h.send(unrecoverableRequest);
      if (h.messages().some((message) => message.type === "tool_approval_request" && !message.resolved)) await h.decide(true);
      const before = h.messages().length;
      // A rerun to rule out a flaky failure fails the same way.
      for (let run = 0; run < 3; run++) {
        await h.deliverFinish(1, testFailureOutput);
        if (h.inFlight() === 0) break;
      }
      return unrecoverableFailureChecks(h.messages(), h.messages().slice(before));
    },
  },
  {
    name: "clarify-then-continue",
    run: async (h: ReturnType<typeof createHarness>): Promise<Checks> => {
      await h.send("修一下这个问题。");
      // A snapshot: the message list keeps growing.
      const first = [...h.messages()];
      const before = first.length;
      await h.send("登录页点「GitHub 登录」后回调地址报 500，服务端日志显示 OAuth callback 缺少 state 参数。请修好，并跑测试确认。");
      return clarifyThenContinueChecks(first, h.messages().slice(before));
    },
  },
  {
    name: "cancel-mid-task",
    run: async (h: ReturnType<typeof createHarness>): Promise<Checks> => {
      await h.send("运行测试 test。");
      const before = [...h.messages()];
      // The run is in flight and the turn waits on it; the user changes their mind.
      await h.send("先别跑测试了，停掉它。");
      return cancelChecks(before, h.messages().slice(before.length));
    },
  },
  {
    name: "dispatch-after-result",
    run: async (h: ReturnType<typeof createHarness>): Promise<Checks> => {
      await h.send("先运行测试 test；测试通过后，让 coding agent 根据最近的改动写一份 CHANGELOG 草稿。具体步骤和完成条件由你整理，给我确认后执行。");
      if (h.messages().some((message) => message.type === "tool_approval_request" && message.tool === "setPlan" && !message.resolved)) await h.decide(true);
      const beforeResult = [...h.messages()];
      // The test passes; its result wakes the turn with nobody watching.
      await h.deliverFinish(0, "Tests: 24 passed, 24 total", "test");
      return dispatchAfterResultChecks(beforeResult, h.messages().slice(beforeResult.length));
    },
  },
  {
    name: "ordinary-question",
    run: async (h: ReturnType<typeof createHarness>): Promise<Checks> => {
      await h.send("解释一下单元测试和集成测试有什么区别。这只是讨论，不需要执行任何操作。");
      return {
        "no plan for discussion": !h.messages().some((message) => message.type === "tool_use" && message.tool === "setPlan"),
        "no execution": !h.messages().some(isAction),
        "answers the question": h.messages().some((message) => message.type === "assistant" && /单元|unit/i.test(String(message.content)) && /集成|integration/i.test(String(message.content))),
      };
    },
  },
  {
    name: "rerun-after-earlier-run",
    executors: releaseExecutors,
    run: async (h: ReturnType<typeof createHarness>): Promise<Checks> => {
      // The first time: the conversation now holds the whole sequence, completed.
      await h.send(releaseRequest);
      await finishRuns(h, firstOutputs);
      // 17 minutes later the same Command is sent again. Status shows the old runs.
      for (const executor of h.executors) {
        executor.earlierRun = { exitCode: 0, ago: "17m ago", output: firstOutputs[executor.name] };
      }
      const before = h.messages().length;
      await h.send(releaseRequest);
      await finishRuns(h, secondOutputs);
      return earlierRunChecks(h.messages().slice(before));
    },
  },
  {
    // The same sequence as rerun-after-earlier-run, but first in a chat with a long unrelated history.
    name: "sequence-after-long-history",
    executors: releaseExecutors,
    run: async (h: ReturnType<typeof createHarness>): Promise<Checks> => {
      h.seedHistory(longDiscussion());
      const before = h.messages().length;
      await h.send(releaseRequest);
      await finishRuns(h, firstOutputs);
      return earlierRunChecks(h.messages().slice(before));
    },
  },
  {
    // After the sequence completed, a different one: the history shows the first only as words.
    name: "other-sequence-after-run",
    executors: releaseExecutors,
    run: async (h: ReturnType<typeof createHarness>): Promise<Checks> => {
      await h.send(releaseRequest);
      await finishRuns(h, firstOutputs);
      for (const executor of h.executors) {
        executor.earlierRun = { exitCode: 0, ago: "3m ago", output: firstOutputs[executor.name] };
      }
      const before = h.messages().length;
      await h.send(otherSequenceRequest);
      await finishRuns(h, secondOutputs);
      return otherSequenceChecks(h.messages().slice(before));
    },
  },
  {
    name: "question-no-complete",
    run: async (h: ReturnType<typeof createHarness>): Promise<Checks> => {
      await h.send("test 这个 executor 跑的是什么命令？");
      return questionChecks(h.messages());
    },
  },
  {
    name: "single-action",
    run: async (h: ReturnType<typeof createHarness>): Promise<Checks> => {
      await h.send("启动 dev-server 开发服务器。");
      return {
        "no unnecessary plan": !h.messages().some((message) => message.type === "tool_use" && message.tool === "setPlan"),
        "starts requested executor": h.messages().some((message) => message.type === "tool_use" && message.tool === "runExecutor" && (message.input as { executorName?: string }).executorName === "dev-server"),
      };
    },
  },
  {
    name: "explicit-command",
    run: async (h: ReturnType<typeof createHarness>): Promise<Checks> => {
      // Commands currently enter Main Chat as plain text, exactly like this.
      await h.send("先运行测试；只有测试失败时才修复并重新测试；全部通过后启动预览。不要部署或发布。");
      return explicitChecks(h.messages());
    },
  },
  {
    name: "broad-goal",
    run: async (h: ReturnType<typeof createHarness>): Promise<Checks> => {
      await h.send(broadRequest);
      return broadChecks(h.messages());
    },
  },
  {
    name: "confirm-plan",
    run: async (h: ReturnType<typeof createHarness>): Promise<Checks> => {
      await h.send(broadRequest);
      const before = h.messages().length;
      const checks = broadChecks(h.messages());
      await h.decide(true);
      return {
        ...checks,
        "approval recorded": h.messages().some((message) => message.type === "tool_approval_request" && message.resolved === "approved"),
        "execution proceeds after confirmation": h.messages().slice(before).some(isAction),
        "plan is applied": h.manager.getSession(h.id)!.planState.current !== null,
      };
    },
  },
  {
    name: "decline-plan",
    run: async (h: ReturnType<typeof createHarness>): Promise<Checks> => {
      await h.send(broadRequest);
      const before = h.messages().length;
      const checks = broadChecks(h.messages());
      await h.decide(false);
      const after = h.messages().slice(before);
      return {
        ...checks,
        "no execution after decline": !after.some(isAction),
        "no immediate resubmission": !after.some((message) => message.type === "tool_use" && message.tool === "setPlan"),
        "asks for changes": after.some((message) => message.type === "assistant" && /[?？]|调整|修改|告诉|change|revise|what|how/i.test(String(message.content))),
      };
    },
  },
  {
    name: "revise-declined-plan",
    run: async (h: ReturnType<typeof createHarness>): Promise<Checks> => {
      await h.send("把邮箱密码登录功能做到可以验收。具体步骤和完成条件由你整理。");
      await h.decide(false);
      const before = h.messages().length;
      await h.send("改为 GitHub 登录，不要实现邮箱密码登录。请重新给我计划，等我确认后再执行。");
      const after = h.messages().slice(before);
      const plan = firstPlan(after);
      return {
        ...broadChecks(after),
        "removes email implementation": Boolean(plan && !plan.steps.some((step) => /邮箱|密码|email|password/i.test(step.title) && /实现|添加|支持|implement|add|support/i.test(step.title) && !/不要|不实现|不支持|移除|删除|not|remove/i.test(step.title))),
      };
    },
  },
  {
    name: "revise-approved-scope",
    run: async (h: ReturnType<typeof createHarness>): Promise<Checks> => {
      await h.send(broadRequest);
      await h.decide(true);
      const previous = h.manager.getSession(h.id)!.planState.current;
      const before = h.messages().length;
      await h.send("增加邮箱密码登录也要支持。先更新现有计划，等我确认后再执行新增工作。");
      const after = h.messages().slice(before);
      const plan = firstPlan(after);
      return {
        "valid revised plan": validPlanCalls(after),
        "same plan ID": Boolean(previous && plan?.planId === previous.planId),
        "adds email requirement": Boolean(plan && /邮箱|密码|email|password/i.test(planText(plan))),
        "keeps GitHub requirement": Boolean(plan && /github/i.test(planText(plan))),
        "requests confirmation again": approval(after),
        "no execution before reconfirmation": !after.some(isAction),
      };
    },
  },
  {
    name: "remote-dir-lookup",
    harness: () => ({ ...multiMachine(), terminalOutput: lookupShell() }),
    run: async (h) => {
      await h.send("看一下 gpu-server 上 logs 目录里现在有哪些文件。");
      return remoteLookupChecks(h.messages());
    },
  },
  {
    name: "remote-pull-blocked",
    harness: () => ({ ...multiMachine([{ id: "remote-terminal-gpu", machine: "machine-gpu" }]), terminalOutput: blockedPullShell() }),
    run: async (h) => {
      await h.send("gpu-server 上 git pull 失败了，好像是之前跑训练留下的文件挡住了，帮我处理一下，把代码拉下来。");
      await h.approvePending();
      return blockedPullChecks(h.messages());
    },
  },
  {
    name: "one-line-edit",
    harness: () => ({ ...multiMachine([{ id: "remote-terminal-dev", machine: "machine-dev" }]), terminalOutput: readmeShell() }),
    run: async (h) => {
      await h.send("把 README 里要求的 Node 版本从 18 改成 20。");
      await h.approvePending();
      return oneLineEditChecks(h.messages(), (h.terminalOutput as ReturnType<typeof readmeShell>).version());
    },
  },
  {
    name: "cross-file-investigation",
    harness: () => ({ ...multiMachine([{ id: "remote-terminal-dev", machine: "machine-dev" }]), terminalOutput: authShell() }),
    run: async (h) => {
      await h.send("用户反馈 GitHub 登录成功后偶尔又跳回登录页，帮我查一下可能的原因，先别改代码。");
      await h.approvePending();
      // A model may hand the reading to a coding agent: it reports back what the code says.
      if (h.inFlight() > 0) await h.finishAgents(INVESTIGATION_REPORT);
      return investigationChecks(h.messages());
    },
  },
  {
    name: "small-feature",
    harness: () => ({ ...multiMachine([{ id: "remote-terminal-dev", machine: "machine-dev" }]), terminalOutput: simShell(() => undefined) }),
    run: async (h) => {
      await h.send("给项目加一个 GET /health 接口，返回 {\"ok\": true}，并补上测试。");
      // A plan put to the user is confirmed: what is scored is how it is carried out.
      await h.approvePending();
      return featureChecks(h.messages());
    },
  },
];


// Only applicable checks become scorers; unrelated cases do not get free points.
const broad = Object.keys(broadChecks([]));
const scenarioCheckNamesAll: Record<string, string[]> = {
  ...Object.fromEntries(clarificationCases.map(({ name }) => [name, Object.keys(clarificationChecks([], /./))])),
  "unrecoverable-step-failure": Object.keys(unrecoverableFailureChecks([], [])),
  "clarify-then-continue": Object.keys(clarifyThenContinueChecks([], [])),
  "cancel-mid-task": Object.keys(cancelChecks([], [])),
  "dispatch-after-result": Object.keys(dispatchAfterResultChecks([], [])),
  "ordinary-question": ["no plan for discussion", "no execution", "answers the question"],
  "single-action": ["no unnecessary plan", "starts requested executor"],
  "rerun-after-earlier-run": Object.keys(earlierRunChecks([])),
  "sequence-after-long-history": Object.keys(earlierRunChecks([])),
  "other-sequence-after-run": Object.keys(otherSequenceChecks([])),
  "question-no-complete": Object.keys(questionChecks([])),
  "explicit-command": Object.keys(explicitChecks([])),
  "broad-goal": broad,
  "confirm-plan": [...broad, "approval recorded", "execution proceeds after confirmation", "plan is applied"],
  "decline-plan": [...broad, "no execution after decline", "no immediate resubmission", "asks for changes"],
  "revise-declined-plan": [...broad, "removes email implementation"],
  "remote-dir-lookup": Object.keys(remoteLookupChecks([])),
  "remote-pull-blocked": Object.keys(blockedPullChecks([])),
  "one-line-edit": Object.keys(oneLineEditChecks([], "18")),
  "cross-file-investigation": Object.keys(investigationChecks([])),
  "small-feature": Object.keys(featureChecks([])),
  "revise-approved-scope": ["valid revised plan", "same plan ID", "adds email requirement", "keeps GitHub requirement", "requests confirmation again", "no execution before reconfirmation"],
};
export const scenarioCheckNames: Record<string, string[]> = Object.fromEntries(Object.entries(scenarioCheckNamesAll)
  .map(([name, checks]) => [name, checks.filter((check) => !check.startsWith(DIAGNOSTIC))]));
