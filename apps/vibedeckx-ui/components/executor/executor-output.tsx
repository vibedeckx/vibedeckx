"use client";

import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { Circle, Square, Info, Copy, ListFilter, Maximize2, Minimize2 } from "lucide-react";
import { toast } from "sonner";
import type { LogMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { isXtermPassthrough } from "@/lib/tab-shortcuts";
import { applyFilters, collectLogicalLines, type TerminalFilter } from "@/lib/terminal-filter";
import { useTerminalSettings } from "@/hooks/use-terminal-settings";
import { TerminalFilterBar } from "./terminal-filter-bar";
import { TerminalFilterView } from "./terminal-filter-view";
import {
  SelectionCopyButton,
  placeAboveSelection,
  type SelectionAnchor,
} from "./selection-copy-button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

// Strip ANSI escape sequences (CSI, OSC, and single-char escapes) for
// clipboard-friendly plain text.
const ANSI_REGEX =
  // eslint-disable-next-line no-control-regex
  /\x1B(?:\][^\x07]*(?:\x07|\x1B\\)|[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

function stripAnsi(input: string): string {
  return input.replace(ANSI_REGEX, "");
}

export interface TerminalFocusHandle {
  /** Give the xterm instance keyboard focus. No-op for read-only output. */
  focus: () => void;
}

interface ExecutorOutputProps {
  logs: LogMessage[];
  isPty: boolean;
  className?: string;
  onInput?: (data: string) => void;
  onResize?: (cols: number, rows: number) => void;
  muteInput?: boolean;
  // Lets the host move keyboard focus into the terminal (e.g. when the
  // Terminal tab is opened). Imperative rather than a prop flag because
  // focusing is a one-shot action, not a state the panel should re-assert.
  focusHandle?: Ref<TerminalFocusHandle>;
  // Debug/identification metadata for the process this window is rendering.
  // Surfaced via the info button so the processId can be matched against the
  // SSE console logs and the `/api/executor-logs/stream` frames.
  processId?: string | null;
  executorId?: string;
  target?: string;
  status?: string;
  exitCode?: number | null;
}

// Always use xterm.js for rendering to properly interpret ANSI escape codes
export function ExecutorOutput({
  logs,
  isPty,
  className,
  onInput,
  onResize,
  muteInput,
  focusHandle,
  processId,
  executorId,
  target,
  status,
  exitCode,
}: ExecutorOutputProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const lastLogIndexRef = useRef(0);
  // Count of replayed-history chunks still queued in xterm's write buffer.
  // xterm parses write() data asynchronously (12ms time slices), so responses
  // it generates to query sequences embedded in replayed history (DA1, CPR,
  // OSC 10/11, DECRQM…) are emitted via onData AFTER history_end has flipped
  // muteInput back to false. Forwarding those responses to the idle shell
  // makes readline echo them as garbage ("0;276;0c10;rgb:fafa/…"), which then
  // lands in the server-side log history and replays forever. The counter is
  // incremented before each historical write and decremented in that write's
  // parse-completion callback — which xterm fires strictly after all onData
  // events for the chunk — so the mute covers exactly the replayed bytes.
  const historyParseMuteRef = useRef(0);
  // PTY bytes held back until the first successful fit(). The panel mounts
  // hidden (display:none) behind other tabs, where the 0×0 guards below skip
  // fit and xterm sits at its default 80×24 — but the WS connects and replays
  // history immediately. Replayed prompt-redraw sequences encode the width
  // they were emitted at, so parsing them at 80 cols renders mangled wraps
  // that flash when the tab is first opened. Buffering until the terminal has
  // its real geometry makes the first paint correct. Only the pre-first-fit
  // window is deferred: after that, a hidden terminal keeps its last real
  // size, so direct writes are safe.
  const fittedRef = useRef(false);
  const pendingHistRef = useRef("");
  const pendingLiveRef = useRef("");
  // Buffering alone doesn't make the first open clean: xterm parses a large
  // write() in 12ms slices and paints between slices, so a multi-MB replay
  // still streams past as a visible scroll-through of stale history. Keep the
  // terminal transparent (opacity, not display — fit() needs layout) until the
  // flushed history has fully parsed, then show the settled screen in one
  // frame.
  const [revealed, setRevealed] = useState(false);
  // Maximized = the same xterm instance re-positioned as a fixed, viewport-
  // sized layer. It is deliberately NOT a Dialog/portal: moving the subtree
  // would remount xterm and replay the whole log buffer, whereas re-styling
  // the existing container just fires the ResizeObserver below, which re-fits
  // and pushes the larger geometry to the PTY (and the smaller one on
  // restore). Escape is not bound — it is a live keystroke for the shell.
  const [maximized, setMaximized] = useState(false);
  // Line filter = a read-only overlay over the rendered buffer (see
  // lib/terminal-filter.ts for why it is not a transform of the byte stream).
  // The xterm underneath keeps receiving writes and fitting as normal; the
  // overlay is recomputed from `buffer.active` whenever a write has parsed.
  const [filters, setFilters] = useState<TerminalFilter[]>([]);
  const [filterInputOpen, setFilterInputOpen] = useState(false);
  const [filterResult, setFilterResult] = useState<{ lines: string[]; total: number } | null>(null);
  // Bumped when the init effect creates a Terminal (so the filter subscription
  // re-attaches to the live instance, not a disposed one) and when the buffer
  // is reset() on a log clear — reset() does not fire onWriteParsed, so
  // without this a filtered view would keep showing the cleared output until
  // the next write.
  const [terminalEpoch, setTerminalEpoch] = useState(0);
  const filterActive = filters.length > 0;
  // While the overlay covers the terminal, keystrokes must not reach the shell
  // (the user cannot see the echo). Read via ref inside the onData handler,
  // which is bound once at terminal creation.
  const filterActiveRef = useRef(filterActive);
  useEffect(() => {
    filterActiveRef.current = filterActive;
  }, [filterActive]);
  // Floating copy button over a mouse selection in the xterm. Hidden while
  // the pointer is down so it does not flicker under a drag.
  const [xtermSelection, setXtermSelection] = useState<SelectionAnchor | null>(null);
  const pointerDownRef = useRef(false);
  const layerRef = useRef<HTMLDivElement>(null);
  const processIdRef = useRef(processId);
  useEffect(() => {
    processIdRef.current = processId;
  }, [processId]);
  const muteInputRef = useRef(muteInput);
  if (muteInputRef.current !== muteInput) {
    console.log(`[ExecutorOutput] muteInput changed: ${muteInputRef.current} → ${muteInput}`);
  }
  muteInputRef.current = muteInput;

  const { settings: terminalSettings } = useTerminalSettings();
  const initialSettingsRef = useRef(terminalSettings);

  const [isCapturing, setIsCapturing] = useState(false);
  const captureStartRef = useRef(0);
  const logsRef = useRef(logs);
  logsRef.current = logs;

  const handleCaptureToggle = async () => {
    if (!isCapturing) {
      captureStartRef.current = logsRef.current.length;
      setIsCapturing(true);
      return;
    }

    const current = logsRef.current;
    // If logs were reset since capture started, fall back to capturing all.
    const startIdx = Math.min(captureStartRef.current, current.length);
    const captured = current
      .slice(startIdx)
      .map((log) =>
        log.type === "stdout" || log.type === "stderr" || log.type === "pty"
          ? log.data
          : ""
      )
      .join("");
    setIsCapturing(false);

    // Semantics: record the raw output for the interval, then on stop apply
    // whatever filters are active at that moment. This is deliberately NOT
    // "what the user saw": rules changed mid-capture apply to the whole
    // interval, and the raw stream differs from the rendered buffer where
    // output overwrites itself (`\r` progress bars keep every matching
    // frame, clear-line sequences are stripped, not applied). Good enough
    // for log-style output; a faithful replay would have to record buffer
    // changes instead.
    const plain = stripAnsi(captured);
    const text =
      filters.length > 0 ? applyFilters(plain.split(/\r?\n/), filters).join("\n") : plain;
    if (!text) {
      toast.info(
        filters.length > 0
          ? "Capture stopped — no output matched the filters"
          : "Capture stopped — no output to copy"
      );
      return;
    }

    try {
      await navigator.clipboard.writeText(text);
      toast.success(
        filters.length > 0
          ? "Copied filtered captured output to clipboard"
          : "Copied captured output to clipboard"
      );
    } catch {
      toast.error("Failed to copy to clipboard");
    }
  };

  // Every PTY resize is replayed forever through the shell's prompt redraw,
  // so record each one this client pushes together with the layout that
  // produced it. A "narrow replay" report can then be checked against:
  //   cols small AND container narrow  → a genuinely narrow layout (phone,
  //     narrow window, persisted splitter position);
  //   cols small BUT container wide    → FitAddon measured bad cell metrics
  //     (e.g. right after display:none → visible), not a layout issue.
  // This only sees THIS client; the server-side "[WebSocket] resize" log is
  // the cross-client view (which device pushed what to a given process).
  const logResize = useCallback((cols: number, rows: number) => {
    const el = containerRef.current;
    console.log(
      `[ExecutorOutput] resize → PTY ${cols}x${rows}` +
        ` process=${processIdRef.current ?? "?"}` +
        ` container=${el?.clientWidth ?? 0}x${el?.clientHeight ?? 0}px` +
        ` viewport=${typeof window !== "undefined" ? `${window.innerWidth}x${window.innerHeight}px` : "?"}`
    );
  }, []);

  const writeToTerminal = useCallback(
    (historical: string, live: string, onAllParsed?: () => void) => {
      const terminal = terminalRef.current;
      if (!terminal) {
        onAllParsed?.();
        return;
      }
      // onAllParsed must ride the LAST enqueued write: xterm parses queued
      // writes in order with renders in between, so firing it after historical
      // alone would reveal a stale frame that the (possibly large, up to the
      // 1MB pre-fit cap) live tail then visibly rewrites.
      if (historical) {
        historyParseMuteRef.current++;
        try {
          terminal.write(historical, () => {
            historyParseMuteRef.current = Math.max(0, historyParseMuteRef.current - 1);
            if (!live) onAllParsed?.();
          });
        } catch (err) {
          historyParseMuteRef.current = Math.max(0, historyParseMuteRef.current - 1);
          // Last-resort guard: never let a terminal write crash the React tree.
          console.error("[ExecutorOutput] terminal write failed", err);
          if (!live) onAllParsed?.();
        }
      } else if (!live) {
        onAllParsed?.();
      }
      if (live) {
        try {
          terminal.write(live, () => onAllParsed?.());
        } catch (err) {
          console.error("[ExecutorOutput] terminal write failed", err);
          onAllParsed?.();
        }
      }
    },
    []
  );

  // Called after the first successful fit(): the terminal now has its real
  // geometry, so everything held back can be parsed without mis-wrapping.
  const markFittedAndFlush = useCallback(() => {
    fittedRef.current = true;
    const historical = pendingHistRef.current;
    const live = pendingLiveRef.current;
    pendingHistRef.current = "";
    pendingLiveRef.current = "";
    if (historical || live) {
      // Reveal only once every buffered byte has parsed: the callback fires
      // after the final queued write's last slice, when the buffer shows the
      // settled end state instead of the scroll-through.
      writeToTerminal(historical, live, () => {
        terminalRef.current?.scrollToBottom();
        setRevealed(true);
      });
    } else {
      setRevealed(true);
    }
  }, [writeToTerminal]);

  // fit() returning is not proof of a fit: FitAddon silently no-ops when cell
  // measurements are unavailable, which can happen right after a display:none
  // mount before xterm has re-measured glyphs. Gate the flush on
  // proposeDimensions() yielding real numbers — the same check fit() uses
  // internally — so history is never parsed at the default 80 cols.
  const fitRetryRafRef = useRef<number | null>(null);

  const tryFitAndFlush = useCallback((): boolean => {
    const el = containerRef.current;
    const fitAddon = fitAddonRef.current;
    if (!el || !fitAddon || el.clientWidth === 0 || el.clientHeight === 0) return false;
    const dims = fitAddon.proposeDimensions();
    if (
      !dims ||
      !Number.isFinite(dims.cols) ||
      !Number.isFinite(dims.rows) ||
      dims.cols <= 0 ||
      dims.rows <= 0
    ) {
      return false;
    }
    try {
      fitAddon.fit();
    } catch {
      return false;
    }
    markFittedAndFlush();
    return true;
  }, [markFittedAndFlush]);

  // Container visible but glyphs not yet measurable: retry once per frame
  // until measurement lands, else the buffered replay would strand forever
  // (no further ResizeObserver event fires without a size change). Stops on
  // success, on hide (the observer re-arms it on the next 0→real transition),
  // and on dispose.
  const scheduleFitRetry = useCallback(() => {
    if (fitRetryRafRef.current !== null) return;
    const tick = () => {
      fitRetryRafRef.current = null;
      if (fittedRef.current || !terminalRef.current) return;
      const el = containerRef.current;
      if (!el || el.clientWidth === 0 || el.clientHeight === 0) return;
      if (!tryFitAndFlush()) {
        fitRetryRafRef.current = requestAnimationFrame(tick);
      }
    };
    fitRetryRafRef.current = requestAnimationFrame(tick);
  }, [tryFitAndFlush]);

  // Position from xterm's data, not its rendering: getSelectionPosition()
  // (0-based column, absolute buffer row — the d.ts "1-based" comment is
  // stale) and buffer.viewportY are both current when onSelectionChange /
  // onScroll fire, whereas the selection layer is redrawn a frame later.
  // The DOM renderer keeps one fixed-size element per viewport row, so the
  // start cell's pixel box is that row's rect plus column × cell width.
  const placeXtermSelection = useCallback(() => {
    const terminal = terminalRef.current;
    const host = layerRef.current;
    if (!terminal || !host || pointerDownRef.current) {
      setXtermSelection(null);
      return;
    }
    const pos = terminal.getSelectionPosition();
    if (!pos) {
      setXtermSelection(null);
      return;
    }
    const viewportY = terminal.buffer.active.viewportY;
    const startRow = pos.start.y - viewportY;
    const endRow = pos.end.y - viewportY;
    // Anchor on the first selected row that is on screen; none → no button.
    if (endRow < 0 || startRow >= terminal.rows) {
      setXtermSelection(null);
      return;
    }
    const row = Math.max(startRow, 0);
    const col = row === startRow ? pos.start.x : 0;
    const rowEl = terminal.element?.querySelectorAll<HTMLElement>(".xterm-rows > div")[row];
    const rowRect = rowEl?.getBoundingClientRect();
    if (!rowRect || rowRect.width === 0) {
      setXtermSelection(null);
      return;
    }
    const cellWidth = rowRect.width / terminal.cols;
    setXtermSelection(
      placeAboveSelection(
        { top: rowRect.top, bottom: rowRect.bottom, left: rowRect.left + col * cellWidth },
        host.getBoundingClientRect()
      )
    );
  }, []);

  const handleXtermPointerDown = useCallback(() => {
    pointerDownRef.current = true;
    setXtermSelection(null);
    // The drag may end outside the terminal; window sees it regardless.
    window.addEventListener(
      "pointerup",
      () => {
        pointerDownRef.current = false;
        placeXtermSelection();
      },
      { once: true }
    );
  }, [placeXtermSelection]);

  const copyXtermSelection = async () => {
    const text = terminalRef.current?.getSelection() ?? "";
    setXtermSelection(null);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast.success("Copied selection");
    } catch {
      toast.error("Failed to copy to clipboard");
    }
  };

  // Initialize terminal
  useEffect(() => {
    if (!containerRef.current || terminalRef.current) return;

    const initial = initialSettingsRef.current;
    const terminal = new Terminal({
      cursorBlink: isPty, // Only blink cursor in PTY mode
      cursorStyle: isPty ? "block" : "underline",
      disableStdin: !isPty, // Disable input in non-PTY mode
convertEol: true, // Convert \n to \r\n for proper line handling on macOS
      fontSize: initial.fontSize,
      fontFamily: initial.fontFamily,
      scrollback: initial.scrollback,
      theme: {
        background: "#09090b",
        foreground: "#fafafa",
        cursor: isPty ? "#fafafa" : "#09090b", // Hide cursor in non-PTY mode
        cursorAccent: "#09090b",
        selectionBackground: "#3f3f46",
        black: "#09090b",
        red: "#f87171",
        green: "#4ade80",
        yellow: "#facc15",
        blue: "#60a5fa",
        magenta: "#c084fc",
        cyan: "#22d3ee",
        white: "#fafafa",
        brightBlack: "#71717a",
        brightRed: "#fca5a5",
        brightGreen: "#86efac",
        brightYellow: "#fde047",
        brightBlue: "#93c5fd",
        brightMagenta: "#d8b4fe",
        brightCyan: "#67e8f9",
        brightWhite: "#ffffff",
      },
      allowProposedApi: true,
    });

    const fitAddon = new FitAddon();
    const webLinksAddon = new WebLinksAddon();

    terminal.loadAddon(fitAddon);
    terminal.loadAddon(webLinksAddon);

    // Let workspace tab shortcuts pass through a focused terminal: returning
    // false makes xterm skip the key entirely (no control bytes reach the
    // PTY — ⌃⇧D would otherwise arrive as ^D and EOF the shell) while the
    // event still bubbles to the window listener that switches tabs.
    terminal.attachCustomKeyEventHandler((event) => !isXtermPassthrough(event));

    terminal.open(containerRef.current);

    // Delay fit to ensure container is ready. Cleared on cleanup so an effect
    // restart can't fit a disposed terminal and flush through the replacement
    // before it has fitted.
    const initialFitTimer = setTimeout(() => {
      try {
        // Skip fit while the container is hidden (0×0): fitting against no size
        // resizes xterm to a tiny column count and tells the PTY it is narrow,
        // corrupting the prompt wrap. The ResizeObserver re-fits once visible.
        const el = containerRef.current;
        if (!el || el.clientWidth === 0 || el.clientHeight === 0) return;
        if (tryFitAndFlush()) {
          if (isPty) {
            logResize(terminal.cols, terminal.rows);
            onResize?.(terminal.cols, terminal.rows);
          }
        } else {
          scheduleFitRetry();
        }
      } catch {
        // Ignore fit errors
      }
    }, 0);

    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;
    setTerminalEpoch((n) => n + 1);

    // Handle user input (only in PTY mode)
    if (isPty && onInput) {
      terminal.onData((data) => {
        if (
          !muteInputRef.current &&
          historyParseMuteRef.current === 0 &&
          !filterActiveRef.current
        ) {
          onInput(data);
        }
      });
    }

    // Selection cleared → button goes; changed or scrolled → re-anchor
    // (no-op while the pointer is down).
    terminal.onSelectionChange(placeXtermSelection);
    terminal.onScroll(placeXtermSelection);

    // Handle resize (only in PTY mode)
    if (isPty && onResize) {
      terminal.onResize(({ cols, rows }) => {
        logResize(cols, rows);
        onResize(cols, rows);
      });
    }

    return () => {
      clearTimeout(initialFitTimer);
      if (fitRetryRafRef.current !== null) {
        cancelAnimationFrame(fitRetryRafRef.current);
        fitRetryRafRef.current = null;
      }
      terminal.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
      lastLogIndexRef.current = 0;
      // Disposing drops queued write callbacks — a stuck counter would mute
      // the next terminal instance forever.
      historyParseMuteRef.current = 0;
      fittedRef.current = false;
      pendingHistRef.current = "";
      pendingLiveRef.current = "";
    };
  }, [isPty, onInput, onResize, tryFitAndFlush, scheduleFitRetry, logResize, placeXtermSelection]);

  // Write new logs to terminal
  useEffect(() => {
    if (!terminalRef.current) return;

    // Logs were cleared (e.g., on WebSocket reconnect) — reset terminal
    if (logs.length < lastLogIndexRef.current) {
      terminalRef.current.reset();
      setTerminalEpoch((n) => n + 1);
      lastLogIndexRef.current = 0;
      pendingHistRef.current = "";
      pendingLiveRef.current = "";
    }

    // Coalesce all new logs into a single write. Writing each entry with its
    // own terminal.write() call floods xterm's internal WriteBuffer — when a
    // large backlog arrives at once (e.g. full-history replay on WS reconnect)
    // the queued-chunk count exceeds xterm's discard limit and it throws
    // "write data discarded, use flow control to avoid losing data", which
    // bubbles out of React's commit phase into the error boundary. One write
    // per effect run keeps the buffer to a single chunk.
    // Historical (replayed) bytes are written separately from live bytes so
    // the history-parse mute counter covers exactly the replay. Within one
    // batch all historical entries precede live ones (history only exists at
    // the start of a connection), so writing hist-then-live preserves order.
    let pendingHistorical = "";
    let pendingLive = "";
    for (let i = lastLogIndexRef.current; i < logs.length; i++) {
      const log = logs[i];
      // PTY/stdout/stderr are all written verbatim (ANSI interpreted by xterm).
      if (log.type === "pty" || log.type === "stdout" || log.type === "stderr") {
        if (log.historical) {
          pendingHistorical += log.data;
        } else {
          pendingLive += log.data;
        }
      }
    }
    lastLogIndexRef.current = logs.length;
    // Before the first fit, PTY bytes are buffered instead of written (see
    // fittedRef above). Non-PTY output is plain-ish stdout/stderr whose soft
    // wraps reflow fine on resize, and can be arbitrarily large — write it
    // straight through. Buffers are capped so a chatty shell (runInTerminal
    // builds) can't grow them without bound while the tab stays closed;
    // trimming keeps the tail, same trade-off as any ring-buffer history.
    if (isPty && !fittedRef.current) {
      const CAP = 1_000_000;
      pendingHistRef.current = (pendingHistRef.current + pendingHistorical).slice(-CAP);
      pendingLiveRef.current = (pendingLiveRef.current + pendingLive).slice(-CAP);
      return;
    }
    if (pendingHistorical || pendingLive) {
      writeToTerminal(pendingHistorical, pendingLive);
    }
  }, [logs, isPty, writeToTerminal]);

  // Apply live terminal settings changes (font, scrollback) without remounting
  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    terminal.options.fontSize = terminalSettings.fontSize;
    terminal.options.fontFamily = terminalSettings.fontFamily;
    terminal.options.scrollback = terminalSettings.scrollback;
    try {
      fitAddonRef.current?.fit();
    } catch {
      // Ignore fit errors
    }
  }, [terminalSettings.fontSize, terminalSettings.fontFamily, terminalSettings.scrollback]);

  // Hand the enlarged terminal keyboard focus so the user can type right away;
  // the fit itself is driven by the ResizeObserver reacting to the new size.
  // Not while filtered: the overlay hides the terminal, so focusing it would
  // invite blind typing (input is also gated off in onData above). Nor while
  // the filter box is open — removing the last chip with Backspace must not
  // yank focus out of the box mid-edit; closeFilterInput hands it over on Esc.
  useEffect(() => {
    if (maximized && isPty && !filterActive && !filterInputOpen) {
      terminalRef.current?.focus();
    }
  }, [maximized, isPty, filterActive, filterInputOpen]);

  // Recompute the filtered view from the rendered buffer. A full re-scan per
  // parsed write is cheap (substring match over ≤100k rows) and avoids any
  // incremental bookkeeping across reset()/reconnect; rAF coalesces bursts.
  useEffect(() => {
    if (!filterActive) {
      setFilterResult(null);
      return;
    }
    const terminal = terminalRef.current;
    if (!terminal) return;
    let raf: number | null = null;
    const recompute = () => {
      raf = null;
      const lines = collectLogicalLines(terminal.buffer.active);
      setFilterResult({ lines: applyFilters(lines, filters), total: lines.length });
    };
    recompute();
    const sub = terminal.onWriteParsed(() => {
      if (raf === null) raf = requestAnimationFrame(recompute);
    });
    return () => {
      sub.dispose();
      if (raf !== null) cancelAnimationFrame(raf);
    };
  }, [filters, filterActive, terminalEpoch]);

  const addFilter = useCallback((filter: Omit<TerminalFilter, "id">) => {
    setFilters((prev) => [...prev, { ...filter, id: `${Date.now()}-${prev.length}` }]);
  }, []);

  const removeFilter = useCallback((id: string) => {
    setFilters((prev) => prev.filter((f) => f.id !== id));
  }, []);

  // Closing the box hands focus back to the shell — but only when no filter
  // is left, since the overlay covers the terminal while one is active.
  const closeFilterInput = useCallback(() => {
    setFilterInputOpen(false);
    if (isPty && filters.length === 0) terminalRef.current?.focus();
  }, [isPty, filters.length]);

  const copyFilteredLines = async () => {
    const text = filterResult?.lines.join("\n") ?? "";
    if (!text) {
      toast.info("No filtered lines to copy");
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`Copied ${filterResult!.lines.length} filtered lines`);
    } catch {
      toast.error("Failed to copy to clipboard");
    }
  };

  // Only PTY windows take focus — read-only output has no stdin to type into.
  // The terminal is created in an effect, so a host calling focus() from its
  // own effect is safe: child effects run first.
  useImperativeHandle(focusHandle, () => ({
    focus: () => {
      if (isPty && !filterActiveRef.current) terminalRef.current?.focus();
    },
  }), [isPty]);

  // Handle container resize
  useEffect(() => {
    if (!containerRef.current || !fitAddonRef.current) return;

    const resizeObserver = new ResizeObserver(() => {
      try {
        // Don't fit against a hidden (0×0) container — that would push a tiny
        // width to the PTY and corrupt the wrap. When the panel becomes visible
        // again the observer fires for the 0→real transition and fit() re-syncs.
        const el = containerRef.current;
        if (!el || el.clientWidth === 0 || el.clientHeight === 0) return;
        if (fittedRef.current) {
          fitAddonRef.current?.fit();
        } else if (!tryFitAndFlush()) {
          scheduleFitRetry();
        }
      } catch {
        // Ignore resize errors
      }
    });

    resizeObserver.observe(containerRef.current);

    return () => {
      resizeObserver.disconnect();
    };
  }, [tryFitAndFlush, scheduleFitRetry]);

  const statusLabel =
    status === "closed" && exitCode !== null
      ? `closed · exit ${exitCode}`
      : status ?? null;

  const infoRows: Array<{ label: string; value: string | null }> = [
    { label: "Process", value: processId ?? null },
    { label: "Executor", value: executorId ?? null },
    { label: "Target", value: target ?? null },
    { label: "Status", value: statusLabel },
  ];

  const copyValue = (label: string, value: string | null) => {
    if (!value) return;
    void navigator.clipboard.writeText(value);
    toast.success(`${label} copied`);
  };

  const toolbarButtonClass = cn(
    "flex h-6 w-6 items-center justify-center rounded",
    "bg-zinc-900/70 backdrop-blur-sm border border-zinc-700/60",
    "text-zinc-400 hover:text-zinc-100 hover:border-zinc-500 transition-colors"
  );

  // Keyboard-focus mark for the terminal itself, separate from the executor
  // row's selection border: while xterm's hidden input holds focus, keys go
  // to the shell rather than the panel, so the user needs to see that. A thin
  // translucent line vanishes against the black terminal, so it is a solid
  // 2px line — border plus a same-colour ring, which adds width without
  // shifting the content. No transition: an eased border next to an instant
  // ring reads as a flicker. bg-clip-padding keeps the dark fill out from
  // under the border.
  const terminalFocusedClass =
    "has-[.xterm-helper-textarea:focus]:border-primary has-[.xterm-helper-textarea:focus]:ring-1 has-[.xterm-helper-textarea:focus]:ring-primary";

  return (
    <div
      className={cn(
        "relative h-[300px] rounded-md border bg-zinc-950 bg-clip-padding overflow-hidden",
        terminalFocusedClass,
        className
      )}
    >
      {/* The inline slot keeps its height while the terminal is lifted out, so
          the list below does not jump; a hint marks where it went. */}
      {maximized && (
        <div className="flex h-full select-none items-center justify-center text-xs text-zinc-500">
          Terminal is maximized
        </div>
      )}
      <div
        data-testid="executor-output-layer"
        data-maximized={maximized || undefined}
        // role="dialog" is what the panel-level keyboard handlers key off
        // (isInOverlay): with focus resting on the toggle button, ←/→ would
        // otherwise bubble to ExecutorPanel and switch the executor target,
        // unmounting this very output. A focused xterm never lets keys reach
        // window, so PTY input is unaffected either way.
        role={maximized ? "dialog" : undefined}
        aria-modal={maximized || undefined}
        aria-label={maximized ? "Maximized terminal" : undefined}
        // Centered, capped window rather than edge-to-edge: wide enough for a
        // full QR code / wide table at 13px, without turning into a wall.
        className={
          maximized
            ? "fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 sm:p-10 lg:p-16"
            : "absolute inset-0"
        }
        // Clicking the dimmed margin (not the terminal itself) restores.
        onMouseDown={
          maximized
            ? (e) => {
                if (e.target === e.currentTarget) setMaximized(false);
              }
            : undefined
        }
      >
        <div
          ref={layerRef}
          className={cn(
            "relative h-full w-full",
            maximized &&
              cn(
                "max-h-[85vh] max-w-6xl overflow-hidden rounded-md border border-zinc-700 bg-zinc-950 shadow-2xl",
                terminalFocusedClass
              )
          )}
        >
          {/* opacity (not visibility/display) keeps the container measurable for
              fit() and xterm's renderer active while concealed pre-reveal. */}
          <div
            ref={containerRef}
            onPointerDown={handleXtermPointerDown}
            className={cn("h-full w-full", !revealed && "opacity-0")}
          />
          {xtermSelection && !filterResult && (
            <SelectionCopyButton anchor={xtermSelection} onCopy={copyXtermSelection} />
          )}
          {filterResult && (
            <TerminalFilterView
              lines={filterResult.lines}
              fontSize={terminalSettings.fontSize}
              fontFamily={terminalSettings.fontFamily}
              isPty={isPty}
            />
          )}
          {/* Chips wrap leftwards under the buttons rather than pushing them
              off-screen; the filtered view pads its top to stay clear. */}
          <div className="absolute top-2 right-3 z-10 flex max-w-[calc(100%-1.5rem)] flex-wrap items-center justify-end gap-1.5">
            <TerminalFilterBar
              filters={filters}
              inputOpen={filterInputOpen}
              onAdd={addFilter}
              onRemove={removeFilter}
              onCloseInput={closeFilterInput}
              counts={
                filterResult
                  ? { matched: filterResult.lines.length, total: filterResult.total }
                  : null
              }
            />
            {filterResult && (
              <button
                type="button"
                onClick={copyFilteredLines}
                title="Copy filtered lines"
                aria-label="Copy filtered lines"
                className={toolbarButtonClass}
              >
                <Copy className="h-3 w-3" />
              </button>
            )}
            <button
              type="button"
              onClick={() => (filterInputOpen ? closeFilterInput() : setFilterInputOpen(true))}
              title={filterInputOpen ? "Close filter input" : "Filter output lines"}
              aria-label={filterInputOpen ? "Close filter input" : "Filter output lines"}
              aria-pressed={filterActive}
              className={cn(
                toolbarButtonClass,
                filterActive && "text-sky-300 border-sky-500/70 hover:text-sky-200"
              )}
            >
              <ListFilter className="h-3 w-3" />
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  title="Process info"
                  aria-label="Show process info"
                  className={toolbarButtonClass}
                >
                  <Info className="h-3 w-3" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-72">
                <DropdownMenuLabel className="text-xs text-muted-foreground">
                  Process info
                </DropdownMenuLabel>
                {infoRows.map((row) => (
                  <DropdownMenuItem
                    key={row.label}
                    disabled={!row.value}
                    // Keep the menu open after copying so several values can be
                    // grabbed in one pass.
                    onSelect={(e) => {
                      e.preventDefault();
                      copyValue(row.label, row.value);
                    }}
                    className="flex items-center justify-between gap-3 font-mono text-xs"
                  >
                    <span className="shrink-0 text-muted-foreground">{row.label}</span>
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate">{row.value ?? "—"}</span>
                      {row.value && <Copy className="h-3 w-3 shrink-0 opacity-60" />}
                    </span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <button
              type="button"
              onClick={handleCaptureToggle}
              title={
                isCapturing
                  ? filterActive
                    ? "Stop capture & copy filtered output"
                    : "Stop capture & copy to clipboard"
                  : "Start capturing output"
              }
              aria-label={isCapturing ? "Stop capture and copy" : "Start capturing output"}
              className={cn(
                toolbarButtonClass,
                isCapturing && "text-red-400 border-red-500/70 hover:text-red-300"
              )}
            >
              {isCapturing ? (
                <Square className="h-3 w-3 fill-current" />
              ) : (
                <Circle className="h-3 w-3" />
              )}
            </button>
            <button
              type="button"
              onClick={() => setMaximized((v) => !v)}
              title={maximized ? "Restore size" : "Maximize terminal"}
              aria-label={maximized ? "Restore terminal size" : "Maximize terminal"}
              aria-pressed={maximized}
              className={toolbarButtonClass}
            >
              {maximized ? <Minimize2 className="h-3 w-3" /> : <Maximize2 className="h-3 w-3" />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
