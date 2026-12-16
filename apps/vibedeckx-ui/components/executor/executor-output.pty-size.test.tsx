// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ExecutorOutput } from "./executor-output";
import type { PtySize } from "@/lib/api";

// FitAddon's proposal is whatever the test says the container fits.
const fit = vi.hoisted(() => ({ cols: 120, rows: 40 }));
// Real xterm finishes parsing asynchronously; tests can hold the callbacks.
const parse = vi.hoisted(() => ({ defer: false, pending: [] as Array<() => void> }));
// Whether the mock exposes xterm's internal user-input signal.
const core = vi.hoisted(() => ({ enabled: false }));
const term = vi.hoisted(() => ({ current: null as null | { cols: number; rows: number; resizes: Array<[number, number]> } }));

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    resizes: Array<[number, number]> = [];
    options = {};
    loadAddon(addon: { _terminal?: unknown }) {
      addon._terminal = this;
    }
    element: HTMLElement | undefined = undefined;
    open(parent: HTMLElement) {
      // The real .xterm > .xterm-screen pair, so the follow scale has
      // something to measure and style.
      const xterm = document.createElement("div");
      xterm.className = "xterm";
      const screen = document.createElement("div");
      screen.className = "xterm-screen";
      xterm.appendChild(screen);
      parent.appendChild(xterm);
      this.element = xterm;
    }
    dataHandler: ((d: string) => void) | null = null;
    userInputCb: (() => void) | null = null;
    _core: unknown;
    constructor() {
      term.current = this;
      this._core = core.enabled
        ? { coreService: { onUserInput: (cb: () => void) => { this.userInputCb = cb; } } }
        : undefined;
    }
    // What xterm does for a key or paste: mark it as user input, then fire.
    userTypes(d: string) {
      this.userInputCb?.();
      this.dataHandler?.(d);
    }
    // Like the real parser: a cursor-position query in the output makes the
    // terminal answer through onData before the write completes.
    write(d: string, cb?: () => void) {
      if (d.includes("\x1b[6n")) this.dataHandler?.("\x1b[1;1R");
      if (parse.defer && cb) parse.pending.push(cb);
      else cb?.();
    }
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
      this.resizes.push([cols, rows]);
    }
    onData(handler: (d: string) => void) { this.dataHandler = handler; }
    onResize() {}
    onSelectionChange() {}
    onScroll() {}
    getSelectionPosition() { return undefined; }
    getSelection() { return ""; }
    attachCustomKeyEventHandler() {}
    focus() {}
    reset() {}
    scrollToBottom() {}
    dispose() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    _terminal?: { cols: number; rows: number; resize: (c: number, r: number) => void };
    proposeDimensions() { return { cols: fit.cols, rows: fit.rows }; }
    fit() {
      const t = this._terminal;
      if (t && (t.cols !== fit.cols || t.rows !== fit.rows)) t.resize(fit.cols, fit.rows);
    }
  },
}));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
vi.mock("@/hooks/use-terminal-settings", () => ({
  useTerminalSettings: () => ({
    settings: { fontSize: 13, fontFamily: "monospace", scrollback: 1000 },
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;
// jsdom has no layout; the test decides whether the terminal is on screen.
let boxSize = 600;
let pageVisibility: DocumentVisibilityState = "visible";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  boxSize = 600;
  pageVisibility = "visible";
  fit.cols = 120;
  fit.rows = 40;
  term.current = null;
  parse.defer = false;
  parse.pending = [];
  core.enabled = false;
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => boxSize);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => boxSize);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => pageVisibility);
  // The xterm screen's natural size: 10px per column, 20px per row.
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("xterm-screen") ? (term.current?.cols ?? 0) * 10 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("xterm-screen") ? (term.current?.rows ?? 0) * 20 : 0;
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const flushTimers = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

function render(onResize: (c: number, r: number, claim: boolean) => void, ptySize: PtySize | null | undefined) {
  act(() => {
    root!.render(<ExecutorOutput logs={[]} isPty={true} onResize={onResize} ptySize={ptySize} />);
  });
}

function xtermHost() {
  return document.querySelector('[data-testid="executor-output-layer"]')!.firstElementChild!
    .firstElementChild as HTMLElement;
}

describe("ExecutorOutput shared PTY size", () => {
  it("drives the PTY when nobody does and the terminal is on screen", async () => {
    const onResize = vi.fn();
    render(onResize, null);
    await flushTimers();
    expect(onResize).toHaveBeenCalledTimes(1);
    // A measurement, not an action: plain, so a second page measuring at the
    // same moment cannot also take it.
    expect(onResize).toHaveBeenCalledWith(120, 40, false);

    // The hub's echo makes it ours; nothing is sent again for the same size.
    render(onResize, { cols: 120, rows: 40, owner: "you", answers: true });
    await flushTimers();
    expect(onResize).toHaveBeenCalledTimes(1);

    // The driver's own layout change goes out as a plain resize.
    fit.cols = 100;
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(onResize).toHaveBeenLastCalledWith(100, 40, false);
  });

  it("sends nothing until the hub has said who drives", async () => {
    const onResize = vi.fn();
    render(onResize, undefined);
    await flushTimers();
    expect(onResize).not.toHaveBeenCalled();
    // Another page drives: follow, still silent.
    render(onResize, { cols: 80, rows: 24, owner: "other", answers: false });
    expect(onResize).not.toHaveBeenCalled();
    expect(term.current!.cols).toBe(80);
  });

  it("never measures or sends from a terminal hidden behind another tab", async () => {
    boxSize = 0;
    const onResize = vi.fn();
    render(onResize, null);
    await flushTimers();
    expect(term.current!.resizes).toEqual([]);
    // Another page released the size: a hidden page never takes it, but
    // renders at it (no measuring involved).
    render(onResize, { cols: 150, rows: 47, owner: null, answers: false });
    await flushTimers();
    expect(onResize).not.toHaveBeenCalled();
    expect(term.current!.resizes).toEqual([[150, 47]]);
  });

  it("does not push an implausibly small layout to the PTY", async () => {
    fit.cols = 10;
    fit.rows = 6;
    const onResize = vi.fn();
    render(onResize, null);
    await flushTimers();
    expect(onResize).not.toHaveBeenCalled();
  });

  it("does not claim from a background browser tab", async () => {
    pageVisibility = "hidden";
    const onResize = vi.fn();
    render(onResize, null);
    await flushTimers();
    expect(onResize).not.toHaveBeenCalled();

    pageVisibility = "visible";
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(onResize).toHaveBeenCalledWith(120, 40, false);
  });

  it("keeps a hidden follower's xterm at the broadcast size", async () => {
    const onResize = vi.fn();
    render(onResize, { cols: 80, rows: 24, owner: "other", answers: false });
    await flushTimers();
    // Switched to another tab, then the driver grows.
    boxSize = 0;
    render(onResize, { cols: 168, rows: 40, owner: "other", answers: false });
    expect(term.current!.cols).toBe(168);
    expect(term.current!.rows).toBe(40);
    expect(onResize).not.toHaveBeenCalled();
  });

  it("follows another window's size without sending, and takes over on a keystroke", async () => {
    const onResize = vi.fn();
    render(onResize, { cols: 80, rows: 24, owner: "other", answers: false });
    await flushTimers();
    expect(onResize).not.toHaveBeenCalled();
    expect(term.current!.cols).toBe(80);
    expect(term.current!.rows).toBe(24);
    expect(document.querySelector('[data-testid="pty-size-follow-badge"]')?.textContent).toContain(
      "80×24"
    );

    // The driver moves to another size: follow it, still silently.
    render(onResize, { cols: 100, rows: 30, owner: "other", answers: false });
    expect(term.current!.cols).toBe(100);
    expect(onResize).not.toHaveBeenCalled();

    act(() => {
      xtermHost().dispatchEvent(new KeyboardEvent("keydown", { key: "l", bubbles: true }));
    });
    expect(onResize).toHaveBeenCalledWith(120, 40, true);
    expect(term.current!.cols).toBe(120);
  });

  it("does not take over on bare modifiers or window-switching shortcuts", async () => {
    const onResize = vi.fn();
    render(onResize, { cols: 80, rows: 24, owner: "other", answers: false });
    await flushTimers();
    act(() => {
      for (const init of [
        { key: "Alt" },
        { key: "Meta" },
        { key: "Control" },
        { key: "Tab", metaKey: true },
        { key: "`", metaKey: true },
      ]) {
        xtermHost().dispatchEvent(new KeyboardEvent("keydown", { ...init, bubbles: true }));
      }
    });
    expect(onResize).not.toHaveBeenCalled();
    // Ctrl+C is terminal input, though.
    act(() => {
      xtermHost().dispatchEvent(new KeyboardEvent("keydown", { key: "c", ctrlKey: true, bubbles: true }));
    });
    expect(onResize).toHaveBeenCalledWith(120, 40, true);
  });

  it("keeps following when the driving window leaves, until this one is used", async () => {
    const onResize = vi.fn();
    render(onResize, { cols: 80, rows: 24, owner: "other", answers: false });
    await flushTimers();
    render(onResize, { cols: 80, rows: 24, owner: null, answers: false });
    expect(onResize).not.toHaveBeenCalled();
    expect(term.current!.cols).toBe(80);
    expect(document.querySelector('[data-testid="pty-size-follow-badge"]')).not.toBeNull();

    act(() => {
      xtermHost().dispatchEvent(new KeyboardEvent("keydown", { key: "l", bubbles: true }));
    });
    expect(onResize).toHaveBeenCalledWith(120, 40, true);
  });

  it("follows an unowned size even when it is its own, until used", async () => {
    // Same size proves nothing about who drove before; only an action claims.
    const onResize = vi.fn();
    render(onResize, { cols: 120, rows: 40, owner: null, answers: false });
    await flushTimers();
    expect(onResize).not.toHaveBeenCalled();
    act(() => {
      xtermHost().dispatchEvent(new KeyboardEvent("keydown", { key: "l", bubbles: true }));
    });
    expect(onResize).toHaveBeenCalledWith(120, 40, true);
  });

  it("parses output at the shared size in a terminal that was never shown", async () => {
    boxSize = 0;
    const writes: Array<[number, string]> = [];
    const spyWrite = (logs: Array<{ type: "pty"; data: string }>, ptySize: PtySize) => {
      act(() => {
        root!.render(<ExecutorOutput logs={logs} isPty={true} onResize={vi.fn()} ptySize={ptySize} />);
      });
    };
    const first = [{ type: "pty" as const, data: "a" }];
    spyWrite(first, { cols: 168, rows: 40, owner: "other", answers: false });
    await flushTimers();
    const t = term.current as unknown as { cols: number; write: (d: string, cb?: () => void) => void };
    const original = t.write.bind(t);
    t.write = (d, cb) => { writes.push([t.cols, d]); original(d, cb); };
    // The driver shrinks, then more output arrives — all while never shown.
    spyWrite(first, { cols: 95, rows: 40, owner: "other", answers: false });
    spyWrite([...first, { type: "pty", data: "b" }], { cols: 95, rows: 40, owner: "other", answers: false });
    expect(t.cols).toBe(95);
    expect(writes).toEqual([[95, "b"]]);
    expect(term.current!.resizes).toEqual([[168, 40], [95, 40]]);
  });

  it("takes over from the badge button", async () => {
    const onResize = vi.fn();
    render(onResize, { cols: 80, rows: 24, owner: "other", answers: false });
    await flushTimers();
    const button = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent === "Use this window"
    )!;
    act(() => button.click());
    expect(onResize).toHaveBeenCalledWith(120, 40, true);
  });
});

describe("ExecutorOutput shared PTY size — takeover", () => {
  it("sends one claim for a burst of keystrokes before the hub's echo", async () => {
    const onResize = vi.fn();
    render(onResize, { cols: 80, rows: 24, owner: "other", answers: false });
    await flushTimers();
    act(() => {
      for (const key of ["l", "s", "Enter"]) {
        xtermHost().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      }
    });
    expect(onResize).toHaveBeenCalledTimes(1);
  });
});

describe("ExecutorOutput shared PTY size — follow scale", () => {
  const xterm = () => document.querySelector(".xterm") as HTMLElement;

  it("shrinks a larger driver size to fit this window, and restores on takeover", async () => {
    const onResize = vi.fn();
    // 120 cols × 10px = 1200px wide, 40 rows × 20px = 800px tall, in a 600px box.
    render(onResize, { cols: 120, rows: 40, owner: "other", answers: false });
    await flushTimers();
    expect(xterm().style.transform).toBe("scale(0.5)");
    expect(xterm().style.width).toBe("1200px");

    fit.cols = 60;
    fit.rows = 30;
    act(() => {
      xtermHost().dispatchEvent(new KeyboardEvent("keydown", { key: "l", bubbles: true }));
    });
    expect(onResize).toHaveBeenCalledWith(60, 30, true);
    expect(xterm().style.transform).toBe("");
    expect(xterm().style.width).toBe("");
  });

  it("never enlarges a smaller driver size", async () => {
    render(vi.fn(), { cols: 30, rows: 10, owner: "other", answers: false });
    await flushTimers();
    expect(xterm().style.transform).toBe("");
    expect(xterm().style.width).toBe("300px");
  });
});

describe("ExecutorOutput shared PTY size — terminal query replies", () => {
  function renderWith(logs: Array<{ type: "pty"; data: string }>, ptySize: PtySize | null, onInput: (d: string) => void) {
    act(() => {
      root!.render(
        <ExecutorOutput logs={logs} isPty={true} onInput={onInput} onResize={vi.fn()} ptySize={ptySize} muteInput={false} />
      );
    });
  }
  const query = { type: "pty" as const, data: "\x1b[6n" };

  it("lets only the driving page answer the program's queries", async () => {
    const onInput = vi.fn();
    renderWith([], { cols: 80, rows: 24, owner: "other", answers: false }, onInput);
    await flushTimers();
    renderWith([query], { cols: 80, rows: 24, owner: "other", answers: false }, onInput);
    expect(onInput).not.toHaveBeenCalled();

    // Same for a never-shown page parsing at the shared size.
    act(() => root!.unmount());
    root = createRoot(container!);
    boxSize = 0;
    const hidden = vi.fn();
    renderWith([], { cols: 80, rows: 24, owner: "other", answers: false }, hidden);
    await flushTimers();
    renderWith([query], { cols: 80, rows: 24, owner: "other", answers: false }, hidden);
    expect(hidden).not.toHaveBeenCalled();
  });

  it("answers as the driver, or as the only page", async () => {
    const onInput = vi.fn();
    renderWith([], { cols: 120, rows: 40, owner: "you", answers: true }, onInput);
    await flushTimers();
    renderWith([query], { cols: 120, rows: 40, owner: "you", answers: true }, onInput);
    expect(onInput).toHaveBeenCalledWith("\x1b[1;1R");

    act(() => root!.unmount());
    root = createRoot(container!);
    const solo = vi.fn();
    renderWith([], null, solo);
    await flushTimers();
    renderWith([query], null, solo);
    expect(solo).toHaveBeenCalledWith("\x1b[1;1R");
  });

  it("forwards a follower's typing while output is still parsing", async () => {
    const onInput = vi.fn();
    renderWith([], { cols: 80, rows: 24, owner: "other", answers: false }, onInput);
    await flushTimers();
    parse.defer = true; // a stream of output the parser is still working on
    renderWith([{ type: "pty", data: "x".repeat(10) }], { cols: 80, rows: 24, owner: "other", answers: false }, onInput);
    const fire = (d: string) => act(() => { (term.current as unknown as { dataHandler: (d: string) => void }).dataHandler(d); });
    fire("\x03"); // ^C to stop it
    fire("\x1b[2;5R"); // but a reply-shaped write is the parser answering
    expect(onInput.mock.calls).toEqual([["\x03"]]);
    act(() => { parse.pending.splice(0).forEach((cb) => cb()); });
  });

  it("answers while nobody drives if the hub names this page", async () => {
    const onInput = vi.fn();
    renderWith([], { cols: 80, rows: 24, owner: null, answers: true }, onInput);
    await flushTimers();
    renderWith([query], { cols: 80, rows: 24, owner: null, answers: true }, onInput);
    expect(onInput).toHaveBeenCalledWith("\x1b[1;1R");
  });

  it("still forwards a follower's own typing", async () => {
    const onInput = vi.fn();
    renderWith([], { cols: 80, rows: 24, owner: "other", answers: false }, onInput);
    await flushTimers();
    act(() => { (term.current as unknown as { dataHandler: (d: string) => void }).dataHandler("l"); });
    expect(onInput).toHaveBeenCalledWith("l");
  });
});

describe("ExecutorOutput shared PTY size — xterm's user-input signal", () => {
  function renderWith(logs: Array<{ type: "pty"; data: string }>, ptySize: PtySize | null, onInput: (d: string) => void) {
    act(() => {
      root!.render(
        <ExecutorOutput logs={logs} isPty={true} onInput={onInput} onResize={vi.fn()} ptySize={ptySize} muteInput={false} />
      );
    });
  }
  type MockTerm = { userTypes: (d: string) => void; dataHandler: (d: string) => void };
  const follower: PtySize = { cols: 80, rows: 24, owner: "other", answers: false };

  it("drops everything xterm generates on a non-answering page, whatever its shape", async () => {
    core.enabled = true;
    const onInput = vi.fn();
    renderWith([], follower, onInput);
    await flushTimers();
    const t = term.current as unknown as MockTerm;
    // Replies, including the ANSI mode report the regex once missed — and
    // even outside any parse window.
    act(() => {
      for (const reply of ["\x1b[4;2$y", "\x1b[1;1R", "\x1b[?1;2c", "\x1b[I"]) t.dataHandler(reply);
    });
    expect(onInput).not.toHaveBeenCalled();
    // The user's own input, even reply-shaped (Shift+F3 is CSI 1;2R).
    act(() => {
      t.userTypes("\x03");
      t.userTypes("\x1b[1;2R");
    });
    expect(onInput.mock.calls).toEqual([["\x03"], ["\x1b[1;2R"]]);
  });

  it("forwards generated replies on the page the hub names", async () => {
    core.enabled = true;
    const onInput = vi.fn();
    renderWith([], { cols: 80, rows: 24, owner: "you", answers: true }, onInput);
    await flushTimers();
    act(() => { (term.current as unknown as MockTerm).dataHandler("\x1b[4;2$y"); });
    expect(onInput).toHaveBeenCalledWith("\x1b[4;2$y");
  });

  it("falls back to reply shapes, ANSI mode reports included", async () => {
    const onInput = vi.fn();
    renderWith([], follower, onInput);
    await flushTimers();
    parse.defer = true;
    renderWith([{ type: "pty", data: "\x1b[4$p" }], follower, onInput);
    act(() => { (term.current as unknown as MockTerm).dataHandler("\x1b[4;2$y"); });
    expect(onInput).not.toHaveBeenCalled();
    act(() => { parse.pending.splice(0).forEach((cb) => cb()); });
  });
});
