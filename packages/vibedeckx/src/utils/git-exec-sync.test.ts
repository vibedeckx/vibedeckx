import { afterEach, describe, expect, it, vi } from "vitest";
import { tmpdir } from "os";
import { GitTimeoutError, logIfSlow, runGitSync, SLOW_SYNC_GIT_MS } from "./git-exec.js";

afterEach(() => vi.restoreAllMocks());

describe("runGitSync", () => {
  it("gives up on a git that does not return", () => {
    const startedAt = Date.now();
    expect(() =>
      runGitSync(tmpdir(), ["-c", "alias.hang=!sleep 10", "hang"], { timeoutMs: 200 }),
    ).toThrow(GitTimeoutError);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it("passes input and keeps ordinary failures distinct from timeouts", () => {
    expect(runGitSync(tmpdir(), ["hash-object", "--stdin"], { input: "x\n" }).trim()).toBe(
      "587be6b4c3f93f93c489c0111bba5596147a26cb",
    );
    let error: unknown;
    try {
      runGitSync(tmpdir(), ["no-such-command"]);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(GitTimeoutError);
  });
});

describe("logIfSlow", () => {
  it("logs only work over the threshold, including work that throws", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const clock = vi.spyOn(performance, "now");
    clock.mockReturnValueOnce(0).mockReturnValueOnce(SLOW_SYNC_GIT_MS - 1);
    expect(logIfSlow("fast", "/repo", () => 1)).toBe(1);
    expect(warn).not.toHaveBeenCalled();

    clock.mockReturnValueOnce(0).mockReturnValueOnce(SLOW_SYNC_GIT_MS);
    expect(() => logIfSlow("slow", "/repo", () => { throw new Error("boom"); })).toThrow("boom");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain("slow blocked the event loop for 1000ms in /repo");
  });
});
