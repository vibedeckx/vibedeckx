import type { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import { MIN_WORKER_VERSION, WORKER_VERSION_REPORTING_SINCE } from "../constants.js";
import { compareVersionStrings } from "../update-check.js";
import { getWorkspaceBindingReadMetrics } from "../workspace-binding-metrics.js";
import { collectMemoryStats } from "../memory-stats.js";
import { adminInstanceInfo } from "../admin-instance.js";
import "../server-types.js";

// Operator-only fleet aggregates (docs/server-worker-compat-design.md §2
// Phase 3): version distribution, deploy blast radius, upgrade adoption.
// Deliberately NOT a user-facing API — it spans tenants. The fleet stats are
// aggregate-only (no server names, no user ids); /api/admin/online-users is the
// one exception, since naming who is online is its whole purpose — still no
// server names, project names or session ids. Every response carries an
// `instance` block (admin-instance.ts) for the multi-hub operator console.

// Empty means unset, matching server.ts's gate — see the note there.
const API_KEY = process.env.VIBEDECKX_API_KEY || undefined;

const STALE_WORKER_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;
// Phase 4 exit criteria (§2): enforcement may start only once unknown-version
// workers are a sliver of the connected fleet AND a full deprecation window
// has passed since workers could report at all.
const PHASE4_UNKNOWN_SHARE_MAX = 0.05;
const PHASE4_DEPRECATION_DAYS = 60;

/** SQLite datetime('now') → epoch ms ("YYYY-MM-DD HH:MM:SS", UTC). */
function parseDbTimestamp(ts: string | undefined): number | undefined {
  if (!ts) return undefined;
  const ms = Date.parse(ts.replace(" ", "T") + "Z");
  return Number.isNaN(ms) ? undefined : ms;
}

function countByVersion(versions: Array<string | undefined>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const version of versions) {
    const key = version ?? "unknown";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function oldestVersion(versions: string[]): string | undefined {
  let oldest: string | undefined;
  for (const version of versions) {
    if (oldest === undefined) {
      oldest = version;
      continue;
    }
    const cmp = compareVersionStrings(version, oldest);
    if (cmp !== undefined && cmp < 0) oldest = version;
  }
  return oldest;
}

const routes: FastifyPluginAsync = async (fastify) => {
  const isOperatorRequest = (request: { headers: Record<string, unknown> }) => {
    const apiKeyHeader = request.headers["x-vibedeckx-api-key"];
    return (API_KEY !== undefined && apiKeyHeader !== undefined)
      || (!fastify.authEnabled && API_KEY === undefined);
  };

  fastify.get("/api/admin/workspace-binding-read-stats", async (request, reply) => {
    if (!isOperatorRequest(request)) return reply.code(404).send({ error: "Not found" });
    return reply.send({
      instance: adminInstanceInfo(fastify.uiBuildId),
      process_started_at: process.uptime() > 0 ? Date.now() - Math.floor(process.uptime() * 1000) : Date.now(),
      reads: getWorkspaceBindingReadMetrics(),
      database: await fastify.storage.workspaceBindingMigration.diagnose(),
    });
  });

  // GET /api/admin/memory-stats — point read of the hub's in-memory footprint.
  // Same operator gate and same aggregate-only rule as the version stats: it
  // spans tenants, so it reports counts and byte totals and never a session id.
  fastify.get("/api/admin/memory-stats", async (request, reply) => {
    if (!isOperatorRequest(request)) return reply.code(404).send({ error: "Not found" });
    return reply.send({
      instance: adminInstanceInfo(fastify.uiBuildId),
      ...collectMemoryStats({
        remotePatchCache: fastify.remotePatchCache,
        processManager: fastify.processManager,
        sessionHydration: fastify.agentSessionManager,
      }),
    });
  });

  // GET /api/admin/online-users — who is on this instance right now: open
  // `/api/events` SSE connections (≈ open browser tabs) and connected workers,
  // per user. Users with neither are absent. Point-in-time, this instance only.
  fastify.get("/api/admin/online-users", async (request, reply) => {
    if (!isOperatorRequest(request)) return reply.code(404).send({ error: "Not found" });

    const sse = fastify.hasDecorator("eventFanout")
      ? fastify.eventFanout.connectionStats()
      : { users: [], trustedConnections: 0 };

    const workersByUser = new Map<string, number>();
    let unownedWorkers = 0;
    const connectedIds = fastify.reverseConnectManager.connectedServerIds()
      .filter((id) => fastify.reverseConnectManager.isConnected(id));
    const owners = await Promise.all(connectedIds.map((id) => fastify.storage.remoteServers.getOwnerId(id)));
    for (const owner of owners) {
      if (!owner) unownedWorkers += 1;
      else workersByUser.set(owner, (workersByUser.get(owner) ?? 0) + 1);
    }

    const rows = new Map<string, {
      user_id: string;
      sse_connections: number;
      sse_connected_since: string | null;
      connected_workers: number;
    }>();
    const row = (userId: string) => {
      let r = rows.get(userId);
      if (!r) {
        r = { user_id: userId, sse_connections: 0, sse_connected_since: null, connected_workers: 0 };
        rows.set(userId, r);
      }
      return r;
    };
    for (const u of sse.users) {
      const r = row(u.userId);
      r.sse_connections = u.connections;
      r.sse_connected_since = new Date(u.connectedSince).toISOString();
    }
    for (const [userId, count] of workersByUser) row(userId).connected_workers = count;

    const users = [...rows.values()].sort((a, b) =>
      b.sse_connections - a.sse_connections
      || b.connected_workers - a.connected_workers
      || a.user_id.localeCompare(b.user_id));

    return reply.send({
      instance: adminInstanceInfo(fastify.uiBuildId),
      generated_at: new Date().toISOString(),
      online_users: users.filter((u) => u.sse_connections > 0).length,
      sse_connections: users.reduce((n, u) => n + u.sse_connections, 0),
      // Solo/no-auth connections carry no user id.
      trusted_sse_connections: sse.trustedConnections,
      connected_workers: connectedIds.length,
      unowned_connected_workers: unownedWorkers,
      users,
    });
  });

  // GET /api/admin/worker-version-stats — operator gate, then aggregates.
  fastify.get("/api/admin/worker-version-stats", async (request, reply) => {
    // Operator = holder of the server-side API key (the middleware has already
    // rejected any non-matching header by this point), or the solo no-auth
    // deployment where the only user IS the operator. Clerk tenants never
    // qualify; 404 rather than 403 so the endpoint's existence isn't leaked.
    if (!isOperatorRequest(request)) return reply.code(404).send({ error: "Not found" });

    const now = Date.now();
    const servers = await fastify.storage.remoteServers.getAll();
    const connected = servers.filter((server) =>
      fastify.reverseConnectManager.isConnected(server.id));
    const everActive = servers.filter((server) => server.last_connected_at !== undefined);

    const connectedVersions = connected.map((server) => server.worker_version);
    const unknownConnected = connectedVersions.filter((v) => v === undefined).length;
    const unknownShareConnected =
      connected.length > 0 ? unknownConnected / connected.length : null;
    const daysSinceReporting = Math.floor(
      (now - Date.parse(WORKER_VERSION_REPORTING_SINCE)) / (24 * 60 * 60 * 1000));

    return reply.send({
      instance: adminInstanceInfo(fastify.uiBuildId),
      min_worker_version: MIN_WORKER_VERSION,
      reporting_since: WORKER_VERSION_REPORTING_SINCE,
      workers_total: servers.length,
      connected_workers: connected.length,
      // Two lenses on the distribution: _all accumulates dead rows forever
      // (abandoned trials), _connected is the one Phase 4 decisions use.
      versions_all: countByVersion(servers.map((server) => server.worker_version)),
      versions_connected: countByVersion(connectedVersions),
      oldest_connected_version: oldestVersion(
        connectedVersions.filter((v): v is string => v !== undefined)) ?? null,
      // Deploy blast radius: how many live tunnels a restart would sever, and
      // how many of those are mid-turn (the actual user harm — idle sessions
      // recover on reconnect).
      active_remote_sessions: fastify.remoteSessionMap.size,
      active_turns: await fastify.storage.searchCache.countRunningRemoteSessions(),
      // Upgrade-failure tripwire: workers that were active once but have been
      // offline > 7 days — the classic "daemon didn't come back" signature.
      stale_workers_7d: everActive.filter((server) => {
        if (fastify.reverseConnectManager.isConnected(server.id)) return false;
        const lastSeen = parseDbTimestamp(server.last_connected_at);
        return lastSeen !== undefined && now - lastSeen > STALE_WORKER_THRESHOLD_MS;
      }).length,
      phase4_ready: {
        unknown_share_connected: unknownShareConnected,
        unknown_share_max: PHASE4_UNKNOWN_SHARE_MAX,
        days_since_reporting_release: daysSinceReporting,
        deprecation_days: PHASE4_DEPRECATION_DAYS,
        verdict:
          unknownShareConnected !== null &&
          unknownShareConnected < PHASE4_UNKNOWN_SHARE_MAX &&
          daysSinceReporting >= PHASE4_DEPRECATION_DAYS,
      },
    });
  });
};

export default fp(routes, { name: "worker-stats-routes" });
