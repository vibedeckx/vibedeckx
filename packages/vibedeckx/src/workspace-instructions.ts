/**
 * Rules of the workspace an agent session runs in, independent of any tool.
 * Delivered through each CLI's own system-prompt channel (Claude Code
 * `--append-system-prompt`, Codex `developerInstructions`, fx `systemPrompt`),
 * not through the session-tools MCP server, so sessions without it get them too.
 *
 * A workspace is bound to its checked-out branch, but agents tend to commit to
 * a new one: Claude Code's built-in guidance says to branch first when on the
 * default branch. Hence the explicit default-branch and precedence wording.
 */
export const WORKSPACE_INSTRUCTIONS = [
  "Git: this session runs in a vibedeckx workspace, which is tied to the branch currently checked out.",
  "When you commit, commit to that branch, even if it is the default branch (main/master).",
  "This overrides any general guidance to branch first.",
  "Do not create or switch branches, or add worktrees, unless the user or the project's instructions ask for it.",
  "This is not a request to commit: only commit when asked.",
].join(" ");
