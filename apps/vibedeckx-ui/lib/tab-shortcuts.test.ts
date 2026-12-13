// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { comboShortcutHint, isXtermPassthrough, matchComboShortcut, matchContentSearchShortcut, matchTabShortcut } from "./tab-shortcuts";

const realPlatform = Object.getOwnPropertyDescriptor(Navigator.prototype, "platform");

afterEach(() => {
  if (realPlatform) Object.defineProperty(Navigator.prototype, "platform", realPlatform);
});

function setPlatform(platform: string) {
  Object.defineProperty(Navigator.prototype, "platform", {
    get: () => platform,
    configurable: true,
  });
}

const key = (code: string, mods: Partial<KeyboardEvent>) => ({
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  code,
  ...mods,
});

describe("matchTabShortcut", () => {
  it("maps Ctrl+Alt+<letter> to tabs on non-mac", () => {
    setPlatform("Win32");
    expect(matchTabShortcut(key("KeyA", { ctrlKey: true, altKey: true }))).toBe("agent");
    expect(matchTabShortcut(key("KeyD", { ctrlKey: true, altKey: true }))).toBe("diff");
    expect(matchTabShortcut(key("KeyP", { ctrlKey: true, altKey: true }))).toBe("preview");
    expect(matchTabShortcut(key("KeyZ", { ctrlKey: true, altKey: true }))).toBeNull();
    // Mac combo and extra modifiers must not match
    expect(matchTabShortcut(key("KeyA", { ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(matchTabShortcut(key("KeyA", { ctrlKey: true, altKey: true, metaKey: true }))).toBeNull();
  });

  it("maps Ctrl+Shift+<letter> to tabs on mac", () => {
    setPlatform("MacIntel");
    expect(matchTabShortcut(key("KeyT", { ctrlKey: true, shiftKey: true }))).toBe("terminal");
    expect(matchTabShortcut(key("KeyF", { ctrlKey: true, shiftKey: true }))).toBe("files");
    expect(matchTabShortcut(key("KeyE", { ctrlKey: true, altKey: true }))).toBeNull();
  });
});

describe("comboShortcutHint", () => {
  it("renders per-platform hints", () => {
    expect(comboShortcutHint(true, "KeyD")).toBe("⌃⇧D");
    expect(comboShortcutHint(false, "KeyD")).toBe("Ctrl+Alt+D");
  });
});

describe("matchComboShortcut", () => {
  it("matches the platform combo plus the given key, and nothing else", () => {
    setPlatform("Linux x86_64");
    expect(matchComboShortcut(key("KeyR", { ctrlKey: true, altKey: true }), "KeyR")).toBe(true);
    expect(matchComboShortcut(key("KeyT", { ctrlKey: true, altKey: true }), "KeyR")).toBe(false);
    expect(matchComboShortcut(key("KeyR", { ctrlKey: true, shiftKey: true }), "KeyR")).toBe(false);
    expect(matchComboShortcut(key("KeyR", { ctrlKey: true }), "KeyR")).toBe(false);
    setPlatform("MacIntel");
    expect(matchComboShortcut(key("KeyR", { ctrlKey: true, shiftKey: true }), "KeyR")).toBe(true);
    expect(matchComboShortcut(key("KeyR", { ctrlKey: true, altKey: true }), "KeyR")).toBe(false);
  });
});

describe("isXtermPassthrough", () => {
  it("passes tab shortcuts and the Main Chat toggle through, not other combos", () => {
    setPlatform("Linux x86_64");
    expect(isXtermPassthrough(key("KeyD", { ctrlKey: true, altKey: true }))).toBe(true);
    expect(isXtermPassthrough(key("KeyM", { ctrlKey: true, altKey: true }))).toBe(true);
    expect(isXtermPassthrough(key("KeyK", { ctrlKey: true, shiftKey: true }))).toBe(true);
    expect(isXtermPassthrough(key("KeyR", { ctrlKey: true, altKey: true }))).toBe(false);
    expect(isXtermPassthrough(key("KeyM", { ctrlKey: true }))).toBe(false);
    setPlatform("MacIntel");
    expect(isXtermPassthrough(key("KeyM", { ctrlKey: true, shiftKey: true }))).toBe(true);
  });
});

describe("matchContentSearchShortcut", () => {
  it("is ⌘⇧K on macOS and Ctrl+Shift+K elsewhere, never the ⌃⇧G Gemini key", () => {
    setPlatform("MacIntel");
    expect(matchContentSearchShortcut(key("KeyK", { metaKey: true, shiftKey: true }))).toBe(true);
    expect(matchContentSearchShortcut(key("KeyK", { metaKey: true }))).toBe(false);
    expect(matchContentSearchShortcut(key("KeyK", { ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(matchContentSearchShortcut(key("KeyG", { ctrlKey: true, shiftKey: true }))).toBe(false);
    setPlatform("Linux x86_64");
    expect(matchContentSearchShortcut(key("KeyK", { ctrlKey: true, shiftKey: true }))).toBe(true);
    expect(matchContentSearchShortcut(key("KeyK", { ctrlKey: true, shiftKey: true, altKey: true }))).toBe(false);
    expect(matchContentSearchShortcut(key("KeyG", { ctrlKey: true, altKey: true }))).toBe(false);
  });
});

