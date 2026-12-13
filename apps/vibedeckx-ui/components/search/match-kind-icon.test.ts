import { describe, expect, it } from "vitest";
import { Bot, Cloud, Terminal, User, Wrench } from "lucide-react";
import { matchKindVisual } from "./match-kind-icon";

describe("matchKindVisual", () => {
  it("uses the conversation's icons: user, agent, tools and their outputs", () => {
    expect(matchKindVisual("user", null).Icon).toBe(User);
    expect(matchKindVisual("assistant", "codex")).toMatchObject({ Icon: Bot, tone: expect.stringContaining("text-green-500") });
    expect(matchKindVisual("Bash", null).Icon).toBe(Terminal);
    // A result shows its tool's icon.
    expect(matchKindVisual("Bash output", null)).toEqual(matchKindVisual("Bash", null));
    expect(matchKindVisual("mcp__cross-remote__remote_bash output", null).Icon).toBe(Cloud);
    expect(matchKindVisual("mcp__other__thing", null).Icon).toBe(Wrench);
  });
});
