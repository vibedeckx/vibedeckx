/**
 * Agent CLI install (design: .dev/agent-install-design.md §3.2).
 *
 * Two halves in one plugin, exactly one registered per process (as in
 * agent-auth-routes.ts):
 *
 * - Worker (`vibedeckx connect`): `GET /api/agent-install/:agentType` answers
 *   for this machine — is the CLI installed, which version, which install
 *   commands this machine can run, and (once installed) its login status.
 *   `POST …/flows` runs one of the spec's install methods, chosen by
 *   id only; `DELETE` cancels it; the channel streams its output and result.
 *   Never registered on a hub, so no request can make a hub install anything
 *   on itself.
 * - Hub: the browser-facing routes. Only the machine's owner, from a UI
 *   session; ownership is re-read from `remote_servers` on every request. Not
 *   reachable through cross-remote grants or the MCP gateway, and no agent
 *   tool calls them: an install is user-initiated only.
 *
 * Installer output is never logged; the audit lines record
 * who/machine/agent/method/result only.
 */
import { homedir } from "node:os";
import type { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import WebSocket from "ws";
import { isAgentType, invalidAgentTypeMessage, type AgentType } from "../agent-types.js";
import { pipeSpawner, runStatusCommand } from "../agent-auth/flow-manager.js";
import { agentCliFlowsOf } from "../agent-auth/agent-cli-flows.js";
import { AgentInstallManager, type InstallManagerDeps } from "../agent-install/install-manager.js";
import { describeInstallMethods, isBelowMinVersion, type AgentInstallStatus, type InstallFlowEvent } from "../protocol/agent-install.js";
import { detectAgentBinary, getInstallSpec } from "../protocol/install-specs.js";
import { getAuthSpec } from "../protocol/auth-specs.js";
import { detectBinary } from "../protocol/shared/binary.js";
import type { AuthStatus, CliOutput } from "../protocol/agent-auth.js";
import { proxyToRemoteAuto } from "../utils/remote-proxy.js";
import { requireUserFacingUserId } from "./user-facing-auth.js";
import { authenticateWs } from "./ws-authz.js";
import { createHubFlowTable, parseFlowClientMessage, pipeFlowStream } from "./agent-flow-hub.js";
import { AGENT_INSTALL_CAPABILITY, AGENT_INSTALL_NPX_CAPABILITY, AGENT_INSTALL_RUN_CAPABILITY } from "../reverse-connect-capabilities.js";
import { isNpxChosen, setNpxChoice } from "../agent-install/npx-choice.js";
import "../server-types.js";

export interface InstallStatusDeps {
  findAgentBinary(agentType: AgentType): string | null;
  hasCommand(name: string): boolean;
  runVersion(file: string, args: string[]): Promise<CliOutput>;
  /** The agent's login status, read with the installed binary. */
  readAuth(agentType: AgentType, binaryPath: string): Promise<AuthStatus>;
  platform: NodeJS.Platform;
  /** The user chose npx for this agent on this machine. Absent: never chosen. */
  npxChosen?(agentType: AgentType): Promise<boolean>;
}

function workerEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") env[k] = v;
  return { ...env, HOME: env.HOME ?? homedir() };
}

const defaultDeps: InstallStatusDeps = {
  findAgentBinary: (agentType) => detectAgentBinary(agentType, { refresh: true }),
  hasCommand: (name) => detectBinary(name, { refresh: true }) !== null,
  runVersion: (file, args) => runStatusCommand(file, args, workerEnv()),
  readAuth: async (agentType, binaryPath) => {
    const spec = getAuthSpec(agentType);
    return spec.status.parse(await runStatusCommand(binaryPath, spec.status.argv, workerEnv()));
  },
  platform: process.platform,
};

/**
 * This machine's install status for an agent. `withAuth`: once installed, also
 * read the login status (one more CLI call), so the UI knows whether a
 * sign-in comes next.
 */
