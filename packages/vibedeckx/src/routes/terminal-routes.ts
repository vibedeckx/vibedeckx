import type { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import { resolveWorktreePath } from "../utils/worktree-paths.js";
import { ensurePathProjectId } from "../utils/path-project.js";
import { proxyStatus, proxyToRemoteAuto } from "../utils/remote-proxy.js";
import { openWorkspaceTerminal } from "../utils/workspace-terminals.js";
import { requireUserFacingUserId as requireAuth } from "./user-facing-auth.js";
import "../server-types.js";

const routes: FastifyPluginAsync = async (fastify) => {
  // Remote-side endpoint: spawn a terminal at a given path
  fastify.post<{
    Body: { path: string; branch?: string | null };
  }>("/api/path/terminals", async (req, reply) => {
    const { path: projectPath, branch } = req.body;
    if (!projectPath) {
      return reply.code(400).send({ error: "Path is required" });
    }

    const resolvedPath = resolveWorktreePath(projectPath, branch ?? null);

    try {
      // Own the terminal with a real project row. A sentinel id here resolves to
      // no project, and per-process WS authorization then refuses the very
      // log stream the front server opens to attach this terminal.
      const projectId = await ensurePathProjectId(fastify, projectPath);
      const terminal = fastify.processManager.startTerminal(projectId, resolvedPath, branch ?? null);
      return reply.code(201).send({ terminal: { id: terminal.id, name: terminal.name, cwd: resolvedPath } });
    } catch (error) {
      console.error(`[terminal-routes] Failed to start terminal in ${resolvedPath}:`, error);
      return reply.code(500).send({ error: String(error) });
    }
  });

  // Remote-side endpoint: send a command to a terminal (fire-and-forget)
  fastify.post<{
    Params: { terminalId: string };
    Body: { command: string };
  }>("/api/path/terminals/:terminalId/send", async (req, reply) => {
    const { terminalId } = req.params;
    const { command } = req.body;

    if (!command) {
      return reply.code(400).send({ error: "Command is required" });
    }

    try {
      fastify.processManager.sendToTerminal(terminalId, command);
      return reply.send({ sent: true });
    } catch (error) {
      return reply.code(404).send({ error: String(error) });
    }
  });

  // List terminals for a project (all on its machines; the hub runs none)
  fastify.get<{ Params: { projectId: string }; Querystring: { branch?: string } }>(
    "/api/projects/:projectId/terminals",
    async (req, reply) => {
      const userId = requireAuth(req, reply);
      if (userId === null) return;

      const project = await fastify.storage.projects.getById(req.params.projectId, userId);
      if (!project) {
        return reply.code(404).send({ error: "Project not found" });
      }

      const branch = req.query.branch !== undefined ? (req.query.branch || null) : undefined;

      // Remote terminals from remoteExecutorMap (filtered by project and branch)
      const remoteTerminals: Array<{
        id: string;
        name: string;
        projectId: string;
        cwd?: string;
        branch?: string | null;
        location: "remote";
      }> = [];
      for (const [key, info] of fastify.remoteExecutorMap.entries()) {
        if (!key.startsWith("remote-terminal-")) continue;
        if (info.projectId && info.projectId !== req.params.projectId) continue;
        if (branch !== undefined && (info.branch ?? null) !== branch) continue;
        remoteTerminals.push({
          id: key,
          name: key,
          projectId: req.params.projectId,
          branch: info.branch,
          location: "remote",
        });
      }

      return reply.code(200).send({ terminals: remoteTerminals });
    }
  );

  // Create a new terminal on one of the project's machines
  fastify.post<{
    Params: { projectId: string };
    Body: { cwd?: string; branch?: string | null; location?: "local" | "remote"; remote_server_id?: string };
  }>("/api/projects/:projectId/terminals", async (req, reply) => {
    const userId = requireAuth(req, reply);
    if (userId === null) return;

    const project = await fastify.storage.projects.getById(req.params.projectId, userId);
    if (!project) {
      return reply.code(404).send({ error: "Project not found" });
    }

    // `location: "local"` predates hub-less execution and is no longer honored:
    // the terminal always opens on a machine (primary, or `remote_server_id`).
    const result = await openWorkspaceTerminal(
      {
        storage: fastify.storage,
        remoteExecutorMap: fastify.remoteExecutorMap,
        reverseConnectManager: fastify.reverseConnectManager,
        eventBus: fastify.eventBus,
      },
      { projectId: project.id, branch: req.body?.branch, remoteServerId: req.body?.remote_server_id },
    );
    if (!result.ok) {
      return reply.code(result.status).send(result.data ?? { error: result.error });
    }
    const { id, name, cwd, location } = result.terminal;
    return reply.code(201).send({ terminal: { id, name, cwd, location } });
  });

  // Close a terminal (local or remote)
  fastify.delete<{ Params: { terminalId: string } }>(
    "/api/terminals/:terminalId",
    async (req, reply) => {
      const userId = requireAuth(req, reply);
      if (userId === null) return;

      const { terminalId } = req.params;

      // Remote terminal
      if (terminalId.startsWith("remote-terminal-")) {
        const remoteInfo = fastify.remoteExecutorMap.get(terminalId);
        if (!remoteInfo) {
          return reply.code(404).send({ error: "Remote terminal not found" });
        }

        // Verify the caller owns the project this terminal belongs to. In
        // no-auth solo mode userId is undefined and getById does not filter.
        if (remoteInfo.projectId && !(await fastify.storage.projects.getById(remoteInfo.projectId, userId))) {
          return reply.code(404).send({ error: "Remote terminal not found" });
        }

        const result = await proxyToRemoteAuto(
          remoteInfo.remoteServerId,
          "POST",
          `/api/executor-processes/${remoteInfo.remoteProcessId}/stop`,
          undefined,
          { reverseConnectManager: fastify.reverseConnectManager }
        );

        fastify.remoteExecutorMap.delete(terminalId);
        await fastify.storage.remoteExecutorProcesses.delete(terminalId);

        if (!result.ok) {
          return reply.code(proxyStatus(result)).send(result.data);
        }

        return reply.code(200).send({ success: true });
      }

      // Local terminal. Confirm the id refers to an interactive terminal (not
      // an arbitrary executor process) AND that the caller owns its project,
      // before calling the generic stop(). Without these checks the route was a
      // cross-project process-kill primitive under --auth.
      const projectId = fastify.processManager.getTerminalProjectId(terminalId);
      if (!projectId || !(await fastify.storage.projects.getById(projectId, userId))) {
        return reply.code(404).send({ error: "Terminal not found or already closed" });
      }

      const stopped = await fastify.processManager.stop(terminalId);
      if (!stopped) {
        return reply.code(404).send({ error: "Terminal not found or already closed" });
      }
      return reply.code(200).send({ success: true });
    }
  );
};

export default fp(routes, { name: "terminal-routes" });
