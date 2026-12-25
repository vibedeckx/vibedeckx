import { execFile, execFileSync } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

const MAX_BUFFER = 10 * 1024 * 1024;

/**
 * Per git call. Kept under the hub's 30s tunnel timeout so a slow repo comes
 * back to the user as the route's own error, not a generic proxy timeout.
 */
export const GIT_TIMEOUT_MS = 20_000;

/** A git call outlived its timeout. Carries the HTTP status routes answer with. */
export class GitTimeoutError extends Error {
  readonly statusCode = 504;

  constructor(args: string[], timeoutMs: number) {
    super(`git ${args[0] ?? ""} timed out after ${timeoutMs}ms — the repository may be too large or busy`);
    this.name = "GitTimeoutError";
  }
}

/**
 * Run git without blocking the event loop. Request paths must use this rather
 * than execFileSync: a slow git (huge repo, index lock, slow disk) should hold
 * only its own request, not every session stream and terminal on the machine.
 *
 * Throws GitTimeoutError on timeout, and execFile's error for any other
 * failure (non-zero exit, oversized output).
 */
export async function runGit(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      encoding: "utf-8",
      maxBuffer: MAX_BUFFER,
      timeout: timeoutMs,
    });
    return stdout;
  } catch (err) {
    // execFile's timeout kills the child and flags the error `killed`. An
    // over-maxBuffer kill is excluded: that's an oversized output, not a slow one.
    const e = err as { killed?: boolean; code?: unknown } | null;
    if (e?.killed === true && e.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw new GitTimeoutError(args, timeoutMs);
    }
    throw err;
  }
}

/** For catch blocks that read a git failure as "no": let a timeout through instead. */
export function rethrowGitTimeout(err: unknown): void {
  if (err instanceof GitTimeoutError) throw err;
}

/**
 * Run a read-only git command synchronously, with a timeout. It blocks the
 * event loop, so prefer runGit; this is for callers that rely on nothing else
 * running meanwhile (a turn snapshot must not pick up the next turn's edits).
 * The timeout turns a hung git into an ordinary failure instead of a worker
 * that never comes back. Not for commands that modify the repository: the
 * timeout would stop them halfway.
 */
export function runGitSync(
  cwd: string,
  args: string[],
  opts: { input?: string; timeoutMs?: number } = {},
): string {
  const timeoutMs = opts.timeoutMs ?? GIT_TIMEOUT_MS;
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf-8",
      maxBuffer: MAX_BUFFER,
      input: opts.input,
      timeout: timeoutMs,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ETIMEDOUT") {
      throw new GitTimeoutError(args, timeoutMs);
    }
    throw err;
  }
}

/** Synchronous git work longer than this is logged: it stalled the whole process. */
export const SLOW_SYNC_GIT_MS = 1_000;

/** Run `work` (synchronous git calls) and log it when it was slow. */
export function logIfSlow<T>(label: string, cwd: string, work: () => T): T {
  const startedAt = performance.now();
  try {
    return work();
  } finally {
    const ms = Math.round(performance.now() - startedAt);
    if (ms >= SLOW_SYNC_GIT_MS) {
      console.warn(`[SlowGit] ${label} blocked the event loop for ${ms}ms in ${cwd}`);
    }
  }
}
