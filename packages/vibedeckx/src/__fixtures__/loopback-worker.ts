/**
 * Test fixture: a "worker" Fastify app the hub reaches through a mocked
 * `proxyToRemoteAuto`, so a route test can drive a hub project end to end
 * against real Git on the same machine — the shape every project has now that
 * the hub never executes projects itself (the built-in worker is just a remote).
 *
 * Usage, in a test file that already `vi.mock`s `../utils/remote-proxy.js`
 * with a hoisted `proxyToRemoteAuto` mock:
 *
 *   proxyToRemoteAuto.mockImplementation(loopbackProxy({ [machineId]: worker }, otherRemote));
 *
 * Calls for a server id with no worker go to `fallback` (another mock), or
 * answer like an offline tunnel.
 */
import type { FastifyInstance } from "fastify";

export interface LoopbackProxyResult {
  ok: boolean;
  status: number;
  data: unknown;
  errorCode?: "network_error";
}

type ProxyFn = (
  serverId: string,
  method: string,
  apiPath: string,
  body?: unknown,
  options?: unknown,
) => Promise<unknown>;

const OFFLINE: LoopbackProxyResult = {
  ok: false,
  status: 0,
  data: { error: "Remote server is not connected" },
  errorCode: "network_error",
};

export function loopbackProxy(
  workers: Record<string, FastifyInstance>,
  fallback?: ProxyFn,
): ProxyFn {
  return async (serverId, method, apiPath, body, options) => {
    const worker = workers[serverId];
    if (!worker) return fallback ? fallback(serverId, method, apiPath, body, options) : OFFLINE;
    const response = await worker.inject({
      method: method as "GET",
      url: apiPath,
      ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
    });
    let data: unknown = response.body;
    try {
      data = response.json();
    } catch {
      // Non-JSON body: hand it back as text, like the tunnel would.
    }
    return {
      ok: response.statusCode >= 200 && response.statusCode < 300,
      status: response.statusCode,
      data,
    } satisfies LoopbackProxyResult;
  };
}
