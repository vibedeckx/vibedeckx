"use client";

import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";

export interface LoginTerminalFeed {
  /** Everything printed so far (replayed on mount). */
  snapshot(): string;
  /** Live output; returns an unsubscribe. */
  subscribe(listener: (data: string) => void): () => void;
}

interface Props {
  feed: LoginTerminalFeed;
  onInput: (data: string) => void;
  onResize: (cols: number, rows: number) => void;
  /** Stop accepting keystrokes (flow finished). */
  readOnly: boolean;
}

/**
 * The PTY of a sign-in flow. Loaded lazily (xterm needs a browser). Links in
 * the output are clickable — that is how the user opens the device/OAuth page.
 */
export default function AgentLoginTerminal({ feed, onInput, onResize, readOnly }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef(onInput);
  const resizeRef = useRef(onResize);
  const readOnlyRef = useRef(readOnly);
  useEffect(() => {
    inputRef.current = onInput;
    resizeRef.current = onResize;
    readOnlyRef.current = readOnly;
  }, [onInput, onResize, readOnly]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: 'Menlo, Monaco, "Courier New", monospace',
      theme: { background: "#09090b", foreground: "#fafafa", cursor: "#fafafa", selectionBackground: "#3f3f46" },
      scrollback: 2000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon((_event, uri) => window.open(uri, "_blank", "noopener,noreferrer")));
    term.open(el);
    try { fit.fit(); } catch { /* not laid out yet */ }
    term.write(feed.snapshot());
    const unsubscribe = feed.subscribe((data) => term.write(data));
    const onData = term.onData((data) => { if (!readOnlyRef.current) inputRef.current(data); });
    const onResizeSub = term.onResize(({ cols, rows }) => resizeRef.current(cols, rows));
    resizeRef.current(term.cols, term.rows);
    term.focus();
    const observer = new ResizeObserver(() => { try { fit.fit(); } catch { /* disposed */ } });
    observer.observe(el);
    return () => {
      observer.disconnect();
      unsubscribe();
      onData.dispose();
      onResizeSub.dispose();
      term.dispose();
    };
  }, [feed]);

  return <div ref={containerRef} className="h-[280px] w-full overflow-hidden rounded-md border bg-zinc-950 p-1" />;
}
