"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import { getWebSocketUrl, getFreshToken, hasUsableStreamToken, type LogMessage, type MuxClientMessage, type MuxServerMessage, type PtySize } from "@/lib/api";
import type { ConnectionStatus } from "./use-executor-logs";
import type { UseExecutorLogsResult } from "./use-executor-logs";

const RECONNECT_MAX_ATTEMPTS = 8;
const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 15000;

// Re-subscription after a `retryable` error (the server could not reach the
// worker). Separate from the socket-level backoff above: the mux WS is fine
// here, it is the tunnel behind it that is down, so nothing else will ever
// prompt a retry — without this the process stays in `error` until the item
// remounts or the socket happens to drop.
// The budget has to outlast the worst-case tunnel recovery, or the retries run
// out just before the worker comes back and we are stuck again. That worst case
// is ~90s: the worker waits out its 60s no-ping timeout before noticing the hub
// went away, then re-dials on a backoff capped at 30s. 12 attempts of
// 1/2/4/8/15/15... cover ~135s (~170s with jitter).
const RESUBSCRIBE_MAX_ATTEMPTS = 12;
const RESUBSCRIBE_BASE_DELAY_MS = 1000;
const RESUBSCRIBE_MAX_DELAY_MS = 15000;

export interface ProcessLogState {
  logs: LogMessage[];
  status: ConnectionStatus;
  exitCode: number | null;
  isPty: boolean;
  replayingHistory: boolean;
  /**
   * Shared PTY size from the hub. undefined until the hub has answered on the
   * current subscription; null = answered, nobody has sized the terminal.
   */
  ptySize: PtySize | null | undefined;
}

// 模块级常量：未订阅进程的稳定快照（useSyncExternalStore 要求引用稳定）
const EMPTY_STATE: ProcessLogState = {
  logs: [],
  status: "connecting",
  exitCode: null,
  isPty: false,
  replayingHistory: true,
  ptySize: undefined,
};

export interface ExecutorLogsStore {
  subscribeProcess: (processId: string) => void;
  unsubscribeProcess: (processId: string) => void;
  sendInput: (processId: string, data: string) => void;
  sendResize: (processId: string, cols: number, rows: number, claim: boolean) => void;
  /** useSyncExternalStore：订阅某进程状态变化，返回注销函数 */
  onProcessChange: (processId: string, cb: () => void) => () => void;
  /** useSyncExternalStore：读取某进程当前状态（引用稳定，仅在变更时换新对象） */
  getProcessState: (processId: string) => ProcessLogState;
}

const ExecutorLogsContext = createContext<ExecutorLogsStore | null>(null);

export function useExecutorLogsStore(): ExecutorLogsStore {
  const ctx = useContext(ExecutorLogsContext);
  if (!ctx) throw new Error("useExecutorLogsStore must be used within ExecutorLogsProvider");
  return ctx;
}

