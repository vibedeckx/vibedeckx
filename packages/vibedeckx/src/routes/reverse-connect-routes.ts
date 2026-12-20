import type { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import { randomBytes, createHash, verify as cryptoVerify } from "crypto";
import "../server-types.js";
import { createRateLimitedWarn } from "../utils/rate-limited-warn.js";
import { MIN_WORKER_VERSION } from "../constants.js";
import { compareVersionStrings } from "../update-check.js";
import { extractUpgradeReport } from "../worker-upgrade-report.js";
import type { WorkerInstallMode, WorkerUpgradeReport } from "../reverse-connect-types.js";

interface ReportedWorkerVersion {
  version: string;
  capabilities: string[];
  installMode?: WorkerInstallMode;
  upgrade?: WorkerUpgradeReport;
}

function extractReportedVersion(
  frame: { version?: unknown; capabilities?: unknown; installMode?: unknown; upgrade?: unknown },
): ReportedWorkerVersion | undefined {
  if (typeof frame.version !== "string" || frame.version.length === 0) return undefined;
  const capabilities = Array.isArray(frame.capabilities)
    ? frame.capabilities.filter((c): c is string => typeof c === "string")
    : [];
  return { version: frame.version, capabilities, ...extractUpgradeReport(frame) };
}

// How long to wait for the remote to answer the machine-identity challenge
// before falling back to an unauthenticated (legacy) registration.
const MACHINE_HANDSHAKE_TIMEOUT_MS = 5000;

// A worker holding a dead connect token knocks repeatedly and gets closed before
// anything else is logged, so the hub's log showed no trace of hundreds of
// rejections. Log them — but rate-limited per source, so a retry loop can't
// drown the log. Suppressed hits are reported in the next line's count.
const REJECT_LOG_WINDOW_MS = 30_000;
const REJECT_LOG_MAX_KEYS = 500;

const routes: FastifyPluginAsync = async (fastify) => {
  // Per-instance: a second server in the same process (or the next test app)
  // should not inherit another's suppression window.
  const logRejectedUpgrade = createRateLimitedWarn(REJECT_LOG_WINDOW_MS, REJECT_LOG_MAX_KEYS);

  // GET /api/reverse-connect/identity — pre-connect preflight. Resolves which
  // remote record a connect token belongs to so a worker can detect "wrong
  // token for this machine" BEFORE opening the WS: connecting first would
  // kick the legitimate worker (last-writer-wins in registerConnection) and
  // the recovery hook that fires on `online` can plant a server alias.
  // Authenticates itself via the connect-token header — server.ts exempts
  // this exact path from the API-key and Clerk middlewares, mirroring the
  // token-authenticated WS upgrade below. Workers discover the endpoint via
  // the `reverseConnectIdentity` capability flag on public /api/config.
  fastify.get("/api/reverse-connect/identity", async (req, reply) => {
    const token = req.headers["x-vibedeckx-connect-token"];
    if (typeof token !== "string" || token.length === 0) {
      return reply.code(401).send({ error: "Connect token required" });
    }
    const server = await fastify.storage.remoteServers.getByToken(token);
    if (!server) {
      return reply.code(401).send({ error: "Invalid token" });
    }
    // The worker sends the remote it is pinned to. If the token's owner
    // deleted that remote (tombstone with the same owner), say so: the worker
    // then follows the new token instead of blocking with "previously served
    // …". A live pinned remote, another owner, or no tombstone stays silent,
    // so the pin keeps blocking. Only a bare boolean is ever returned.
    const pinned = req.headers["x-vibedeckx-pinned-server-id"];
    if (typeof pinned === "string" && pinned.length > 0 && pinned !== server.id) {
      const remotes = fastify.storage.remoteServers;
      if (!(await remotes.getById(pinned))) {
        const [pinnedOwner, tokenOwner] = await Promise.all([
          remotes.getDeletedOwnerId(pinned),
          remotes.getOwnerId(server.id),
        ]);
        if (pinnedOwner !== undefined && pinnedOwner === tokenOwner) {
          return { serverId: server.id, name: server.name, pinnedServerGone: true };
        }
      }
    }
    return { serverId: server.id, name: server.name };
  });

  // Must be registered after websocket plugin
  fastify.after(() => {
    // GET /api/reverse-connect?token=<token> — WebSocket upgrade for inbound remote nodes
    fastify.get<{ Querystring: { token?: string } }>(
      "/api/reverse-connect",
      { websocket: true },
      async (socket, req) => {
        const token = (req.query as { token?: string }).token;
        if (!token) {
          logRejectedUpgrade(`no-token:${req.ip}`, `[ReverseConnect] Rejected upgrade from ${req.ip}: no connect token`);
          socket.send(JSON.stringify({ error: "Token required" }));
          socket.close(4001, "Token required");
          return;
        }

        const server = await fastify.storage.remoteServers.getByToken(token);
        if (!server) {
          // Never log the token itself — the source address is what identifies
          // the stuck worker, and it's enough to tell "reissue its token".
          logRejectedUpgrade(
            `bad-token:${req.ip}`,
            `[ReverseConnect] Rejected upgrade from ${req.ip}: connect token not recognized — the worker needs a current token`
          );
          socket.send(JSON.stringify({ error: "Invalid token" }));
          socket.close(4001, "Invalid token");
          return;
        }

        console.log(`[ReverseConnect] Inbound connection from remote server: ${server.name} (${server.id})`);

        const ws = socket as unknown as import("ws").default;
        const serverId = server.id;
        const ownerId = (await fastify.storage.remoteServers.getOwnerId(serverId)) ?? "";
        const nonce = randomBytes(32);
        let settled = false;
        // Version stashed from a status frame that arrived while this listener
        // was up. machine_auth is the reliable carrier (the status frame can
        // beat the listener attach above); this is belt-and-suspenders for a
        // worker that reports on status but never completes machine auth.
        let stashedVersion: ReportedWorkerVersion | undefined;

        // Phase 1 of the compat plan: record what the worker reports, warn on
        // old/silent workers, never reject. NULL column = never reported.
        const recordWorkerVersion = async (reported: ReportedWorkerVersion | undefined) => {
          if (!reported) {
            console.log(`[ReverseConnect] Worker ${serverId} reported no version (pre-reporting release)`);
            // Whatever ran under this id before may have been a self-upgrading
            // worker; this one is not, so it must not inherit that eligibility.
            await fastify.storage.remoteServers.updateWorkerUpgradeReport(serverId, {});
            return;
          }
          // Version-transition log: the upgrade-adoption event stream, and the
          // "when did this worker change version" lead when one breaks after
          // upgrading. First report logs as "unreported → x.y.z".
          const before = await fastify.storage.remoteServers.getById(serverId);
          const previous = before?.worker_version;
          await fastify.storage.remoteServers.updateWorkerVersion(serverId, reported.version, reported.capabilities);
          // Replaced wholesale, absent fields cleared: a worker swapped for an
          // older build must not keep the previous one's upgrade state. A
          // worker back up after a rollback ends the user's request here.
          await fastify.workerUpgrades.recordReport(serverId, before, {
            installMode: reported.installMode,
            upgrade: reported.upgrade,
          });
          if (previous !== reported.version) {
            console.log(`[ReverseConnect] Worker ${serverId} version ${previous ?? "unreported"} → ${reported.version}`);
          }
          const cmp = compareVersionStrings(reported.version, MIN_WORKER_VERSION);
          if (cmp !== undefined && cmp < 0) {
            console.warn(
              `[ReverseConnect] Worker ${serverId} runs ${reported.version}, below MIN_WORKER_VERSION ${MIN_WORKER_VERSION} — advise upgrading`
            );
          }
          // The handshake policy (.dev/worker-auto-upgrade-design.md §3.1): sent
          // after the report is stored, since eligibility and the target both
          // depend on it. Ineligible workers (no self-upgrade capability, not a
          // native service) get nothing. Never fatal: a policy that fails to
          // go out must not cost an authenticated worker its tunnel.
          try {
            await fastify.workerUpgrades.sendPolicy(serverId, { force: true });
          } catch (err) {
            console.warn(`[ReverseConnect] Could not send the upgrade policy to ${serverId}:`, err);
          }
        };

        const registerUnauthenticated = async () => {
          if (settled) return;
          settled = true;
          socket.off("message", onChallengeReply);
          // Legacy / no-key remote: register without a machine identity. Recovery
          // falls back to exact server-ID matching with no aliasing (safe).
          fastify.reverseConnectManager.registerConnection(serverId, ws);
          await fastify.storage.remoteServers.updateStatus(serverId, "online");
          await recordWorkerVersion(stashedVersion);
        };

        const timer = setTimeout(() => {
          registerUnauthenticated().catch((err) => {
            console.error(`[ReverseConnect] Failed to register unauthenticated connection for ${serverId}:`, err);
          });
        }, MACHINE_HANDSHAKE_TIMEOUT_MS);

        async function onChallengeReply(data: import("ws").RawData) {
          // Top-level guard: this async handler is registered on a raw ws
          // "message" event (the emitter ignores the returned promise), so a
          // rejection from any awaited storage call below would otherwise
          // become an unhandled rejection and can kill the process.
          try {
            let frame: { type?: string; publicKey?: string; signature?: string; version?: string; capabilities?: string[] };
            try {
              frame = JSON.parse(data.toString());
            } catch {
              return;
            }
            if (frame?.type === "status") {
              stashedVersion = extractReportedVersion(frame) ?? stashedVersion;
              return;
            }
            if (frame?.type !== "machine_auth" || settled) return;
            settled = true;
            clearTimeout(timer);
            socket.off("message", onChallengeReply);

            const publicKey = frame.publicKey;
            const signature = frame.signature;
            if (!publicKey || !signature) {
              logRejectedUpgrade(`malformed-auth:${serverId}`, `[ReverseConnect] Malformed machine auth from ${serverId}`);
              socket.close(4003, "Malformed machine auth");
              return;
            }

            // Prove private-key possession over the fresh nonce *before* touching
            // any machine-identity state — signature validity doesn't depend on
            // ownership, and we don't want to pin/verify against an unproven key.
            let valid = false;
            try {
              valid = cryptoVerify(null, nonce, publicKey, Buffer.from(signature, "base64"));
            } catch {
              valid = false;
            }
            if (!valid) {
              logRejectedUpgrade(`bad-signature:${serverId}`, `[ReverseConnect] Bad machine signature from ${serverId}`);
              socket.close(4003, "Bad machine signature");
              return;
            }

            const fingerprint = createHash("sha256").update(publicKey).digest("hex");
            // Atomic pin-if-absent (TOFU) + ownership verification, in one
            // storage call. Previously this was a get() (cross-tenant guard) then
            // a conditional pin() across two awaited storage calls — two
            // concurrent first-connects for the same fingerprint under two
            // different owners' tokens could both observe "unpinned" before
            // either pin() landed, letting both slip past the ownership guard.
            const { owned, created } = await fastify.storage.machineIdentity.claimOrVerify(fingerprint, publicKey, ownerId);
            if (!owned) {
              console.warn(`[ReverseConnect] Machine ${fingerprint.slice(0, 12)} owner mismatch — rejecting ${serverId}`);
              socket.close(4003, "Machine owner mismatch");
              return;
            }
            if (created) {
              console.log(`[ReverseConnect] Pinned new machine identity ${fingerprint.slice(0, 12)} for ${serverId}`);
            }

            console.log(`[ReverseConnect] Machine auth verified ${fingerprint.slice(0, 12)} for ${serverId}`);
            fastify.reverseConnectManager.registerConnection(serverId, ws, fingerprint);
            await fastify.storage.remoteServers.updateStatus(serverId, "online");
            await recordWorkerVersion(extractReportedVersion(frame) ?? stashedVersion);
          } catch (err) {
            console.error(`[ReverseConnect] Machine challenge handling failed for ${serverId}:`, err);
            try { socket.close(4003, "Machine auth error"); } catch { /* already closed */ }
          }
        }

        socket.on("message", onChallengeReply);
        socket.send(JSON.stringify({ type: "machine_challenge", nonce: nonce.toString("base64") }));
      }
    );
  });
};

export default fp(routes, { name: "reverse-connect-routes" });
