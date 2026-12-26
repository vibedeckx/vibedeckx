import { AlertTriangle, Check, Search } from "lucide-react";
import type { AgentMessage } from "@/hooks/use-chat-session";

type ToolUse = Extract<AgentMessage, { type: "tool_use" }>;
type ToolResult = Extract<AgentMessage, { type: "tool_result" }>;

/** [while running, once done] */
const TOOL_LABELS: Record<string, [string, string]> = {
  getExecutorStatus: ["Checking executor status", "Checked executor status"],
  listAgentSessions: ["Listing agent sessions", "Listed agent sessions"],
  getAgentConversation: ["Checking agent conversation", "Checked agent conversation"],
  listTerminals: ["Listing terminals", "Listed terminals"],
  runInTerminal: ["Sending command to terminal", "Sent command to terminal"],
  spawnAgentSession: ["Starting a coding agent", "Started a coding agent"],
  sendToAgentSession: ["Sending a message to the agent", "Sent a message to the agent"],
};

/**
 * Each call's result, by toolUseId. Calls made in parallel arrive as
 * call, call, result, result, so neighbours in the list are not pairs.
 * setPlan is left out: it renders as the plan panel/card, not as a row.
 */
export function pairToolResults(messages: AgentMessage[]): Map<string, ToolResult> {
  const calls = new Set<string>();
  const results = new Map<string, ToolResult>();
  for (const message of messages) {
    if (message.type === "tool_use" && message.toolUseId && message.tool !== "setPlan") calls.add(message.toolUseId);
    else if (message.type === "tool_result" && message.toolUseId && calls.has(message.toolUseId)) results.set(message.toolUseId, message);
  }
  return results;
}

/** The arguments that tell two calls of the same tool apart. */
function callDetail(call: ToolUse): string {
  if (!call.input || typeof call.input !== "object") return "";
  const input = call.input as Record<string, unknown>;
  const text = (key: string) => {
    const value = input[key];
    return typeof value === "string" && value.trim() ? value.trim() : null;
  };
  const parts = call.tool === "listAgentSessions"
    ? [text("scope"), text("state") === "all" ? null : text("state"), text("query") && `"${text("query")}"`]
    : [text("executorName"), text("path"), text("command")];
  return parts.filter(Boolean).join(" · ");
}

function reportsProblem(output: string): boolean {
  try {
    const result = JSON.parse(output);
    return result?.success === false || result?.sent === false || typeof result?.error === "string";
  } catch { return false; }
}

export function ToolCallRow({ call, result, running }: { call: ToolUse; result?: ToolResult; running: boolean }) {
  const [doing, done] = TOOL_LABELS[call.tool] ?? [`Running ${call.tool}`, `Ran ${call.tool}`];
  const detail = callDetail(call);
  const suffix = detail && <span className="min-w-0 truncate opacity-70">· {detail}</span>;

  if (!result) {
    return (
      <div className="flex items-center gap-2 px-4 py-2 text-xs text-muted-foreground">
        <Search className={`h-3.5 w-3.5 shrink-0 ${running ? "animate-pulse" : ""}`} />
        <span className="shrink-0">{doing}{running ? "..." : ""}</span>
        {suffix}
      </div>
    );
  }

  // Not worded as "failed": `success: false` also covers a start that may have
  // gone through. The result itself says which.
  const problem = reportsProblem(result.output);
  return (
    <details data-testid="tool-call" className="px-4 py-2 text-xs text-muted-foreground">
      <summary className="flex cursor-pointer list-none items-center gap-2 hover:text-foreground [&::-webkit-details-marker]:hidden">
        {problem
          ? <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
          : <Check className="h-3.5 w-3.5 shrink-0" />}
        <span className="shrink-0">{problem ? `${doing}: not confirmed, see result` : done}</span>
        {suffix}
      </summary>
      <pre
        className="mt-1 overflow-x-auto whitespace-pre-wrap rounded bg-muted/50 p-2"
        style={{ fontSize: "var(--conv-font-size, 12px)" }}
      >
        {result.output}
      </pre>
    </details>
  );
}
