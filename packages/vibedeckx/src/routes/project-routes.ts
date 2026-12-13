import type { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import path from "path";
import { exec } from "child_process";
import { randomUUID } from "crypto";
import { readdir, mkdir } from "fs/promises";
import type { Project } from "../storage/types.js";
import { requireAuth } from "../server.js";
import { resolveUserId } from "../utils/resolve-user-id.js";
import { withResolvedMachineModes } from "../utils/project-machine.js";
import { listProjectReferences } from "../project-references.js";
import "../server-types.js";

// A `Project` carries no secrets to strip: the per-project `remote_api_key` it
// used to expose (as a `has_remote_api_key` boolean) belonged to the removed
// direct-URL transport and is no longer read or written. Re-introduce a
// sanitizer here if a future field ever needs withholding from the wire.

const routes: FastifyPluginAsync = async (fastify) => {
  // 获取所有项目
  fastify.get("/api/projects", async (req, reply) => {
    const authResult = requireAuth(req, reply);
    if (authResult === null) return;
    const userId = resolveUserId(authResult);
    const projects = await Promise.all(
      (await fastify.storage.projects.getAll(userId)).map((p) => withResolvedMachineModes(fastify.storage, p)),
    );
    return reply.code(200).send({ projects });
  });

  // 获取单个项目
  fastify.get<{ Params: { id: string } }>("/api/projects/:id", async (req, reply) => {
    const authResult = requireAuth(req, reply);
    if (authResult === null) return;
    const userId = resolveUserId(authResult);
    const project = await fastify.storage.projects.getById(req.params.id, userId);
    if (!project) {
      return reply.code(404).send({ error: "Project not found" });
    }
    return reply.code(200).send({ project: await withResolvedMachineModes(fastify.storage, project) });
  });

  // The user's other projects as seen from this project's agent sessions:
  // where each lives relative to the machine those sessions run on. Feeds the
  // composer's "Reference project" menu (project-references.ts).
  fastify.get<{
    Params: { id: string };
    Querystring: { granted?: string; sessionId?: string };
  }>("/api/projects/:id/project-references", async (req, reply) => {
    const authResult = requireAuth(req, reply);
    if (authResult === null) return;
    const userId = resolveUserId(authResult);
    const project = await fastify.storage.projects.getById(req.params.id, userId);
    if (!project) {
      return reply.code(404).send({ error: "Project not found" });
    }
    // An existing conversation is judged by the machine it actually runs on,
    // as list_projects does: the project's default machine may have been
    // switched since it started. The mapping is read scoped to this project,
    // so a session id from elsewhere resolves nothing. A draft has no session
    // yet and will start on the project's default machine.
    const sessionId = req.query.sessionId?.trim();
    const mapping = sessionId
      ? await fastify.storage.remoteSessionMappings.getAuthorizedByLocal(sessionId, project.id)
      : undefined;
    const { agent_mode } = await withResolvedMachineModes(fastify.storage, project);
    // The composer's grant chips are a client-held declaration until the next
    // message asserts them, so they arrive here rather than being read from
    // the grant table. They only choose between the caller's own machines.
    const granted = (req.query.granted ?? "").split(",").map((id) => id.trim()).filter(Boolean).slice(0, 100);
    const references = await listProjectReferences(fastify.storage, {
      userId,
      excludeProjectId: project.id,
      sourceServerId: mapping?.remote_server_id ?? (agent_mode || undefined),
      grantedServerIds: granted,
    });
    return reply.code(200).send({ references });
  });

  // Browse directory - for remote access to list directories
  fastify.get<{
    Querystring: { path?: string };
  }>("/api/browse", async (req, reply) => {
    const browsePath = req.query.path || "/";

    try {
      const entries = await readdir(browsePath, { withFileTypes: true });
      const items = entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => ({
          name: entry.name,
          path: path.join(browsePath, entry.name),
          type: "directory" as const,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));

      return reply.code(200).send({ path: browsePath, items });
    } catch {
      return reply.code(400).send({ error: "Failed to read directory" });
    }
  });

  // Create a directory (used by the remote directory browser's "new folder")
  fastify.post<{
    Body: { parentPath?: string; name?: string };
  }>("/api/mkdir", async (req, reply) => {
    const parentPath = req.body?.parentPath;
    const rawName = req.body?.name;

    if (!parentPath || !rawName) {
      return reply.code(400).send({ error: "parentPath and name are required" });
    }

    // Reduce to a single path segment and reject traversal / separators.
    const name = path.basename(rawName.trim());
    if (!name || name === "." || name === ".." || name !== rawName.trim()) {
      return reply.code(400).send({ error: "Invalid folder name" });
    }

    const fullPath = path.join(parentPath, name);

    try {
      await mkdir(fullPath); // non-recursive: duplicate name throws EEXIST
      return reply.code(201).send({ path: fullPath, name, type: "directory" });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        return reply.code(409).send({ error: "A folder with that name already exists" });
      }
      return reply.code(400).send({ error: "Failed to create directory" });
    }
  });

  // 创建项目. A project lives on machines (project_remotes); the hub runs
  // nothing itself, so a local `path` is refused.
  fastify.post<{
    Body: {
      name: string;
      path?: string;
      remotePath?: string;
      agentMode?: 'local' | 'remote';
      executorMode?: 'local' | 'remote';
    };
  }>("/api/projects", async (req, reply) => {
    const authResult = requireAuth(req, reply);
    if (authResult === null) return;
    const userId = resolveUserId(authResult);
    const { name, path: projectPath, remotePath, agentMode, executorMode } = req.body;

    if (!name) {
      return reply.code(400).send({ error: "Project name is required" });
    }

    if (projectPath && projectPath.trim().length > 0) {
      return reply.code(400).send({ error: "Local projects are disabled on this server" });
    }

    const id = randomUUID();
    const project = await fastify.storage.projects.create({
      id,
      name,
      path: null,
      remote_path: remotePath,
      agent_mode: agentMode,
      executor_mode: executorMode,
    }, userId);

    fastify.eventBus.emit({ type: "project:changed", projectId: id, change: "created", ownerId: userId });
    return reply.code(201).send({ project });
  });

  // 更新项目
  fastify.put<{
    Params: { id: string };
    Body: {
      name?: string;
      path?: string | null;
      remotePath?: string | null;
      agentMode?: 'local' | 'remote';
      executorMode?: 'local' | 'remote';
    };
  }>("/api/projects/:id", async (req, reply) => {
    const authResult = requireAuth(req, reply);
    if (authResult === null) return;
    const userId = resolveUserId(authResult);
    const project = await fastify.storage.projects.getById(req.params.id, userId);
    if (!project) {
      return reply.code(404).send({ error: "Project not found" });
    }

    const { name, path: newPath, remotePath, agentMode, executorMode } = req.body;

    // The hub runs no project itself, so `path` is never set; `projects.path`
    // is an inert legacy column. An explicit null (old clients clearing it)
    // is accepted and ignored.
    if (newPath !== undefined && newPath !== null && newPath.trim().length > 0) {
      return reply.code(400).send({ error: "Local projects are disabled on this server" });
    }

    const effectiveRemotePath = remotePath !== undefined ? remotePath : (project.remote_path ?? null);

    if (!effectiveRemotePath) {
      // Also check project_remotes table — multi-remote projects use it instead of legacy remote_path
      const remotes = await fastify.storage.projectRemotes.getByProject(req.params.id);
      if (remotes.length === 0) {
        return reply.code(400).send({ error: "Project must be linked to at least one machine" });
      }
    }

    const updateOpts: {
      name?: string;
      remote_path?: string | null;
      agent_mode?: 'local' | 'remote';
      executor_mode?: 'local' | 'remote';
    } = {};

    if (name !== undefined) updateOpts.name = name;
    if (remotePath !== undefined) updateOpts.remote_path = remotePath;
    if (agentMode !== undefined) updateOpts.agent_mode = agentMode;
    if (executorMode !== undefined) updateOpts.executor_mode = executorMode;

    const updated = await fastify.storage.projects.update(req.params.id, updateOpts, userId);
    if (!updated) {
      return reply.code(404).send({ error: "Project not found" });
    }

    fastify.eventBus.emit({ type: "project:changed", projectId: req.params.id, change: "updated", ownerId: userId });
    return reply.code(200).send({ project: await withResolvedMachineModes(fastify.storage, updated) });
  });

  // 删除项目
  fastify.delete<{ Params: { id: string } }>("/api/projects/:id", async (req, reply) => {
    const authResult = requireAuth(req, reply);
    if (authResult === null) return;
    const userId = resolveUserId(authResult);
    const project = await fastify.storage.projects.getById(req.params.id, userId);
    if (!project) {
      return reply.code(404).send({ error: "Project not found" });
    }

    await fastify.storage.projects.delete(req.params.id, userId);
    fastify.eventBus.emit({ type: "project:changed", projectId: req.params.id, change: "deleted", ownerId: userId });
    return reply.code(200).send({ success: true });
  });

  // Execute one-shot command (worker-side only; nothing on this server calls it).
  //
  // Sync Up/Down was removed, and with it this route's only hub-side caller.
  // The route itself stays: hubs generate `npx vibedeckx@latest connect`
  // (remote-server-routes.ts), so a hub predating the sync removal routinely
  // talks to a newer worker — deleting it here would 404 their Sync buttons.
  // Deliberately absent from reverse-connect-capabilities.ts: that registry
  // tracks routes *this* hub calls, and its test rejects entries without a
  // live call site. Drop this once MIN_WORKER_VERSION passes the sync removal.
  fastify.post<{
    Body: { command: string; cwd: string };
  }>("/api/execute-one-shot", async (req, reply) => {
    const { command, cwd } = req.body;
    if (!command || !cwd) {
      return reply.code(400).send({ error: "command and cwd are required" });
    }

    try {
      const result = await new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve) => {
        exec(command, { cwd, timeout: 30000, maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
          resolve({
            stdout: stdout || '',
            stderr: stderr || '',
            exitCode: error ? (error.code ?? 1) : 0,
          });
        });
      });
      return reply.code(200).send({ success: result.exitCode === 0, ...result });
    } catch {
      return reply.code(500).send({ error: "Command execution failed" });
    }
  });
};

export default fp(routes, { name: "project-routes" });