export function ExecutorLogsProvider({
  projectId,
  children,
}: {
  projectId: string | null;
  children: ReactNode;
}) {
  const statesRef = useRef(new Map<string, ProcessLogState>());
  const listenersRef = useRef(new Map<string, Set<() => void>>());
  // 当前期望订阅的进程集合（重连后据此重新 subscribe）
  const desiredRef = useRef(new Set<string>());
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const notify = useCallback((processId: string) => {
    listenersRef.current.get(processId)?.forEach((cb) => cb());
  }, []);

  // 不可变更新：换新对象，保证 useSyncExternalStore 引用稳定
  const update = useCallback((processId: string, patch: Partial<ProcessLogState>) => {
    const prev = statesRef.current.get(processId) ?? EMPTY_STATE;
    statesRef.current.set(processId, { ...prev, ...patch });
    notify(processId);
  }, [notify]);

  // Pending per-process re-subscriptions after a retryable error.
  const resubscribeTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const resubscribeAttemptsRef = useRef(new Map<string, number>());

  const sendRaw = useCallback((msg: MuxClientMessage) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(msg));
    }
  }, []);

  const cancelResubscribe = useCallback((processId: string) => {
    const timer = resubscribeTimersRef.current.get(processId);
    if (timer) clearTimeout(timer);
    resubscribeTimersRef.current.delete(processId);
    resubscribeAttemptsRef.current.delete(processId);
  }, []);

  /**
   * Re-send `subscribe` on a backoff. Safe to repeat: the server only records
   * a subscription once the stream is actually attached, so a subscribe that
   * ended in a retryable error left no state behind to collide with.
   */
  const scheduleResubscribe = useCallback((processId: string) => {
    const existing = resubscribeTimersRef.current.get(processId);
    if (existing) clearTimeout(existing);

    const attempt = resubscribeAttemptsRef.current.get(processId) ?? 0;
    if (attempt >= RESUBSCRIBE_MAX_ATTEMPTS) {
      resubscribeTimersRef.current.delete(processId);
      update(processId, { status: "error" });
      return;
    }
    resubscribeAttemptsRef.current.set(processId, attempt + 1);

    const delay = Math.min(RESUBSCRIBE_MAX_DELAY_MS, RESUBSCRIBE_BASE_DELAY_MS * 2 ** attempt);
    const totalDelay = delay + delay * Math.random() * 0.25;
    // Not an error while a retry is pending — the worker is expected back.
    update(processId, { status: "connecting" });

    const timer = setTimeout(() => {
      resubscribeTimersRef.current.delete(processId);
      if (!desiredRef.current.has(processId)) return; // unsubscribed meanwhile
      update(processId, { ptySize: undefined }); // a fresh attachment on the hub
      sendRaw({ type: "subscribe", processId });
    }, totalDelay);
    resubscribeTimersRef.current.set(processId, timer);
  }, [sendRaw, update]);

  const applyServerMessage = useCallback((m: MuxServerMessage) => {
    const { processId } = m;
    // Frames for a process we already unsubscribed from are stale by
    // construction — the hub tears the upstream down asynchronously, and for a
    // remote process that teardown fabricates a `finished`. Applying it would
    // park `status:"closed", exitCode:0` in the retained state, and the next
    // mount of ExecutorItem would read that and drop a still-running executor
    // out of `runningProcesses` (black Start button under live output). The hub
    // now detaches the subscription before tearing down; this covers frames
    // already in flight, and older hubs.
    if (!desiredRef.current.has(processId)) return;
    if (m.type === "pty_size") {
      update(processId, { ptySize: { cols: m.cols, rows: m.rows, owner: m.owner, answers: m.answers } });
    } else if (m.type === "init") {
      // The stream attached — any retry cycle for this process is over.
      cancelResubscribe(processId);
      // The hub sends a known size before init, so none by now means nobody
      // has sized this terminal.
      const prevSize = (statesRef.current.get(processId) ?? EMPTY_STATE).ptySize;
      update(processId, {
        isPty: m.isPty,
        replayingHistory: true,
        logs: [],
        status: "connected",
        ptySize: prevSize === undefined ? null : prevSize,
      });
    } else if (m.type === "history_end") {
      update(processId, { replayingHistory: false });
    } else if (m.type === "finished") {
      update(processId, { exitCode: m.exitCode, status: "closed" });
    } else if (m.type === "error") {
      if (m.retryable) {
        scheduleResubscribe(processId);
      } else {
        cancelResubscribe(processId);
        update(processId, { status: "error" });
      }
    } else {
      const prev = statesRef.current.get(processId) ?? EMPTY_STATE;
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { processId: _omit, ...logMsg } = m;
      // Tag replayed entries at receipt time (statesRef updates synchronously)
      // so the renderer can mute xterm's query responses for exactly the
      // replayed bytes — see ExecutorOutput.
      update(processId, {
        logs: [...prev.logs, { ...logMsg, historical: prev.replayingHistory } as LogMessage],
      });
    }
  }, [update, cancelResubscribe, scheduleResubscribe]);

  // 连接：projectId 变化时重建（整段连接 + 重连逻辑都在 effect 内）
  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    reconnectAttemptRef.current = 0;

    const openSocket = () => {
      if (cancelled) return;
      const wsUrl = getWebSocketUrl(`/api/executor-logs/stream?projectId=${encodeURIComponent(projectId)}`);
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        if (cancelled) return;
        reconnectAttemptRef.current = 0;
        // 重连后重新订阅所有期望进程。这一轮 subscribe 覆盖了所有 pending 的
        // 重试，把退避计数清零 —— 否则一次 WS 重连会白白吃掉几次重试额度。
        for (const pid of desiredRef.current) {
          cancelResubscribe(pid);
          // A new connection is a new attachment: who drives is unknown again.
          update(pid, { ptySize: undefined });
          ws.send(JSON.stringify({ type: "subscribe", processId: pid } satisfies MuxClientMessage));
        }
      };

      ws.onmessage = (event) => {
        if (cancelled) return;
        try {
          applyServerMessage(JSON.parse(event.data) as MuxServerMessage);
        } catch (error) {
          console.error("[ExecutorLogs] parse error:", error);
        }
      };

      ws.onclose = () => {
        wsRef.current = null;
        if (cancelled) return;
        // 已终止的进程（closed/error）不因连接断开而被改写状态
        const isTerminal = (pid: string) => {
          const s = statesRef.current.get(pid);
          return s?.status === "closed" || s?.status === "error";
        };
        if (reconnectAttemptRef.current < RECONNECT_MAX_ATTEMPTS) {
          const attempt = reconnectAttemptRef.current++;
          const delay = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * 2 ** attempt);
          const totalDelay = delay + delay * Math.random() * 0.25;
          for (const pid of desiredRef.current) {
            if (!isTerminal(pid)) update(pid, { status: "connecting" });
          }
          reconnectTimerRef.current = setTimeout(() => {
            reconnectTimerRef.current = null;
            if (!cancelled) connect();
          }, totalDelay);
        } else {
          for (const pid of desiredRef.current) {
            if (!isTerminal(pid)) update(pid, { status: "error" });
          }
        }
      };
    };

    // Token-refreshing entry point: every (re)connect first fetches a
    // guaranteed-valid token (cache-hit = no network) so the WS upgrade never
    // carries an expired JWT in its query string. If the mint failed and only a
    // dead token is left (network blip), wait and mint again — without spending
    // the reconnect budget on a socket the server could only reject.
    let tokenRetryAttempt = 0;
    const connect = () => {
      if (cancelled) return;
      void getFreshToken().then(() => {
        if (cancelled) return;
        if (!hasUsableStreamToken()) {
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
    };

    connect();

    const pendingResubscribes = resubscribeTimersRef.current;
    const resubscribeAttempts = resubscribeAttemptsRef.current;
    return () => {
      cancelled = true;
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
      for (const timer of pendingResubscribes.values()) clearTimeout(timer);
      pendingResubscribes.clear();
      resubscribeAttempts.clear();
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [projectId, applyServerMessage, update, cancelResubscribe]);

  // 稳定的 store（依赖均引用稳定 → store 身份稳定，避免消费者重订阅抖动）
  const store = useMemo<ExecutorLogsStore>(() => ({
    subscribeProcess: (processId) => {
      if (desiredRef.current.has(processId)) return; // 幂等
      desiredRef.current.add(processId);
      // 新订阅前重置该进程状态
      statesRef.current.set(processId, { ...EMPTY_STATE });
      notify(processId);
      sendRaw({ type: "subscribe", processId });
    },
    unsubscribeProcess: (processId) => {
      if (!desiredRef.current.has(processId)) return;
      desiredRef.current.delete(processId);
      cancelResubscribe(processId);
      sendRaw({ type: "unsubscribe", processId });
      // 保留 state（收起/展开不丢历史），只停止接收
    },
    sendInput: (processId, data) => sendRaw({ type: "input", processId, data }),
    sendResize: (processId, cols, rows, claim) => sendRaw({ type: "resize", processId, cols, rows, claim }),
    onProcessChange: (processId, cb) => {
      let set = listenersRef.current.get(processId);
      if (!set) { set = new Set(); listenersRef.current.set(processId, set); }
      set.add(cb);
      return () => { set?.delete(cb); };
    },
    getProcessState: (processId) => statesRef.current.get(processId) ?? EMPTY_STATE,
  }), [notify, sendRaw, cancelResubscribe]);

  return <ExecutorLogsContext.Provider value={store}>{children}</ExecutorLogsContext.Provider>;
}

/**
 * Selector hook: reads a single process's log state from the multiplexed store.
 * Signature/return value matches the old useExecutorLogs, for drop-in use in ExecutorItem.
 * Must be used inside <ExecutorLogsProvider>.
 */
export function useExecutorProcessLogs(
  processId: string | null,
  resetKey?: string,
): UseExecutorLogsResult {
  const store = useExecutorLogsStore();

  const subscribe = useCallback(
    (cb: () => void) => {
      if (!processId) return () => {};
      store.subscribeProcess(processId);
      const off = store.onProcessChange(processId, cb);
      return () => {
        off();
        store.unsubscribeProcess(processId);
      };
    },
    // resetKey (executorMode) change triggers re-subscription
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [processId, resetKey, store],
  );

  const getSnapshot = useCallback(
    () => (processId ? store.getProcessState(processId) : null),
    [processId, store],
  );

  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const clearLogs = useCallback(() => {}, []); // store resets logs on re-subscription

  const sendInput = useCallback(
    (data: string) => { if (processId) store.sendInput(processId, data); },
    [processId, store],
  );
  const sendResize = useCallback(
    (cols: number, rows: number, claim: boolean) => { if (processId) store.sendResize(processId, cols, rows, claim); },
    [processId, store],
  );

  return {
    logs: state?.logs ?? [],
    status: state?.status ?? "closed",
    exitCode: state?.exitCode ?? null,
    isPty: state?.isPty ?? false,
    replayingHistory: state?.replayingHistory ?? true,
    ptySize: state?.ptySize,
    clearLogs,
    sendInput,
    sendResize,
  };
}
