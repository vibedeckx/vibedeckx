import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import os from "node:os";
import type { RemoteServer, CrossRemoteAccess, WorkerUpgradeRequest } from "../storage/types.js";
import { proxyToRemoteAuto, proxyStatus } from "../utils/remote-proxy.js";
import { requireUserFacingUserId as requireAuth } from "./user-facing-auth.js";
import { compareVersionStrings } from "../update-check.js";
import { getLatestWorkerVersion } from "../worker-latest-version.js";
import { isSelfUpgradeEligible } from "../worker-upgrade-dispatcher.js";
import { MIN_WORKER_VERSION } from "../constants.js";
import "../server-types.js";

/**
 * The user-facing shape of a machine. Drops the connect token and the admin
 * side of auto-upgrade: the rollout ring and the raw stored request (the
 * computed target is reported separately).
 */
function sanitizeServer(server: RemoteServer) {
  const { connect_token: _t, upgrade_channel: _c, upgrade_request: _r, ...safe } = server;
  return safe;
}

export type WorkerUpgradeAction = "update" | "retry" | "restart-now";
const UPGRADE_ACTIONS: readonly WorkerUpgradeAction[] = ["update", "retry", "restart-now"];

export type WorkerUpdateStatus = "unreported" | "behind-min" | "behind-latest" | "current";

// Moved to worker-latest-version.ts (shared with the hub's hourly poller);
// re-exported for the existing route tests.
export { primeNpmLatestCacheForTests } from "../worker-latest-version.js";

/**
 * Phase 3 upgrade nudge (docs/server-worker-compat-design.md §2): advisory
 * only — nothing is rejected here. "current" also covers "can't judge"
 * (npm unreachable or unparseable version): no badge is better than a wrong one.
 */
export function workerUpdateStatus(
  workerVersion: string | undefined,
  latest: string | undefined,
): WorkerUpdateStatus {
  if (!workerVersion) return "unreported";
  const vsMin = compareVersionStrings(workerVersion, MIN_WORKER_VERSION);
  if (vsMin !== undefined && vsMin < 0) return "behind-min";
  const vsLatest = latest === undefined ? undefined : compareVersionStrings(workerVersion, latest);
  if (vsLatest !== undefined && vsLatest < 0) return "behind-latest";
  return "current";
}

const CROSS_REMOTE_ACCESS_VALUES: readonly CrossRemoteAccess[] = ["off", "read", "exec"];

const isCrossRemoteAccess = (value: unknown): value is CrossRemoteAccess =>
  typeof value === "string" && (CROSS_REMOTE_ACCESS_VALUES as readonly string[]).includes(value);

const BUILTIN_IMMUTABLE_ERROR =
  "This machine's built-in worker is managed by the server; it can't be removed or have its token changed.";

