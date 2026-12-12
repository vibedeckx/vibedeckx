/**
 * Hub-side pieces shared by the agent sign-in and install routes: who started
 * which flow on which machine, and the browser ⇄ worker pass-through of a
 * flow's channel.
 *
 * Ownership is re-read from `remote_servers` on every operation — the table
 * only remembers who started (or re-attached to) a flow, never vouches for it.
 * Channel frames are passed through unread except a `done` frame's `result`,
 * which the audit records; output frames are never parsed or logged.
 */
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import WebSocket from "ws";
import type { AgentType } from "../agent-types.js";
import { attachWsHeartbeat } from "../utils/ws-heartbeat.js";
import { VirtualWsAdapter } from "../virtual-ws-adapter.js";

export interface HubFlow {
  serverId: string;
  userId: string;
  agentType: AgentType;
  methodId: string;
  expiresAt: number;
}

export interface HubFlowTable {
  remember(flowId: string, flow: Omit<HubFlow, "expiresAt">): void;
  /** The flow, if this user started or re-attached to it AND still owns its machine right now. */
  owned(flowId: string, userId: string): Promise<HubFlow | null>;
}

export function createHubFlowTable(fastify: FastifyInstance, ttlMs: number): HubFlowTable {
  const flows = new Map<string, HubFlow>();
  const sweep = () => {
    const now = Date.now();
    for (const [id, flow] of flows) if (flow.expiresAt < now) flows.delete(id);
  };
  return {
    remember(flowId, flow) {
      sweep();
      flows.set(flowId, { ...flow, expiresAt: Date.now() + ttlMs });
    },
    async owned(flowId, userId) {
      sweep();
      const flow = flows.get(flowId);
      if (!flow || flow.userId !== userId) return null;
      if (!(await fastify.storage.remoteServers.getById(flow.serverId, userId))) {
        flows.delete(flowId);
        return null;
      }
      return flow;
    },
  };
}

/** Browser → worker frames on a flow channel (terminal keystrokes and size). */
export type FlowClientMessage =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number };

export function parseFlowClientMessage(raw: string): FlowClientMessage | null {
  try {
    const msg = JSON.parse(raw) as Partial<FlowClientMessage>;
    if (msg.type === "input" && typeof msg.data === "string" && msg.data.length <= 64 * 1024) return msg as FlowClientMessage;
    if (msg.type === "resize" && typeof msg.cols === "number" && typeof msg.rows === "number") return msg as FlowClientMessage;
  } catch { /* not JSON */ }
  return null;
}

/**
 * Connect a browser socket to a flow's channel on its machine.
 * `openChannel(channelId)` opens the worker's channel — kept at the caller,
 * with its literal path, for the tunnel-contract registry. `onResult` gets
 * the `done` frame's result once.
 */
export function pipeFlowStream(
  fastify: FastifyInstance,
  socket: WebSocket,
  opts: { flow: HubFlow; flowId: string; openChannel(channelId: string): void; label: string; onResult(result: string): void },
): void {
  const { flow, flowId } = opts;
  const rcm = fastify.reverseConnectManager;
  const stopHeartbeat = attachWsHeartbeat(socket, { label: `${opts.label} flow=${flowId}` });
  const channelId = randomUUID();
  const adapter = new VirtualWsAdapter(
    (data) => rcm.sendChannelData(flow.serverId, channelId, data),
    () => rcm.closeChannel(flow.serverId, channelId),
  );
  rcm.setChannelAdapter(flow.serverId, channelId, adapter);
  opts.openChannel(channelId);
  setTimeout(() => adapter.emit("open"), 0);
  const ping = setInterval(() => { if (adapter.readyState === WebSocket.OPEN) adapter.ping(); }, 30_000);

  let resultLogged = false;
  adapter.on("message", (data: Buffer | string) => {
    const raw = data.toString();
    if (raw.startsWith("{\"keepalive\"")) return;
    if (!resultLogged && raw.startsWith("{\"type\":\"done\"")) {
      try {
        const result = (JSON.parse(raw) as { result?: unknown }).result;
        if (typeof result === "string") {
          resultLogged = true;
          opts.onResult(result);
        }
      } catch { /* not ours to judge */ }
    }
    try { socket.send(raw); } catch { /* closed */ }
  });
  const close = () => {
    clearInterval(ping);
    stopHeartbeat();
    try { adapter.close(); } catch { /* closed */ }
    try { socket.close(); } catch { /* closed */ }
  };
  adapter.on("close", close);
  adapter.on("error", close);
  socket.on("message", (data: Buffer) => {
    const msg = parseFlowClientMessage(data.toString());
    if (msg && adapter.readyState === WebSocket.OPEN) adapter.send(JSON.stringify(msg));
  });
  socket.on("close", close);
}
