/**
 * Agent CLI install status (design: .dev/agent-install-design.md §3.2, P1).
 *
 * Two halves in one plugin, exactly one registered per process (as in
 * agent-auth-routes.ts):
 *
 * - Worker (`vibedeckx connect`): `GET /api/agent-install/:agentType` answers
 *   for this machine — is the CLI installed, which version, and which install
 *   commands this machine can run. Read-only; nothing is installed here.
 * - Hub: the browser-facing route. Only the machine's owner, from a UI
 *   session; ownership is read from `remote_servers` on every request.
 */
import { homedir } from "node:os";
import type { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import { isAgentType, invalidAgentTypeMessage, type AgentType } from "../agent-types.js";
import { runStatusCommand } from "../agent-auth/flow-manager.js";
import { describeInstallMethods, type AgentInstallStatus } from "../protocol/agent-install.js";
import { detectAgentBinary, getInstallSpec } from "../protocol/install-specs.js";
import { detectBinary } from "../protocol/shared/binary.js";
import type { CliOutput } from "../protocol/agent-auth.js";
import { proxyToRemoteAuto } from "../utils/remote-proxy.js";
import { requireUserFacingUserId } from "./user-facing-auth.js";
import { AGENT_INSTALL_CAPABILITY } from "../reverse-connect-capabilities.js";
import "../server-types.js";

export interface InstallStatusDeps {
  findAgentBinary(agentType: AgentType): string | null;
  hasCommand(name: string): boolean;
  runVersion(file: string, args: string[]): Promise<CliOutput>;
  platform: NodeJS.Platform;
}

const defaultDeps: InstallStatusDeps = {
  findAgentBinary: (agentType) => detectAgentBinary(agentType, { refresh: true }),
  hasCommand: (name) => detectBinary(name, { refresh: true }) !== null,
  runVersion: (file, args) => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") env[k] = v;
    return runStatusCommand(file, args, { ...env, HOME: env.HOME ?? homedir() });
  },
  platform: process.platform,
};

/** This machine's install status for an agent. */
export async function readInstallStatus(agentType: AgentType, deps: InstallStatusDeps = defaultDeps): Promise<AgentInstallStatus> {
  const spec = getInstallSpec(agentType);
  // `where` on Windows may list several; the first is the one that runs.
  const path = deps.findAgentBinary(agentType)?.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? null;
  const version = path ? spec.version.parse(await deps.runVersion(path, spec.version.argv)) : null;
  return {
    // Found is not installed: a broken install or a missing runtime dependency
    // leaves a file that cannot run. `binary` with `version: null` says so.
    installed: version !== null,
    ...(path ? { binary: { path, version } } : {}),
    methods: describeInstallMethods(spec, deps.platform, deps.hasCommand),
    docsUrl: spec.docsUrl,
  };
}

export interface AgentInstallRoutesOptions {
  /** Tests only. */
  statusDeps?: Partial<InstallStatusDeps>;
}

const routes: FastifyPluginAsync<AgentInstallRoutesOptions> = async (fastify, opts) => {
  if (fastify.isReverseConnectWorker) {
    const deps = { ...defaultDeps, ...opts.statusDeps };
    fastify.get<{ Params: { agentType: string } }>("/api/agent-install/:agentType", async (req, reply) => {
      const { agentType } = req.params;
      if (!isAgentType(agentType)) return reply.code(400).send({ error: invalidAgentTypeMessage() });
      return reply.code(200).send(await readInstallStatus(agentType, deps));
    });
    return;
  }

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
        { reverseConnectManager: fastify.reverseConnectManager },
      );
      if (result.status === 0) return reply.code(503).send({ error: "The machine is offline.", code: "offline" });
      if (!result.ok) return reply.code(502).send({ error: "Could not read the install status from the machine." });
      return reply.code(200).send(publicStatus(result.data));
    },
  );
};

/** Only the contract's fields, whatever the worker sent. */
function publicStatus(raw: unknown): AgentInstallStatus {
  const data = (raw ?? {}) as Partial<AgentInstallStatus>;
  const binary = data.binary && typeof data.binary.path === "string"
    ? { path: data.binary.path, version: typeof data.binary.version === "string" ? data.binary.version : null }
    : undefined;
  const methods = (Array.isArray(data.methods) ? data.methods : []).flatMap((m) =>
    m && typeof m.id === "string" && typeof m.label === "string" && typeof m.display === "string"
      ? [{ id: m.id, label: m.label, display: m.display, available: m.available === true, missing: Array.isArray(m.missing) ? m.missing.filter((x): x is string => typeof x === "string") : [] }]
      : []);
  return {
    installed: data.installed === true && typeof binary?.version === "string",
    ...(binary ? { binary } : {}),
    methods,
    docsUrl: typeof data.docsUrl === "string" ? data.docsUrl : "",
  };
}

export default fp(routes, { name: "agent-install-routes" });