export async function readInstallStatus(
  agentType: AgentType,
  deps: InstallStatusDeps = defaultDeps,
  opts: { withAuth?: boolean } = {},
): Promise<AgentInstallStatus> {
  const spec = getInstallSpec(agentType);
  // `where` on Windows may list several; the first is the one that runs.
  const path = deps.findAgentBinary(agentType)?.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? null;
  const version = path ? spec.version.parse(await deps.runVersion(path, spec.version.argv)) : null;
  let auth: AuthStatus | undefined;
  if (opts.withAuth && path && version !== null) {
    try {
      auth = await deps.readAuth(agentType, path);
    } catch (err) {
      auth = { state: "unknown", detail: err instanceof Error ? err.message : String(err) };
    }
  }
  return {
    // Found is not installed: a broken install or a missing runtime dependency
    // leaves a file that cannot run. `binary` with `version: null` says so.
    installed: version !== null,
    ...(path ? { binary: { path, version } } : {}),
    methods: describeInstallMethods(spec, deps.platform, deps.hasCommand),
    docsUrl: spec.docsUrl,
    ...(auth ? { auth } : {}),
    ...(spec.minVersion && isBelowMinVersion(version, spec.minVersion) ? { outdated: { minVersion: spec.minVersion } } : {}),
    ...(spec.npxPackage
      ? { npx: { available: deps.hasCommand("npx"), chosen: (await deps.npxChosen?.(agentType)) === true } }
      : {}),
  };
}

export interface AgentInstallRoutesOptions {
  /** Tests only. */
  statusDeps?: Partial<InstallStatusDeps>;
  /** Tests only: replace the PTY spawner and the like. */
  managerDeps?: Partial<InstallManagerDeps>;
}

/** Install timeout (10 min) + kill grace + done retention (60 s) + slack. */
const HUB_FLOW_TTL_MS = 15 * 60 * 1000;

function audit(fields: Record<string, string>): void {
  // Deliberately an allow-list of identifiers — never output.
  console.log(`[AgentInstallAudit] ${Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(" ")}`);
}

