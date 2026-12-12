/**
 * In-window agent CLI login (design: .dev/agent-login-design.md §3.3).
 *
 * Two halves in one plugin, because hub and worker run the same server code.
 * Exactly one half is registered per process:
 *
 * - Worker (`vibedeckx connect`): the contract routes under `/api/agent-auth/*`
 *   — runs the login in a PTY on this machine. Never registered on a hub, so
 *   no request can make a hub run a login on itself.
 * - Hub: the browser-facing routes. Only the machine's owner, from a Clerk
 *   (UI) session, may create, watch, send input to or cancel a flow; ownership
 *   is re-read from `remote_servers` on every operation. Not reachable through
 *   cross-remote grants or the MCP gateway — those use their own routes and
 *   tokens and never call these.
 *
 * PTY bytes (device codes, links, pasted codes) are never logged and never
 * enter a session transcript; the audit lines record who/machine/agent/method/
 * result only. Values the user submits — an API key (`secret` on create), a
 * pasted code or callback URL (`value` on input) — are relayed in memory and
 * never logged, echoed back or stored; the audit says only that input happened.
 */
import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import WebSocket from "ws";
import * as pty from "node-pty";
import { isAgentType, invalidAgentTypeMessage, type AgentType } from "../agent-types.js";
import { AgentAuthFlowManager, resolveAgentCliCommand, type FlowManagerDeps, type PtySpawner } from "../agent-auth/flow-manager.js";
import { getAuthSpec } from "../protocol/auth-specs.js";
import { detectBinary } from "../protocol/shared/binary.js";
import { publicMethods, type AuthFlowClientMessage, type AuthFlowEvent } from "../protocol/agent-auth.js";
import { getProvider } from "../providers/index.js";
import { proxyToRemoteAuto } from "../utils/remote-proxy.js";
import { requireUserFacingUserId } from "./user-facing-auth.js";
import { authenticateWs } from "./ws-authz.js";
import { attachWsHeartbeat } from "../utils/ws-heartbeat.js";
import { VirtualWsAdapter } from "../virtual-ws-adapter.js";
import { AGENT_AUTH_CAPABILITY } from "../reverse-connect-capabilities.js";
import "../server-types.js";

export interface AgentAuthRoutesOptions {
  /** Tests only: replace the PTY / command lookup / status runner. */
  flowManagerDeps?: Partial<FlowManagerDeps>;
}

/** Hub-side memory of who started (or re-attached to) which flow on which machine. */
interface HubFlow {
  serverId: string;
  userId: string;
  agentType: AgentType;
  methodId: string;
  expiresAt: number;
}

/** Flow timeout (15 min) + kill grace + done retention (60 s) + slack. */
const HUB_FLOW_TTL_MS = 20 * 60 * 1000;

function audit(fields: Record<string, string>): void {
  // Deliberately an allow-list of identifiers — never inputs, never output.
  console.log(`[AgentAuthAudit] ${Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(" ")}`);
}

const nodePtySpawner: PtySpawner = (file, args, opts) =>
  pty.spawn(file, args, { name: "xterm-256color", cols: opts.cols, rows: opts.rows, cwd: opts.cwd, env: opts.env });

function parseClientMessage(raw: string): AuthFlowClientMessage | null {
  try {
    const msg = JSON.parse(raw) as Partial<AuthFlowClientMessage>;
    if (msg.type === "input" && typeof msg.data === "string" && msg.data.length <= 64 * 1024) return msg as AuthFlowClientMessage;
    if (msg.type === "resize" && typeof msg.cols === "number" && typeof msg.rows === "number") return msg as AuthFlowClientMessage;
  } catch { /* not JSON */ }
  return null;
}

