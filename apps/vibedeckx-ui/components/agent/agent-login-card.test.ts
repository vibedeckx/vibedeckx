import { describe, expect, it } from "vitest";
import { triggeringUserMessage } from "./agent-login-card";
import type { AgentMessage } from "@/hooks/use-agent-session";

const user = (content: string): AgentMessage => ({ type: "user", content, timestamp: 0 });
const error: AgentMessage = { type: "error", message: "Not logged in", timestamp: 0, auth: { agentType: "claude-code" } };

describe("triggeringUserMessage", () => {
  it("is the user message of the failed turn, not the latest one", () => {
    const messages: AgentMessage[] = [
      user("first"),
      { type: "turn_end", timestamp: 0 },
      user("fix the bug"),
      { type: "assistant", content: "Not logged in · Please run /login", timestamp: 0 },
      error,
      { type: "turn_end", timestamp: 0 },
      user("sent while signing in"),
    ];
    expect(triggeringUserMessage(messages, 4)).toBe("fix the bug");
  });

  it("does not reach back past the previous turn", () => {
    const messages: AgentMessage[] = [user("old"), { type: "turn_end", timestamp: 0 }, error];
    expect(triggeringUserMessage(messages, 2)).toBeNull();
  });
});