const routes: FastifyPluginAsync<AgentInstallRoutesOptions> = async (fastify, opts) => {
  if (fastify.isReverseConnectWorker) registerWorkerRoutes();
  else registerHubRoutes();

  // ---------------------------------------------------------------- worker
  function registerWorkerRoutes(): void {
    const deps: InstallStatusDeps = {
      ...defaultDeps,
      npxChosen: (agentType) => isNpxChosen(fastify.storage, agentType),
      ...opts.statusDeps,
    };
    const cliFlows = agentCliFlowsOf(fastify);
    const manager = new AgentInstallManager({
      getSpec: getInstallSpec,
      platform: deps.platform,
      hasCommand: deps.hasCommand,
      spawn: pipeSpawner,
      readStatus: (agentType) => readInstallStatus(agentType, deps, { withAuth: true }),
      otherFlowFor: (agentType) => cliFlows.other("install", agentType),
      audit: ({ flowId, agentType, methodId, event }) => audit({ side: "worker", flow: flowId, agent: agentType, method: methodId, event }),
      ...opts.managerDeps,
    });
    cliFlows.register("install", (agentType) => manager.runningFor(agentType));
    fastify.addHook("onClose", async () => manager.shutdown());

    fastify.get<{ Params: { agentType: string } }>("/api/agent-install/:agentType", async (req, reply) => {
      const { agentType } = req.params;
      if (!isAgentType(agentType)) return reply.code(400).send({ error: invalidAgentTypeMessage() });
      return reply.code(200).send(await readInstallStatus(agentType, deps, { withAuth: true }));
    });

    fastify.post<{ Params: { agentType: string }; Body: { methodId?: unknown } }>(
      "/api/agent-install/:agentType/flows",
      async (req, reply) => {
        const { agentType } = req.params;
        if (!isAgentType(agentType)) return reply.code(400).send({ error: invalidAgentTypeMessage() });
        const methodId = req.body?.methodId;
        if (typeof methodId !== "string") return reply.code(400).send({ error: "methodId is required" });
        const result = manager.start(agentType, methodId);
        if (!result.ok) {
          return reply.code(result.status).send({
            error: result.error,
            code: result.code,
            ...(result.flowId ? { flowId: result.flowId } : {}),
            ...(result.missing ? { missing: result.missing } : {}),
          });
        }
        return reply.code(201).send({ flowId: result.flowId });
      },
    );

    // The card's "Run with npx instead" (and its undo). Stored here, on the
    // machine: every launch path reads it locally.
    fastify.put<{ Params: { agentType: string }; Body: { chosen?: unknown } }>(
      "/api/agent-install/:agentType/npx",
      async (req, reply) => {
        const { agentType } = req.params;
        if (!isAgentType(agentType)) return reply.code(400).send({ error: invalidAgentTypeMessage() });
        if (!getInstallSpec(agentType).npxPackage) return reply.code(400).send({ error: "This agent has no npx fallback", code: "npx_unsupported" });
        const chosen = req.body?.chosen;
        if (typeof chosen !== "boolean") return reply.code(400).send({ error: "chosen must be a boolean" });
        await setNpxChoice(fastify.storage, agentType, chosen);
        audit({ side: "worker", agent: agentType, event: chosen ? "npx_chosen" : "npx_cleared" });
        return reply.code(200).send({ ok: true });
      },
    );

    fastify.delete<{ Params: { flowId: string } }>("/api/agent-install/flows/:flowId", async (req, reply) => {
      if (!manager.cancel(req.params.flowId)) return reply.code(404).send({ error: "Install not found" });
      return reply.code(200).send({ ok: true });
    });

    fastify.get<{ Params: { flowId: string } }>(
      "/api/agent-install/flows/:flowId",
      { websocket: true },
      (socket, req) => {
        const send = (event: InstallFlowEvent) => {
          if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event));
        };
        const unsubscribe = manager.subscribe(req.params.flowId, (event) => {
          send(event);
          if (event.type === "done") setTimeout(() => { try { socket.close(); } catch { /* closed */ } }, 50);
        });
        if (!unsubscribe) {
          send({ type: "done", result: "failed", message: "This install has ended or expired." });
          socket.close();
          return;
        }
        socket.on("message", (data: Buffer) => {
          const msg = parseFlowClientMessage(data.toString());
          if (msg?.type === "input") manager.write(req.params.flowId, msg.data);
          else if (msg?.type === "resize") manager.resize(req.params.flowId, msg.cols, msg.rows);
        });
        socket.on("close", () => unsubscribe());
      },
    );
  }

  // ------------------------------------------------------------------- hub
  function registerHubRoutes(): void {
    const hubFlows = createHubFlowTable(fastify, HUB_FLOW_TTL_MS);

    fastify.get<{ Params: { serverId: string; agentType: string } }>(
      "/api/remote-servers/:serverId/agent-install/:agentType",
      async (req, reply) => {
        const userId = requireUserFacingUserId(req, reply);
        if (userId === null) return;
        const { serverId, agentType } = req.params;
        if (!isAgentType(agentType)) return reply.code(400).send({ error: invalidAgentTypeMessage() });
        // Owner check: scoped by user, so another tenant's machine is a 404.
        const server = await fastify.storage.remoteServers.getById(serverId, userId);
        if (!server) return reply.code(404).send({ error: "Machine not found" });
        if (!server.worker_capabilities?.includes(AGENT_INSTALL_CAPABILITY)) {
          return reply.code(409).send({ error: "This machine's worker is too old to report installed agents. Update the worker.", code: "worker_unsupported" });
        }
        const result = await proxyToRemoteAuto(
          serverId,
          "GET",
          `/api/agent-install/${encodeURIComponent(agentType)}`,
          undefined,
          // Reads the version and, once installed, the login status: two CLI calls.
          { reverseConnectManager: fastify.reverseConnectManager, timeoutMs: 75_000 },
        );
        if (result.status === 0) return reply.code(503).send({ error: "The machine is offline.", code: "offline" });
        if (!result.ok) return reply.code(502).send({ error: "Could not read the install status from the machine." });
        return reply.code(200).send({
          ...publicStatus(result.data, agentType),
          // A worker that cannot run installs: the card stays manual.
          canRun: server.worker_capabilities.includes(AGENT_INSTALL_RUN_CAPABILITY),
        });
      },
    );

    fastify.post<{ Params: { serverId: string; agentType: string }; Body: { methodId?: unknown } }>(
      "/api/remote-servers/:serverId/agent-install/:agentType/flows",
      async (req, reply) => {
        const userId = requireUserFacingUserId(req, reply);
        if (userId === null) return;
        const { serverId, agentType } = req.params;
        if (!isAgentType(agentType)) return reply.code(400).send({ error: invalidAgentTypeMessage() });
        const methodId = req.body?.methodId;
        if (typeof methodId !== "string" || !getInstallSpec(agentType).methods.some((m) => m.id === methodId)) {
          return reply.code(400).send({ error: "Unknown install method" });
        }
        const server = await fastify.storage.remoteServers.getById(serverId, userId);
        if (!server) return reply.code(404).send({ error: "Machine not found" });
        if (!server.worker_capabilities?.includes(AGENT_INSTALL_RUN_CAPABILITY)) {
          return reply.code(409).send({ error: "This machine's worker is too old to install agents from here. Update the worker, or run the command on the machine.", code: "worker_unsupported" });
        }
        const result = await proxyToRemoteAuto(
          serverId,
          "POST",
          `/api/agent-install/${encodeURIComponent(agentType)}/flows`,
          { methodId },
          { reverseConnectManager: fastify.reverseConnectManager },
        );
        const data = (result.data ?? {}) as { flowId?: unknown; error?: unknown; code?: unknown; missing?: unknown };
        if (result.ok && typeof data.flowId === "string") {
          hubFlows.remember(data.flowId, { serverId, userId, agentType, methodId });
          audit({ side: "hub", user: userId, server: serverId, agent: agentType, method: methodId, flow: data.flowId, event: "started" });
          return reply.code(201).send({ flowId: data.flowId });
        }
        if (result.status === 409 && data.code === "install_in_progress" && typeof data.flowId === "string") {
          // Already installing on the owner's machine (card reloaded, another
          // tab, another session): re-attach instead of being stuck.
          hubFlows.remember(data.flowId, { serverId, userId, agentType, methodId });
          audit({ side: "hub", user: userId, server: serverId, agent: agentType, method: methodId, flow: data.flowId, event: "reattached" });
          return reply.code(409).send({ error: "This agent is already being installed on this machine.", code: "install_in_progress", flowId: data.flowId });
        }
        audit({ side: "hub", user: userId, server: serverId, agent: agentType, method: methodId, event: "start_refused", status: String(result.status) });
        if (result.status === 0) return reply.code(503).send({ error: "The machine is offline.", code: "offline" });
        return reply.code(result.status >= 400 ? result.status : 502).send({
          error: typeof data.error === "string" ? data.error : "Could not start the install",
          ...(typeof data.code === "string" ? { code: data.code } : {}),
          ...(Array.isArray(data.missing) ? { missing: data.missing.filter((x): x is string => typeof x === "string") } : {}),
        });
      },
    );

    fastify.put<{ Params: { serverId: string; agentType: string }; Body: { chosen?: unknown } }>(
      "/api/remote-servers/:serverId/agent-install/:agentType/npx",
      async (req, reply) => {
        const userId = requireUserFacingUserId(req, reply);
        if (userId === null) return;
        const { serverId, agentType } = req.params;
        if (!isAgentType(agentType)) return reply.code(400).send({ error: invalidAgentTypeMessage() });
        if (!getInstallSpec(agentType).npxPackage) return reply.code(400).send({ error: "This agent has no npx fallback", code: "npx_unsupported" });
        const chosen = req.body?.chosen;
        if (typeof chosen !== "boolean") return reply.code(400).send({ error: "chosen must be a boolean" });
        const server = await fastify.storage.remoteServers.getById(serverId, userId);
        if (!server) return reply.code(404).send({ error: "Machine not found" });
        if (!server.worker_capabilities?.includes(AGENT_INSTALL_NPX_CAPABILITY)) {
          return reply.code(409).send({ error: "This machine's worker is too old for this. Update the worker.", code: "worker_unsupported" });
        }
        const result = await proxyToRemoteAuto(
          serverId,
          "PUT",
          `/api/agent-install/${encodeURIComponent(agentType)}/npx`,
          { chosen },
          { reverseConnectManager: fastify.reverseConnectManager },
        );
        audit({ side: "hub", user: userId, server: serverId, agent: agentType, event: chosen ? "npx_chosen" : "npx_cleared", status: String(result.status) });
        if (result.status === 0) return reply.code(503).send({ error: "The machine is offline.", code: "offline" });
        if (!result.ok) return reply.code(502).send({ error: "Could not save the choice on the machine." });
        return reply.code(200).send({ ok: true });
      },
    );

    fastify.delete<{ Params: { flowId: string } }>("/api/agent-install/flows/:flowId", async (req, reply) => {
      const userId = requireUserFacingUserId(req, reply);
      if (userId === null) return;
      const flow = await hubFlows.owned(req.params.flowId, userId);
      if (!flow) return reply.code(404).send({ error: "Install not found" });
      const result = await proxyToRemoteAuto(
        flow.serverId,
        "DELETE",
        `/api/agent-install/flows/${encodeURIComponent(req.params.flowId)}`,
        undefined,
        { reverseConnectManager: fastify.reverseConnectManager },
      );
      audit({ side: "hub", user: userId, server: flow.serverId, agent: flow.agentType, method: flow.methodId, flow: req.params.flowId, event: "cancel" });
      if (!result.ok && result.status !== 404) return reply.code(502).send({ error: "Could not reach the machine" });
      return reply.code(200).send({ ok: true });
    });

    fastify.get<{ Params: { flowId: string }; Querystring: { token?: string } }>(
      "/api/agent-install/flows/:flowId/stream",
      { websocket: true },
      async (socket, req) => {
        const principal = await authenticateWs(fastify.authEnabled, req.query, socket);
        if (!principal) return;
        const userId = principal.userId ?? "local";
        const { flowId } = req.params;
        const fail = (message: string) => {
          try { socket.send(JSON.stringify({ type: "done", result: "failed", message })); } catch { /* closed */ }
          try { socket.close(); } catch { /* closed */ }
        };
        const flow = await hubFlows.owned(flowId, userId);
        if (!flow) return fail("This install has ended or expired.");
        if (!fastify.reverseConnectManager.isConnected(flow.serverId)) return fail("The machine is offline.");
        pipeFlowStream(fastify, socket, {
          flow,
          flowId,
          openChannel: (channelId) =>
            fastify.reverseConnectManager.openVirtualChannel(flow.serverId, channelId, `/api/agent-install/flows/${encodeURIComponent(flowId)}`),
          label: "AgentInstallWS",
          onResult: (result) => audit({ side: "hub", user: userId, server: flow.serverId, agent: flow.agentType, method: flow.methodId, flow: flowId, event: result }),
        });
      },
    );
  }
};