const routes: FastifyPluginAsync<AgentAuthRoutesOptions> = async (fastify, opts) => {
  if (fastify.isReverseConnectWorker) registerWorkerRoutes();
  else registerHubRoutes();

  // ---------------------------------------------------------------- worker
  function registerWorkerRoutes(): void {
    const manager = new AgentAuthFlowManager({
      getSpec: getAuthSpec,
      resolveCommand: (agentType) =>
        resolveAgentCliCommand(getProvider(agentType).detectBinary(), getAuthSpec(agentType), () => detectBinary("npx")),
      spawnPty: nodePtySpawner,
      audit: ({ flowId, agentType, methodId, event }) => audit({ side: "worker", flow: flowId, agent: agentType, method: methodId, event }),
      ...opts.flowManagerDeps,
    });
    fastify.addHook("onClose", async () => manager.shutdown());

    fastify.post<{ Params: { agentType: string }; Body: { methodId?: unknown; skipIfSignedIn?: unknown; secret?: unknown } }>(
      "/api/agent-auth/:agentType/flows",
      async (req, reply) => {
        const { agentType } = req.params;
        if (!isAgentType(agentType)) return reply.code(400).send({ error: invalidAgentTypeMessage() });
        const methodId = req.body?.methodId;
        if (typeof methodId !== "string") return reply.code(400).send({ error: "methodId is required" });
        // Additive (contract §3.3): answer `{ alreadySignedIn, status }`
        // instead of starting a flow when the CLI already reports a login.
        if (req.body?.skipIfSignedIn === true) {
          const status = await manager.alreadySignedIn(agentType, methodId);
          if (status) return reply.code(200).send({ alreadySignedIn: true, status });
        }
        const result = manager.start(agentType, methodId, { secret: req.body?.secret });
        if (!result.ok) {
          return reply.code(result.status).send({ error: result.error, code: result.code, ...(result.flowId ? { flowId: result.flowId } : {}) });
        }
        return reply.code(201).send({ flowId: result.flowId });
      },
    );

    // ask_text → typed into the CLI; loopback_paste → validated, then one GET
    // to the CLI's own callback port. The value is never echoed back.
    fastify.post<{ Params: { flowId: string }; Body: { stepId?: unknown; value?: unknown } }>(
      "/api/agent-auth/flows/:flowId/input",
      async (req, reply) => {
        const result = await manager.input(req.params.flowId, req.body?.stepId, req.body?.value);
        if (!result.ok) return reply.code(result.status).send({ error: result.error, code: result.code });
        return reply.code(200).send({ ok: true, ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}) });
      },
    );

    fastify.delete<{ Params: { flowId: string } }>("/api/agent-auth/flows/:flowId", async (req, reply) => {
      if (!manager.cancel(req.params.flowId)) return reply.code(404).send({ error: "Sign-in not found" });
      return reply.code(200).send({ ok: true });
    });

    fastify.get<{ Params: { flowId: string } }>(
      "/api/agent-auth/flows/:flowId",
      { websocket: true },
      (socket, req) => {
        const send = (event: AuthFlowEvent) => {
          if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event));
        };
        const unsubscribe = manager.subscribe(req.params.flowId, (event) => {
          send(event);
          if (event.type === "done") setTimeout(() => { try { socket.close(); } catch { /* closed */ } }, 50);
        });
        if (!unsubscribe) {
          send({ type: "done", result: "failed", status: { state: "unknown" }, message: "This sign-in has ended or expired." });
          socket.close();
          return;
        }
        socket.on("message", (data: Buffer) => {
          const msg = parseClientMessage(data.toString());
          if (msg?.type === "input") manager.write(req.params.flowId, msg.data);
          else if (msg?.type === "resize") manager.resize(req.params.flowId, msg.cols, msg.rows);
        });
        socket.on("close", () => unsubscribe());
      },
    );
  }

  // ------------------------------------------------------------------- hub
  function registerHubRoutes(): void {
    const hubFlows = new Map<string, HubFlow>();
    const sweep = () => {
      const now = Date.now();
      for (const [id, flow] of hubFlows) if (flow.expiresAt < now) hubFlows.delete(id);
    };
    const remember = (flowId: string, flow: Omit<HubFlow, "expiresAt">) => {
      sweep();
      hubFlows.set(flowId, { ...flow, expiresAt: Date.now() + HUB_FLOW_TTL_MS });
    };

    /**
     * The flow, if this user started or re-attached to it AND still owns its
     * machine right now — ownership is re-read, never trusted from the cache.
     */
    const ownedFlow = async (flowId: string, userId: string): Promise<HubFlow | null> => {
      sweep();
      const flow = hubFlows.get(flowId);
      if (!flow || flow.userId !== userId) return null;
      if (!(await fastify.storage.remoteServers.getById(flow.serverId, userId))) {
        hubFlows.delete(flowId);
        return null;
      }
      return flow;
    };

    // Static: the methods this server version knows for an agent. Labels only.
    fastify.get<{ Params: { agentType: string } }>("/api/agent-auth/:agentType/methods", async (req, reply) => {
      if (requireUserFacingUserId(req, reply) === null) return;
      if (!isAgentType(req.params.agentType)) return reply.code(400).send({ error: invalidAgentTypeMessage() });
      const spec = getAuthSpec(req.params.agentType);
      // `manualCommand`: what the card offers as the terminal alternative.
      return reply.code(200).send({ methods: publicMethods(spec), manualCommand: spec.manualCommand });
    });

    fastify.post<{ Params: { serverId: string; agentType: string }; Body: { methodId?: unknown; skipIfSignedIn?: unknown; secret?: unknown } }>(
      "/api/remote-servers/:serverId/agent-auth/:agentType/flows",
      async (req, reply) => {
        const userId = requireUserFacingUserId(req, reply);
        if (userId === null) return;
        const { serverId, agentType } = req.params;
        if (!isAgentType(agentType)) return reply.code(400).send({ error: invalidAgentTypeMessage() });
        const methodId = req.body?.methodId;
        const method = typeof methodId === "string" ? getAuthSpec(agentType).methods.find((m) => m.id === methodId) : undefined;
        if (!method || typeof methodId !== "string") {
          return reply.code(400).send({ error: "Unknown login method" });
        }
        // An API key: relayed to the worker in memory, never logged or stored.
        const secret = req.body?.secret;
        if (method.secretInput && (typeof secret !== "string" || !secret.trim() || secret.length > 4096)) {
          return reply.code(400).send({ error: `Enter the ${method.secretInput.label}.`, code: "secret_required" });
        }
        // Owner check: scoped by user, so another tenant's machine is a 404.
        const server = await fastify.storage.remoteServers.getById(serverId, userId);
        if (!server) return reply.code(404).send({ error: "Machine not found" });
        if (!server.worker_capabilities?.includes(AGENT_AUTH_CAPABILITY)) {
          return reply.code(409).send({ error: "This machine's worker is too old for in-window sign-in. Update the worker, or sign in on the machine itself.", code: "worker_unsupported" });
        }
        const result = await proxyToRemoteAuto(
          serverId,
          "POST",
          `/api/agent-auth/${encodeURIComponent(agentType)}/flows`,
          {
            methodId,
            ...(req.body?.skipIfSignedIn === true ? { skipIfSignedIn: true } : {}),
            ...(method.secretInput ? { secret } : {}),
          },
          { reverseConnectManager: fastify.reverseConnectManager },
        );
        const data = (result.data ?? {}) as { flowId?: unknown; error?: unknown; code?: unknown; alreadySignedIn?: unknown; status?: unknown };
        if (result.ok && data.alreadySignedIn === true) {
          audit({ side: "hub", user: userId, server: serverId, agent: agentType, method: methodId, event: "already_signed_in" });
          return reply.code(200).send({ alreadySignedIn: true, status: data.status ?? { state: "ok" } });
        }
        if (result.ok && typeof data.flowId === "string") {
          remember(data.flowId, { serverId, userId, agentType, methodId });
          audit({ side: "hub", user: userId, server: serverId, agent: agentType, method: methodId, flow: data.flowId, event: "started" });
          return reply.code(201).send({ flowId: data.flowId });
        }
        if (result.status === 409 && typeof data.flowId === "string") {
          // A sign-in for this agent is already running on the owner's machine
          // (this card was reloaded, another tab, or the hub restarted). Let
          // the owner re-attach to it or cancel it instead of being stuck.
          remember(data.flowId, { serverId, userId, agentType, methodId });
          audit({ side: "hub", user: userId, server: serverId, agent: agentType, method: methodId, flow: data.flowId, event: "reattached" });
          return reply.code(409).send({ error: "A sign-in for this agent is already in progress on this machine.", code: "flow_in_progress", flowId: data.flowId });
        }
        audit({ side: "hub", user: userId, server: serverId, agent: agentType, method: methodId, event: "start_refused", status: String(result.status) });
        if (result.status === 0) return reply.code(503).send({ error: "The machine is offline.", code: "offline" });
        return reply.code(result.status >= 400 ? result.status : 502).send({
          error: typeof data.error === "string" ? data.error : "Could not start sign-in",
          ...(typeof data.code === "string" ? { code: data.code } : {}),
        });
      },
    );

    fastify.post<{ Params: { flowId: string }; Body: { stepId?: unknown; value?: unknown } }>(
      "/api/agent-auth/flows/:flowId/input",
      async (req, reply) => {
        const userId = requireUserFacingUserId(req, reply);
        if (userId === null) return;
        const flow = await ownedFlow(req.params.flowId, userId);
        if (!flow) return reply.code(404).send({ error: "Sign-in not found" });
        const { stepId, value } = req.body ?? {};
        if (typeof stepId !== "string" || typeof value !== "string" || value.length > 8192) {
          return reply.code(400).send({ error: "stepId and value are required" });
        }
        // The value is a secret (code, key, callback URL): relayed in memory only, never logged.
        const result = await proxyToRemoteAuto(
          flow.serverId,
          "POST",
          `/api/agent-auth/flows/${encodeURIComponent(req.params.flowId)}/input`,
          { stepId, value },
          // A callback delivery may wait up to 30 s for the CLI's answer.
          { reverseConnectManager: fastify.reverseConnectManager, timeoutMs: 45_000 },
        );
        if (result.status === 0) return reply.code(503).send({ error: "The machine is offline.", code: "offline" });
        audit({ side: "hub", user: userId, server: flow.serverId, agent: flow.agentType, method: flow.methodId, flow: req.params.flowId, event: "input", status: String(result.status) });
        // Only the worker's own answer fields — never anything echoing the value.
        const data = (result.data ?? {}) as { ok?: unknown; httpStatus?: unknown; error?: unknown; code?: unknown };
        return reply.code(result.status).send(result.ok
          ? { ok: true, ...(typeof data.httpStatus === "number" ? { httpStatus: data.httpStatus } : {}) }
          : { error: typeof data.error === "string" ? data.error : "The machine refused the input", ...(typeof data.code === "string" ? { code: data.code } : {}) });
      },
    );

    fastify.delete<{ Params: { flowId: string } }>("/api/agent-auth/flows/:flowId", async (req, reply) => {
      const userId = requireUserFacingUserId(req, reply);
      if (userId === null) return;
      const flow = await ownedFlow(req.params.flowId, userId);
      if (!flow) return reply.code(404).send({ error: "Sign-in not found" });
      const result = await proxyToRemoteAuto(
        flow.serverId,
        "DELETE",
        `/api/agent-auth/flows/${encodeURIComponent(req.params.flowId)}`,
        undefined,
        { reverseConnectManager: fastify.reverseConnectManager },
      );
      audit({ side: "hub", user: userId, server: flow.serverId, agent: flow.agentType, method: flow.methodId, flow: req.params.flowId, event: "cancel" });
      if (!result.ok && result.status !== 404) return reply.code(502).send({ error: "Could not reach the machine" });
      return reply.code(200).send({ ok: true });
    });

    fastify.get<{ Params: { flowId: string }; Querystring: { token?: string } }>(
      "/api/agent-auth/flows/:flowId/stream",
      { websocket: true },
      async (socket, req) => {
        const principal = await authenticateWs(fastify.authEnabled, req.query, socket);
        if (!principal) return;
        const userId = principal.userId ?? "local";
        const { flowId } = req.params;
        const fail = (message: string) => {
          try { socket.send(JSON.stringify({ type: "done", result: "failed", status: { state: "unknown" }, message })); } catch { /* closed */ }
          try { socket.close(); } catch { /* closed */ }
        };
        const flow = await ownedFlow(flowId, userId);
        if (!flow) return fail("This sign-in has ended or expired.");
        const rcm = fastify.reverseConnectManager;
        if (!rcm.isConnected(flow.serverId)) return fail("The machine is offline.");

        const stopHeartbeat = attachWsHeartbeat(socket, { label: `AgentAuthWS flow=${flowId}` });
        const channelId = randomUUID();
        const adapter = new VirtualWsAdapter(
          (data) => rcm.sendChannelData(flow.serverId, channelId, data),
          () => rcm.closeChannel(flow.serverId, channelId),
        );
        rcm.setChannelAdapter(flow.serverId, channelId, adapter);
        rcm.openVirtualChannel(flow.serverId, channelId, `/api/agent-auth/flows/${encodeURIComponent(flowId)}`);
        setTimeout(() => adapter.emit("open"), 0);
        const ping = setInterval(() => { if (adapter.readyState === WebSocket.OPEN) adapter.ping(); }, 30_000);

        let resultLogged = false;
        // Pass-through. The only field ever read is a `done` frame's `result`,
        // for the audit line; output frames are never parsed or logged.
        adapter.on("message", (data: Buffer | string) => {
          const raw = data.toString();
          if (raw.startsWith("{\"keepalive\"")) return;
          if (!resultLogged && raw.startsWith("{\"type\":\"done\"")) {
            try {
              const result = (JSON.parse(raw) as { result?: unknown }).result;
              if (typeof result === "string") {
                resultLogged = true;
                audit({ side: "hub", user: userId, server: flow.serverId, agent: flow.agentType, method: flow.methodId, flow: flowId, event: result });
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
          const msg = parseClientMessage(data.toString());
          if (msg && adapter.readyState === WebSocket.OPEN) adapter.send(JSON.stringify(msg));
        });
        socket.on("close", close);
      },
    );
  }
};

export default fp(routes, { name: "agent-auth-routes" });
