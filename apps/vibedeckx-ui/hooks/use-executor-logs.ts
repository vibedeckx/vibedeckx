"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { getWebSocketUrl, getFreshToken, hasUsableStreamToken, type LogMessage, type InputMessage, type PtySize } from "@/lib/api";

export type ConnectionStatus = "connecting" | "connected" | "closed" | "error";

const RECONNECT_MAX_ATTEMPTS = 8;
const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 15000;

export interface UseExecutorLogsResult {
  logs: LogMessage[];
  status: ConnectionStatus;
  exitCode: number | null;
  isPty: boolean;
  replayingHistory: boolean;
  clearLogs: () => void;
  sendInput: (data: string) => void;
  sendResize: (cols: number, rows: number, claim: boolean) => void;
  /**
   * Shared PTY size from the hub. undefined until the hub has answered on the
   * current connection; null = answered, nobody has sized the terminal.
   */
  ptySize: PtySize | null | undefined;
}

export function useExecutorLogs(processId: string | null, resetKey?: string): UseExecutorLogsResult {
  const [logs, setLogs] = useState<LogMessage[]>([]);
  const [status, setStatus] = useState<ConnectionStatus>("closed");
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [isPty, setIsPty] = useState<boolean>(false);
  const [replayingHistory, setReplayingHistory] = useState<boolean>(true);
  const [ptySize, setPtySize] = useState<PtySize | null | undefined>(undefined);
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const finishedRef = useRef(false);

  const clearLogs = useCallback(() => {
    setLogs([]);
    setExitCode(null);
    setIsPty(false);
  }, []);

  const sendInput = useCallback((data: string) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      const message: InputMessage = { type: "input", data };
      wsRef.current.send(JSON.stringify(message));
    }
  }, []);

  // Not queued while disconnected: a size measured before the hub has said
  // who drives could take the terminal from the page that does. The
  // terminal re-syncs (and resends if it drives) once `ptySize` is known.
  const sendResize = useCallback((cols: number, rows: number, claim: boolean) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      const message: InputMessage = { type: "resize", cols, rows, claim };
      wsRef.current.send(JSON.stringify(message));
    }
  }, []);

  useEffect(() => {
    if (!processId) {
      // Don't clear logs — keep previous output visible until next run
      return;
    }

    // Reset state for new process
    setLogs([]);
    setExitCode(null);
    setIsPty(false);
    setPtySize(undefined);
    finishedRef.current = false;
    reconnectAttemptRef.current = 0;

    // Per-effect cancellation flag — avoids stale reconnections when processId changes
    let cancelled = false;
    let tokenRetryAttempt = 0;

    // Token-refreshing entry point: every (re)connect first fetches a
    // guaranteed-valid token (cache-hit = no network) so the WS upgrade never
    // carries an expired JWT in its query string. If the mint failed and only a
    // dead token is left (network blip), wait and mint again — without spending
    // the reconnect budget on a socket the server could only reject.
    function connect() {
      if (cancelled || finishedRef.current) return;
      void getFreshToken().then(() => {
        if (cancelled || finishedRef.current) return;
        if (!hasUsableStreamToken()) {
          setStatus("connecting");
          const delay = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * 2 ** Math.min(tokenRetryAttempt, 4));
          tokenRetryAttempt += 1;
          reconnectTimerRef.current = setTimeout(() => {
            reconnectTimerRef.current = null;
            connect();
          }, delay);
          return;
        }
        tokenRetryAttempt = 0;
        openSocket();
      });
    }

    function openSocket() {
      if (cancelled || finishedRef.current) return;

      setStatus("connecting");

      // Log the path, not the URL: getWebSocketUrl appends the auth token.
      const wsPath = `/api/executor-processes/${processId}/logs`;
      console.log(`[useExecutorLogs] Connecting to WebSocket: ${wsPath}`);
      const ws = new WebSocket(getWebSocketUrl(wsPath));
      wsRef.current = ws;

      // Per-connection liveness tracking. We only reset the reconnect attempt
      // counter once the server proves it has a live stream by sending data
      // beyond history replay. Resetting on `open` alone caused infinite
      // reconnects when the server kept closing immediately after history_end.
      let receivedLiveData = false;
      let historyEnded = false;

      ws.onopen = () => {
        if (cancelled) return;
        console.log(`[useExecutorLogs] WebSocket connected`);
        setStatus("connected");

        // Clear stale logs before historical replay to prevent duplicates
        setLogs([]);
        // Who drives is unknown again until this connection's frames arrive.
        setPtySize(undefined);
      };

      ws.onmessage = (event) => {
        if (cancelled) return;
        try {
          const msg: LogMessage = JSON.parse(event.data);

          if (msg.type === "pty_size") {
            setPtySize({ cols: msg.cols, rows: msg.rows, owner: msg.owner, answers: msg.answers });
          } else if (msg.type === "init") {
            // The hub sends a known size before init, so none by now means
            // nobody has sized this terminal.
            setPtySize((prev) => (prev === undefined ? null : prev));
            setIsPty(msg.isPty);
            setReplayingHistory(true);
            console.log(`[useExecutorLogs] init received, setReplayingHistory(true)`);
          } else if (msg.type === "history_end") {
            historyEnded = true;
            setReplayingHistory(false);
            console.log(`[useExecutorLogs] history_end received, setReplayingHistory(false)`);
          } else if (msg.type === "finished") {
            finishedRef.current = true;
            setExitCode(msg.exitCode);
            setStatus("closed");
          } else if (msg.type === "error") {
            // Treat error as terminal — the server is telling us there's nothing
            // to stream (e.g. remote process purged). Without this, onclose
            // would trigger an endless reconnect loop.
            finishedRef.current = true;
            setStatus("error");
          } else {
            // Real log content — proves the server has a live stream worth
            // reconnecting to. Safe to reset the reconnect counter now.
            if (historyEnded) {
              receivedLiveData = true;
              reconnectAttemptRef.current = 0;
            }
            // Tag replayed entries at receipt time (historyEnded is a
            // synchronous closure variable, immune to React state batching) so
            // the renderer can mute xterm's query responses for exactly the
            // replayed bytes — see ExecutorOutput.
            const tagged: LogMessage =
              msg.type === "stdout" || msg.type === "stderr" || msg.type === "pty"
                ? { ...msg, historical: !historyEnded }
                : msg;
            setLogs((prev) => [...prev, tagged]);
          }
        } catch (error) {
          console.error("Failed to parse WebSocket message:", error);
        }
      };

      ws.onerror = (error) => {
        if (cancelled) return;
        console.error(`[useExecutorLogs] WebSocket error:`, error);
      };

      ws.onclose = (event) => {
        console.log(`[useExecutorLogs] WebSocket closed:`, event.code, event.reason);
        wsRef.current = null;

        // Don't reconnect if the process finished normally or the component
        // unmounted. Local terminals reconnect too: an idle socket dropped while
        // the tab was hidden must be re-established or input is silently lost.
        // The guards below (history-with-no-live-data, max attempts) stop a
        // genuinely-gone process from looping.
        if (finishedRef.current || cancelled) {
          setStatus("closed");
          return;
        }

        // Server replayed history then closed without ever streaming live data.
        // It has nothing more to give us — treat as terminal instead of looping.
        if (historyEnded && !receivedLiveData) {
          console.log(`[useExecutorLogs] Server closed after history with no live data — treating as terminal`);
          finishedRef.current = true;
          setStatus("closed");
          return;
        }

        // Attempt reconnection (local or remote) with exponential backoff
        if (reconnectAttemptRef.current < RECONNECT_MAX_ATTEMPTS) {
          const attempt = reconnectAttemptRef.current;
          const delay = Math.min(
            RECONNECT_MAX_DELAY_MS,
            RECONNECT_BASE_DELAY_MS * Math.pow(2, attempt)
          );
          const jitter = delay * Math.random() * 0.25;
          const totalDelay = delay + jitter;

          console.log(
            `[useExecutorLogs] Scheduling reconnect in ${Math.round(totalDelay)}ms (attempt ${attempt + 1}/${RECONNECT_MAX_ATTEMPTS})`
          );
          setStatus("connecting");
          reconnectAttemptRef.current = attempt + 1;

          reconnectTimerRef.current = setTimeout(() => {
            reconnectTimerRef.current = null;
            if (!cancelled) connect();
          }, totalDelay);
        } else {
          console.log(`[useExecutorLogs] Max reconnect attempts reached`);
          setStatus("error");
        }
      };
    }

    connect();

    return () => {
      cancelled = true;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [processId, resetKey]);

  return { logs, status, exitCode, isPty, replayingHistory, clearLogs, sendInput, sendResize, ptySize };
}
