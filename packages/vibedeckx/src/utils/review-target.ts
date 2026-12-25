import { createHash } from "crypto";
import { GitTimeoutError, logIfSlow, runGitSync } from "./git-exec.js";

/**
 * Lightweight capture of the workspace state at review time (spec §3.3).
 * We store a digest, never the patch text itself (size / binary / sensitive
 * content concerns). The digest covers uncommitted changes and untracked
 * files, which a bare HEAD comparison would miss.
 */
export interface ReviewTarget {
  baseHead: string | null;
  diffDigest: string | null;
  diffStat: string | null;
  capturedAt: number;
}

export function captureReviewTarget(worktreePath: string): ReviewTarget {
  return logIfSlow("review target", worktreePath, () => readReviewTarget(worktreePath));
}

function readReviewTarget(worktreePath: string): ReviewTarget {
  try {
    const baseHead = runGitSync(worktreePath, ["rev-parse", "HEAD"]).trim();
    const diff = runGitSync(worktreePath, ["diff"]);
    const status = runGitSync(worktreePath, ["status", "--porcelain"]);
    const diffDigest = createHash("sha256")
      .update(diff)
      .update("\0")
      .update(status)
      .digest("hex");
    const diffStat = runGitSync(worktreePath, ["diff", "--shortstat"]).trim() || null;
    return { baseHead, diffDigest, diffStat, capturedAt: Date.now() };
  } catch (err) {
    if (err instanceof GitTimeoutError) {
      console.warn(`[ReviewTarget] capture of ${worktreePath} skipped: ${err.message}`);
    }
    return {
      baseHead: null,
      diffDigest: null,
      diffStat: null,
      capturedAt: Date.now(),
    };
  }
}

export function hasDrifted(
  worktreePath: string,
  target: ReviewTarget
): boolean {
  if (!target.baseHead || !target.diffDigest) return false;
  const current = captureReviewTarget(worktreePath);
  if (!current.baseHead || !current.diffDigest) return false;
  return (
    current.baseHead !== target.baseHead ||
    current.diffDigest !== target.diffDigest
  );
}
