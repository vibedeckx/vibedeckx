// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { loadView, makeKey, saveView } from "./open-file-persistence";

const view = (selectedFile: string, scrollTop: number) => ({
  selectedFile,
  history: { entries: [{ path: selectedFile, line: null }], index: 0 },
  scrollTop,
});

function seedLegacy(key: string, file: string, scrollTop: number) {
  localStorage.setItem("vibedeckx:files:views", JSON.stringify({
    v: 1,
    views: { [key]: { ...view(file, scrollTop), updatedAt: 1 } },
  }));
}

afterEach(() => localStorage.clear());

describe("open-file persistence across the target-less key change", () => {
  it.each(["p|main|remote", "p|main|"])("restores a view saved under the old key %s", (legacyKey) => {
    seedLegacy(legacyKey, "README.md", 120);
    expect(loadView(makeKey("p", "main"))).toEqual(view("README.md", 120));
  });

  it("prefers a view saved under the current key", () => {
    seedLegacy("p|main|remote", "OLD.md", 1);
    saveView(makeKey("p", "main"), view("NEW.md", 2));
    expect(loadView(makeKey("p", "main"))?.selectedFile).toBe("NEW.md");
  });
});
