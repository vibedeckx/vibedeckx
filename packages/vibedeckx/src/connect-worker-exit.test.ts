import { describe, expect, it } from "vitest";
import { workerFailureExitCode } from "./connect-worker.js";
import { DatabaseTooNewError, EXIT_DATABASE_TOO_NEW } from "./storage/schema-generation.js";

describe("workerFailureExitCode", () => {
  it("keeps the exit code a database from a newer build carries", () => {
    expect(workerFailureExitCode(Object.assign(new Error("x"), { exitCode: EXIT_DATABASE_TOO_NEW }))).toBe(65);
    expect(workerFailureExitCode(new DatabaseTooNewError("/d", 2, 1))).toBe(65);
  });

  it("is 1 for any other failure, so the process always ends non-zero", () => {
    expect(workerFailureExitCode(new Error("boom"))).toBe(1);
    expect(workerFailureExitCode("boom")).toBe(1);
    expect(workerFailureExitCode(null)).toBe(1);
    expect(workerFailureExitCode(Object.assign(new Error("x"), { exitCode: 0 }))).toBe(1);
  });
});
