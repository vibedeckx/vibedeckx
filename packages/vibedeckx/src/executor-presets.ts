import type { ExecutorLifecycle, ExecutorType } from "./storage/types.js";

/**
 * Ready-made executors. One list serves both ways of creating an executor:
 * the Add Executor dialog ("Select from presets", via GET /api/executor-presets)
 * and Commander's createExecutor tool (by `preset` id).
 *
 * The command presets assume a pnpm project — they are starting points, and
 * Commander is told to write the project's real command instead. The prompt
 * presets are tool-agnostic and are used as they are.
 */
export interface ExecutorPreset {
  id: string;
  name: string;
  command: string;
  executor_type: ExecutorType;
  pty: boolean;
  lifecycle: ExecutorLifecycle;
  description: string;
}

export const EXECUTOR_PRESETS: readonly ExecutorPreset[] = [
  {"id":"dev-server","name":"Dev Server","command":"pnpm dev","executor_type":"command","pty":true,"lifecycle":"service","description":"Start the development server with hot reload"},
  {"id":"build","name":"Build","command":"pnpm build","executor_type":"command","pty":true,"lifecycle":"oneshot","description":"Build the project for production"},
  {"id":"lint","name":"Lint","command":"pnpm lint","executor_type":"command","pty":true,"lifecycle":"oneshot","description":"Run the linter to check code quality"},
  {"id":"type-check","name":"Type Check","command":"npx tsc --noEmit","executor_type":"command","pty":true,"lifecycle":"oneshot","description":"Run TypeScript type checking without emitting files"},
  {"id":"test","name":"Test","command":"pnpm test","executor_type":"command","pty":true,"lifecycle":"oneshot","description":"Run the test suite"},
  {"id":"rebase-on-and-merge-into-main","name":"Rebase on and merge into main","command":"Our goal is to sync the current local branch with the local branch/worktree `main`. The two branches may have diverged.\n\nPlease do the following in order. Only proceed to the next step if the previous step succeeds:\n\n1. Rebase the current local branch onto the local branch `main`, and resolve any conflicts if needed.\n2. If, after the rebase, `main` does not yet contain the current branch's commits, switch to the `main` branch/worktree and merge the current branch into `main` using `git merge`. Do not use `git branch -f`.\n3. If the current branch is already fully contained in `main`, and `main` has newer commits, update the current branch so it includes the latest commits from `main`.\n4. Push both the current local branch and the local branch `main` to the remote.","executor_type":"prompt","pty":false,"lifecycle":"oneshot","description":"Rebase current branch onto main, merge into main, and push both branches"},
  {"id":"reset-to-main","name":"Reset to main","command":"git reset --hard main","executor_type":"command","pty":true,"lifecycle":"oneshot","description":"Hard reset the current branch to match main"},
  {"id":"push-to-remote","name":"Push to remote","command":"git push --force-with-lease","executor_type":"command","pty":true,"lifecycle":"oneshot","description":"Force push to remote with lease safety check"},
  {"id":"git-commit","name":"Git commit","command":"Inspect the modified and untracked and deleted files in the current repository, generate an appropriate commit message, and commit all relevant files.\n\nCommit message rules:\n- Use Conventional Commits format (feat:, fix:, chore:, refactor:, docs:, test:, ci:, build:, perf:, style:, etc.)\n- Choose the type that best matches the main purpose of the changes\n- Make the message specific to the actual changes\n- Keep it within 50 characters if possible\n- Use lowercase\n- Do not end with a period\n- Do not wrap the message in quotes, backticks, or markdown\n\nCommit requirements:\n- Include all relevant modified and untracked files\n- Do not include unrelated files\n- If there are no meaningful changes to commit, do not create a commit\n- Do not run tests, builds, type checks, or linters; only inspect the changes and commit\n\nWhen finished, output only the final commit message.","executor_type":"prompt","pty":false,"lifecycle":"oneshot","description":"Inspect changes, generate a conventional commit message, and commit"},
  {"id":"tag-and-push","name":"Tag and push","command":"Find the latest SemVer tag in the repository, increase the patch number by 1, create the new tag from the current commit, and push it to origin.","executor_type":"prompt","pty":false,"lifecycle":"oneshot","description":"Bump the patch version tag and push it to origin"},
];

export function findExecutorPreset(id: string): ExecutorPreset | undefined {
  return EXECUTOR_PRESETS.find((preset) => preset.id === id);
}
