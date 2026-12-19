import type { ReverseConnectManager } from "../reverse-connect-manager.js";
import { outboundTraceparent } from "../trace-context.js";

export interface ProxyResult {
  ok: boolean;
  status: number;
  data: unknown;
  errorCode?: "timeout" | "network_error" | "auth_error" | "server_error" | "non_json_response";
  requestId?: string;
  durationMs?: number;
  /** Total number of attempts made (1 = no retries) */
  attempts?: number;
  /** Total wall-clock time including all retries */
  totalDurationMs?: number;
  /**
   * The request never left the hub (no open tunnel), so it cannot have reached
   * the worker. Absent on every failure where it may have.
   */
  notSent?: true;
}

/**
 * Resolves the HTTP status to forward from a proxy result.
 * status === 0 means the request never reached the remote (network error,
 * timeout, abort) — coerce to `fallback` (default 502) so callers can't
 * accidentally mask a connection failure as success via `status || 200`.
 *
 * A request that was never sent (no open tunnel: the worker is offline) is a
 * 503 instead. Besides being the accurate status, it keeps our JSON body: an
 * edge proxy such as Cloudflare replaces 502/504 bodies with its own HTML
 * error page, which the UI can neither parse nor recognise as "offline".
 */
export function proxyStatus(result: { status: number; notSent?: true }, fallback: number = 502): number {
  if (result.status > 0) return result.status;
  return result.notSent ? 503 : fallback;
}

export interface ProxyOptions {
  requestId?: string;
  timeoutMs?: number;
  /** Extra tunnel headers. Merged over the automatic trace header. */
  headers?: Record<string, string>;
}

/**
 * Proxy a request to a remote server over its reverse-connect tunnel.
 * Remotes are only reachable while their worker holds an open reverse
 * connection; when it doesn't, this resolves to a network_error ProxyResult
 * (it never throws for transport failures).
 */
export async function proxyToRemoteAuto(
  remoteServerId: string,
  method: string,
  apiPath: string,
  body?: unknown,
  options?: ProxyOptions & { reverseConnectManager?: ReverseConnectManager }
): Promise<ProxyResult> {
  const rcm = options?.reverseConnectManager;
  if (rcm && rcm.isConnected(remoteServerId)) {
    // Pulled from the ambient request context rather than threaded through the
    // dozens of proxy call sites: the trace header rides along automatically,
    // and a worker running old code simply ignores an unknown header.
    const traceparent = outboundTraceparent();
    const headers = {
      ...(traceparent ? { traceparent } : {}),
      ...options?.headers,
    };
    return rcm.sendHttpRequest(remoteServerId, method, apiPath, body, options?.timeoutMs, headers);
  }
  return {
    ok: false,
    status: 0,
    // `worker_offline` + the machine id let the UI say "offline" and retry
    // once that machine reconnects, instead of showing a generic failure.
    data: { error: "Remote server is not connected", errorCode: "worker_offline", remoteServerId },
    errorCode: "network_error",
    notSent: true,
    requestId: options?.requestId,
  };
}
