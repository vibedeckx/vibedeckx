import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Storage } from "../storage/types.js";

const runGitSync = vi.hoisted(() => vi.fn());
vi.mock("./git-exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./git-exec.js")>()),
  runGitSync,
}));

const { GitTimeoutError } = await import("./git-exec.js");
const { captureSnapshot, computeScope, recordTurnSnapshot } = await import("./review-snapshot.js");
const { captureReviewTarget } = await import("./review-target.js");

/** Every git command answers except `hung`, which times out. */
function hangOn(hung: string): void {
  runGitSync.mockImplementation((_cwd: string, args: string[]) => {
    if (args.includes(hung)) throw new GitTimeoutError(args, 20_000);
    if (args.includes("rev-parse")) return "head\n";
    if (args.includes("ls-files")) return "a.ts\nb.ts\nc.ts\n";
    return "";
  });
}
const callsTo = (name: string) =>
  runGitSync.mock.calls.filter(([, args]) => (args as string[]).includes(name)).length;

beforeEach(() => {
  runGitSync.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("review git timeouts", () => {
  it("drops the snapshot without retrying file by file", () => {
    hangOn("hash-object");
    expect(captureSnapshot("/repo")).toBeNull();
    expect(callsTo("hash-object")).toBe(1);
  });

  it("fails the scope instead of reading a timeout as a missing file", () => {
    hangOn("cat-file");
    const start = { head: "h", dirty: {} };
    const end = { head: "h", dirty: { "a.ts": "1", "b.ts": "2" } };
    expect(() => computeScope(start, end, "/repo")).toThrow(GitTimeoutError);
    expect(callsTo("cat-file")).toBe(1);
    expect(callsTo("rev-parse")).toBe(0);
  });

  it("degrades the review target after one timeout", () => {
    hangOn("diff");
    expect(captureReviewTarget("/repo")).toMatchObject({ baseHead: null, diffDigest: null });
    expect(callsTo("diff")).toBe(1);
  });

  it("does not repeat a capture the caller already saw fail", async () => {
    await recordTurnSnapshot({} as Storage, "s1", -1, "/repo", null);
    expect(runGitSync).not.toHaveBeenCalled();
  });
});