const AUTH_STATES: ReadonlySet<string> = new Set(["ok", "missing", "expired", "unknown"]);

/**
 * Only the contract's fields, whatever the worker sent. `outdated` is decided
 * here from the reported version and this hub's minimum, so a raised minimum
 * reaches every worker without a worker release.
 */
function publicStatus(raw: unknown, agentType: AgentType): AgentInstallStatus {
  const data = (raw ?? {}) as Partial<AgentInstallStatus>;
  const binary = data.binary && typeof data.binary.path === "string"
    ? { path: data.binary.path, version: typeof data.binary.version === "string" ? data.binary.version : null }
    : undefined;
  const methods = (Array.isArray(data.methods) ? data.methods : []).flatMap((m) =>
    m && typeof m.id === "string" && typeof m.label === "string" && typeof m.display === "string"
      ? [{ id: m.id, label: m.label, display: m.display, available: m.available === true, missing: Array.isArray(m.missing) ? m.missing.filter((x): x is string => typeof x === "string") : [] }]
      : []);
  const installed = data.installed === true && typeof binary?.version === "string";
  const auth = installed && data.auth && typeof data.auth.state === "string" && AUTH_STATES.has(data.auth.state)
    ? {
        state: data.auth.state,
        ...(typeof data.auth.method === "string" ? { method: data.auth.method } : {}),
        ...(typeof data.auth.account === "string" ? { account: data.auth.account } : {}),
        ...(typeof data.auth.detail === "string" ? { detail: data.auth.detail } : {}),
      }
    : undefined;
  const { minVersion } = getInstallSpec(agentType);
  const npx = data.npx && typeof data.npx === "object"
    ? { available: data.npx.available === true, chosen: data.npx.chosen === true }
    : undefined;
  const outdated = installed && minVersion && isBelowMinVersion(binary?.version ?? null, minVersion) ? { minVersion } : undefined;
  return {
    installed,
    ...(binary ? { binary } : {}),
    methods,
    docsUrl: typeof data.docsUrl === "string" ? data.docsUrl : "",
    ...(auth ? { auth } : {}),
    ...(outdated ? { outdated } : {}),
    ...(npx ? { npx } : {}),
  };
}

export default fp(routes, { name: "agent-install-routes" });