const routes: FastifyPluginAsync = async (fastify) => {
  // The hub's own built-in worker (builtin-worker.ts) holds this token in a
  // file the hub rewrites on every start; deleting the machine or swapping its
  // token from the UI would only break it until the next restart. Only while
  // that worker is running: a hub that has it off (--no-local-projects)
  // leaves the machine to be connected and managed like any other.
  const isBuiltinServer = (id: string): boolean =>
    (fastify.builtinRemoteServerId ?? null) === id;

  // GET /api/remote-servers — list all (api_key sanitized), each annotated
  // with the worker's upgrade status against MIN_WORKER_VERSION / npm latest.
  fastify.get("/api/remote-servers", async (request, reply) => {
    const userId = requireAuth(request, reply);
    if (userId === null) return;
    const servers = await fastify.storage.remoteServers.getAll(userId);
    const latest = getLatestWorkerVersion();
    const targets = await Promise.all(servers.map((server) => fastify.workerUpgrades.targetFor(server)));
    // Which of the user's projects each machine holds, and where: the Machines
    // page shows them, and a machine that still has any can't be deleted.
    const projects = await fastify.storage.projects.getAll(userId);
    const projectNames = new Map(projects.map((project) => [project.id, project.name]));
    const links = await fastify.storage.projectRemotes.listByProjects(projects.map((project) => project.id));
    return reply.send(servers.map((server, index) => ({
      ...sanitizeServer(server),
      // Auto-upgrade (.dev/worker-auto-upgrade-design.md §7): whether this
      // machine upgrades itself, and to which version its ring would take it
      // now (absent: nothing to push — up to date, unconfirmed, halted, off).
      self_upgrade_supported: isSelfUpgradeEligible(server),
      ...(targets[index]!.kind === "push" ? { upgrade_target_version: targets[index]!.version } : {}),
      builtin: isBuiltinServer(server.id),
      // The built-in worker runs on the hub itself, so the hub's hostname is
      // its real name — "This machine" alone is ambiguous next to other remotes.
      ...(isBuiltinServer(server.id) ? { hostname: os.hostname() } : {}),
      latest_worker_version: latest,
      worker_update_status: workerUpdateStatus(server.worker_version, latest),
      projects: links
        .filter((link) => link.remote_server_id === server.id)
        .map((link) => ({ id: link.project_id, name: projectNames.get(link.project_id), path: link.remote_path })),
    })));
  });

  // POST /api/remote-servers — create (all servers connect inbound via reverse-connect)
  fastify.post("/api/remote-servers", async (request, reply) => {
    const userId = requireAuth(request, reply);
    if (userId === null) return;
    const { name } = request.body as { name: string };
    if (!name)
      return reply.code(400).send({ error: "name is required" });
    const server = await fastify.storage.remoteServers.create({ name }, userId);
    return reply.code(201).send(sanitizeServer(server));
  });

  // PUT /api/remote-servers/:id — update
  fastify.put<{ Params: { id: string } }>(
    "/api/remote-servers/:id",
    async (request, reply) => {
      const userId = requireAuth(request, reply);
      if (userId === null) return;
      const { id } = request.params;
      const { name, crossRemoteAccess, autoUpgrade } = (request.body ?? {}) as {
        name?: string;
        crossRemoteAccess?: string;
        autoUpgrade?: unknown;
      };

      if (crossRemoteAccess !== undefined && !isCrossRemoteAccess(crossRemoteAccess)) {
        return reply.code(400).send({ error: "crossRemoteAccess must be one of: off, read, exec" });
      }
      if (autoUpgrade !== undefined && typeof autoUpgrade !== "boolean") {
        return reply.code(400).send({ error: "autoUpgrade must be a boolean" });
      }

      const before = autoUpgrade !== undefined ? await fastify.storage.remoteServers.getById(id, userId) : undefined;
      const server = await fastify.storage.remoteServers.update(id, {
        name,
        cross_remote_access: crossRemoteAccess,
        auto_upgrade: autoUpgrade,
      }, userId);
      if (!server)
        return reply.code(404).send({ error: "Server not found" });
      // The switch is an input of the machine's policy: re-send it right away.
      if (before && before.auto_upgrade !== server.auto_upgrade) {
        await fastify.workerUpgrades.sendPolicy(id);
      }
      return reply.send(sanitizeServer(server));
    }
  );

  // POST /api/remote-servers/:id/upgrade — the user's explicit upgrade actions
  // (.dev/worker-auto-upgrade-design.md §7). Each one is recorded against the
  // version the machine's ring targets right now and re-sent as its policy:
  //  - update:      upgrade to the target now, even with auto-update off;
  //  - retry:       the same, for a target that rolled back before;
  //  - restart-now: activate the already staged target without waiting for idle.
  // The target is never the caller's choice: a click cannot reach past the
  // ring's confirmation or a halt.
  fastify.post<{ Params: { id: string } }>(
    "/api/remote-servers/:id/upgrade",
    async (request, reply) => {
      const userId = requireAuth(request, reply);
      if (userId === null) return;
      const { id } = request.params;
      const { action } = (request.body ?? {}) as { action?: unknown };
      if (typeof action !== "string" || !(UPGRADE_ACTIONS as readonly string[]).includes(action)) {
        return reply.code(400).send({ error: `action must be one of: ${UPGRADE_ACTIONS.join(", ")}` });
      }
      const server = await fastify.storage.remoteServers.getById(id, userId);
      if (!server) return reply.code(404).send({ error: "Server not found" });
      if (!fastify.reverseConnectManager.isConnected(id)) {
        return reply.code(409).send({
          error: `${server.name} is offline. It can be updated once it is back online.`,
          errorCode: "remote-server-offline",
        });
      }
      if (!isSelfUpgradeEligible(server)) {
        return reply.code(409).send({
          error: `${server.name} can't update itself. Update it on that machine.`,
          errorCode: "self-upgrade-unsupported",
        });
      }
      const target = await fastify.workerUpgrades.targetFor(server);
      if (target.kind !== "push") {
        return reply.code(409).send({
          error: target.reason === "up-to-date"
            ? `${server.name} is up to date.`
            : `No update is available for ${server.name} right now.`,
          errorCode: "no-upgrade-target",
          reason: target.reason,
        });
      }

      const now = Date.now();
      let upgradeRequest: WorkerUpgradeRequest;
      if (action === "restart-now") {
        const state = server.worker_upgrade_state;
        const staged = (state?.state === "staged" || state?.state === "waiting-idle") &&
          state.targetVersion === target.version;
        if (!staged) {
          return reply.code(409).send({
            error: `${server.name} has no update ready to restart into.`,
            errorCode: "upgrade-not-staged",
          });
        }
        // Keep the Update click that started it: with auto-update off, that
        // click is what still allows the upgrade.
        const previous = server.upgrade_request?.targetVersion === target.version ? server.upgrade_request : undefined;
        upgradeRequest = { ...previous, targetVersion: target.version, activateRequestedAt: now };
      } else {
        upgradeRequest = {
          targetVersion: target.version,
          requestedAt: now,
          ...(action === "retry" ? { retry: true } : {}),
        };
      }
      if (!(await fastify.storage.remoteServers.setUpgradeRequest(id, upgradeRequest, userId))) {
        return reply.code(404).send({ error: "Server not found" });
      }
      const sent = await fastify.workerUpgrades.sendPolicy(id);
      return reply.send({ success: true, targetVersion: target.version, delivered: sent === "sent" || sent === "unchanged" });
    }
  );

  // DELETE /api/remote-servers/:id — delete
  //
  // `project_remotes.remote_server_id` references this row without CASCADE
  // (on purpose: unlinking is the guarded operation, see project-remote-
  // routes). A bare delete would trip the foreign key and answer 500, so
  // refuse first with the projects that still link the server.
  // A connected worker is refused too: deleting must not orphan a live one.
  fastify.delete<{ Params: { id: string } }>(
    "/api/remote-servers/:id",
    async (request, reply) => {
      const userId = requireAuth(request, reply);
      if (userId === null) return;
      const { id } = request.params;
      const server = await fastify.storage.remoteServers.getById(id, userId);
      if (!server)
        return reply.code(404).send({ error: "Server not found" });
      if (isBuiltinServer(id))
        return reply.code(409).send({ error: BUILTIN_IMMUTABLE_ERROR });

      const projectIds = await fastify.storage.projectRemotes.listProjectIdsByServer(id);
      if (projectIds.length > 0) {
        const projects = (await Promise.all(projectIds.map((projectId) => fastify.storage.projects.getById(projectId))))
          .map((project, index) => ({ id: projectIds[index], name: project?.name ?? projectIds[index] }));
        return reply.code(409).send({
          error: `${server.name} is still attached to ${projects.length} project${projects.length === 1 ? "" : "s"}: ${projects.map((project) => project.name).join(", ")}. Unlink it from each project first.`,
          errorCode: "remote-server-in-use",
          projects,
        });
      }

      // A live worker would keep running, retrying a dead token forever. Make
      // the user stop it on its machine first; one they can't reach can be cut
      // off with a token revoke, which drops the tunnel and lets this through.
      if (fastify.reverseConnectManager.isConnected(id)) {
        return reply.code(409).send({
          error: `${server.name} is still connected. Stop the worker on that machine first (vibedeckx connect disable), or revoke its connect token to disconnect it.`,
          errorCode: "remote-server-online",
        });
      }

      const deleted = await fastify.storage.remoteServers.delete(id, userId);
      if (!deleted)
        return reply.code(404).send({ error: "Server not found" });
      return reply.send({ success: true });
    }
  );

  // POST /api/remote-servers/:id/test — report reverse-connect status
  fastify.post<{ Params: { id: string } }>(
    "/api/remote-servers/:id/test",
    async (request, reply) => {
      const userId = requireAuth(request, reply);
      if (userId === null) return;
      const { id } = request.params;
      const server = await fastify.storage.remoteServers.getById(id, userId);
      if (!server)
        return reply.code(404).send({ error: "Server not found" });

      const connected = fastify.reverseConnectManager.isConnected(id);
      return reply.send({ success: connected, status: connected ? "online" : "offline" });
    }
  );

  // Ready-to-paste worker commands, with the worker-facing server URL derived
  // from the incoming request:
  //  - installCommand: install as a service that starts at boot and restarts
  //    on crashes (Linux/macOS);
  //  - connectCommand: run in the current terminal only (any OS).
  const commandsFor = (request: FastifyRequest, token: string) => {
    const proto = request.headers["x-forwarded-proto"] || request.protocol || "http";
    const host = request.headers["x-forwarded-host"] || request.headers.host || "localhost";
    const args = `--connect-to ${proto}://${host} --token ${token}`;
    return {
      installCommand: `npx vibedeckx@latest connect install ${args}`,
      connectCommand: `npx vibedeckx@latest connect ${args}`,
    };
  };

  // Shared body of the two connect-token endpoints: resolve the server, run the
  // supplied storage op, answer with the token plus a ready-to-paste command.
  const sendConnectToken = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
    op: (id: string, userId?: string) => Promise<string | undefined>,
    failure: string
  ) => {
    const userId = requireAuth(request, reply);
    if (userId === null) return;
    const { id } = request.params;
    const server = await fastify.storage.remoteServers.getById(id, userId);
    if (!server) return reply.code(404).send({ error: "Server not found" });

    const token = await op(id, userId);
    if (!token) return reply.code(500).send({ error: failure });

    return reply.send({ token, ...commandsFor(request, token) });
  };

  // POST /api/remote-servers/:id/connect-token — read the connect token, minting
  // one on first use. Idempotent: an already-issued token is returned as-is so
  // re-opening the dialog can't strand a connected worker. POST rather than GET
  // because the first call writes, and a GET would put a secret-bearing URL into
  // proxy caches and access logs.
  fastify.post<{ Params: { id: string } }>(
    "/api/remote-servers/:id/connect-token",
    (request, reply) =>
      sendConnectToken(
        request,
        reply,
        (id, userId) => fastify.storage.remoteServers.generateToken(id, userId),
        "Failed to read token"
      )
  );

  // POST /api/remote-servers/:id/connect-token/rotate — mint a replacement,
  // invalidating the old token immediately.
  fastify.post<{ Params: { id: string } }>(
    "/api/remote-servers/:id/connect-token/rotate",
    async (request, reply) => {
      // Auth and ownership first, so the guard can't answer for a server the
      // caller may not see.
      const userId = requireAuth(request, reply);
      if (userId === null) return;
      if (!(await fastify.storage.remoteServers.getById(request.params.id, userId)))
        return reply.code(404).send({ error: "Server not found" });
      if (isBuiltinServer(request.params.id))
        return reply.code(409).send({ error: BUILTIN_IMMUTABLE_ERROR });
      return sendConnectToken(
        request,
        reply,
        (id, userId) => fastify.storage.remoteServers.rotateToken(id, userId),
        "Failed to rotate token"
      );
    }
  );

  // POST /api/remote-servers/:id/browse — browse directories on remote server
  fastify.post<{ Params: { id: string } }>(
    "/api/remote-servers/:id/browse",
    async (request, reply) => {
      const userId = requireAuth(request, reply);
      if (userId === null) return;
      const { id } = request.params;
      const { path: browsePath } = (request.body as { path?: string }) ?? {};
      const server = await fastify.storage.remoteServers.getById(id, userId);
      if (!server)
        return reply.code(404).send({ error: "Server not found" });

      try {
        const queryPath = browsePath ? `?path=${encodeURIComponent(browsePath)}` : "";
        const result = await proxyToRemoteAuto(
          id,
          "GET",
          `/api/browse${queryPath}`,
          undefined,
          { reverseConnectManager: fastify.reverseConnectManager }
        );
        if (result.ok) {
          return reply.send(result.data);
        }
        // The worker answered (e.g. 403 permission denied, 404 not found):
        // forward its status and message. Rewrapping a client error as 502
        // also lets an edge proxy (Cloudflare) swap the JSON for its own HTML
        // error page. Only a request that never got an answer is a 502.
        if (result.status >= 400 && result.status < 500) {
          return reply.code(result.status).send(result.data);
        }
        return reply.code(502).send({
          error: result.status > 0
            ? "Failed to browse remote directory"
            : "The machine is not reachable right now",
          details: result.data,
        });
      } catch (err) {
        return reply.code(502).send({ error: "Failed to browse remote directory" });
      }
    }
  );

  // POST /api/remote-servers/:id/mkdir — create a directory on the remote server
  fastify.post<{ Params: { id: string } }>(
    "/api/remote-servers/:id/mkdir",
    async (request, reply) => {
      const userId = requireAuth(request, reply);
      if (userId === null) return;
      const { id } = request.params;
      const { parentPath, name } =
        (request.body as { parentPath?: string; name?: string }) ?? {};
      const server = await fastify.storage.remoteServers.getById(id, userId);
      if (!server) return reply.code(404).send({ error: "Server not found" });

      try {
        const result = await proxyToRemoteAuto(
          id,
          "POST",
          "/api/mkdir",
          { parentPath, name },
          { reverseConnectManager: fastify.reverseConnectManager }
        );
        return reply.code(proxyStatus(result)).send(result.data);
      } catch (err) {
        return reply.code(502).send({ error: "Failed to create remote directory" });
      }
    }
  );

  // DELETE /api/remote-servers/:id/connect-token — revoke the connect token and
  // drop any live tunnel using it. The next connect-token read mints a fresh one.
  fastify.delete<{ Params: { id: string } }>(
    "/api/remote-servers/:id/connect-token",
    async (request, reply) => {
      const userId = requireAuth(request, reply);
      if (userId === null) return;
      const { id } = request.params;
      const server = await fastify.storage.remoteServers.getById(id, userId);
      if (!server)
        return reply.code(404).send({ error: "Server not found" });
      if (isBuiltinServer(id))
        return reply.code(409).send({ error: BUILTIN_IMMUTABLE_ERROR });

      if (fastify.reverseConnectManager.isConnected(id)) {
        fastify.reverseConnectManager.unregisterConnection(id);
        await fastify.storage.remoteServers.updateStatus(id, "offline");
      }

      const revoked = await fastify.storage.remoteServers.revokeToken(id, userId);
      return reply.send({ success: revoked });
    }
  );
};

export default fp(routes, { name: "remote-server-routes" });
