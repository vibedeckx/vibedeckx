import type { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import { MIN_WORKER_VERSION } from "../constants.js";
import { adminInstanceInfo } from "../admin-instance.js";
import { isOperatorRequest } from "../admin-auth.js";
import { checkVersionPublished, compareVersionStrings } from "../update-check.js";
import { getLatestWorkerVersion } from "../worker-latest-version.js";
import { isSelfUpgradeEligible } from "../worker-upgrade-dispatcher.js";
import { isVersion, readWorkerRollout, readWorkerUpgradeEnv, updateWorkerRollout } from "../worker-upgrade-target.js";
import type { RemoteServer, WorkerRolloutEvent } from "../storage/types.js";
import "../server-types.js";

// Operator control of worker rollouts (.dev/worker-auto-upgrade-design.md
// §3.6): what is pushed to whom, confirming a version for the stable ring,
// halting one, and which machines are canaries. Consumed by the private admin
// console and ops scripts, so responses follow the additive-only /api/admin/*
// contract (admin-instance.ts). The hub never sends alerts itself: ops polls
// the events with `since`.
//
// Machine names appear only for canaries, machines in an event, and the
// machines of one user the operator asks for — never a whole-fleet listing.

const RECENT_EVENTS = 50;
const EVENTS_PAGE = 200;

class RolloutConflict extends Error {}

interface RolloutChange {
  /** null = nothing is confirmed any more. */
  stableVersion?: string | null;
  halt?: string;
  unhalt?: string;
}

/** An exact npm version ("v" prefix tolerated), or undefined. npm drops build metadata, so it can't name one. */
function parseVersion(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const version = raw.trim().replace(/^v/, "");
  return isVersion(version) && !version.includes("+") ? version : undefined;
}

function parseChange(body: unknown): RolloutChange | { error: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { error: "Body must be a JSON object" };
  const raw = body as Record<string, unknown>;
  const unknownKey = Object.keys(raw).find((key) => !["stable_version", "halt", "unhalt"].includes(key));
  if (unknownKey !== undefined) return { error: `Unknown field: ${unknownKey}` };
  const change: RolloutChange = {};
  if (raw.stable_version === null) {
    change.stableVersion = null;
  } else if (raw.stable_version !== undefined) {
    change.stableVersion = parseVersion(raw.stable_version);
    if (!change.stableVersion) return { error: "stable_version must be a version (or null)" };
  }
  for (const key of ["halt", "unhalt"] as const) {
    if (raw[key] === undefined) continue;
    change[key] = parseVersion(raw[key]);
    if (!change[key]) return { error: `${key} must be a version` };
  }
  if (Object.keys(change).length === 0) return { error: "Give stable_version, halt or unhalt" };
  if (change.halt !== undefined && change.halt === change.unhalt) return { error: "halt and unhalt name the same version" };
  return change;
}

const eventJson = (event: WorkerRolloutEvent) => ({
  id: event.seq,
  at: event.createdAt,
  kind: event.kind,
  version: event.version,
  machine_id: event.serverId ?? null,
  machine_name: event.serverName ?? null,
  detail: event.detail ?? null,
});

/** Newest first; versions that don't parse go last. */
function byVersionDesc(a: string, b: string): number {
  const cmp = compareVersionStrings(b, a);
  if (cmp !== undefined) return cmp;
  return Number(isVersion(b)) - Number(isVersion(a)) || a.localeCompare(b);
}

export interface WorkerRolloutRoutesOptions {
  /** Test seam for the npm registry lookup. */
  checkPublished?: (version: string) => Promise<"published" | "missing" | "unknown">;
}

const routes: FastifyPluginAsync<WorkerRolloutRoutesOptions> = async (fastify, opts) => {
  const checkPublished = opts.checkPublished ?? ((version: string) => checkVersionPublished(version));

  const machineJson = async (server: RemoteServer) => {
    const target = await fastify.workerUpgrades.targetFor(server);
    const upgrade = server.worker_upgrade_state;
    return {
      id: server.id,
      name: server.name,
      channel: server.upgrade_channel,
      connected: fastify.reverseConnectManager.isConnected(server.id),
      last_connected_at: server.last_connected_at ?? null,
      version: server.worker_version ?? null,
      install_mode: server.worker_install_mode ?? null,
      /** False: this machine ignores pushes (docker, manual, or a build without self-upgrade). */
      self_upgrade: isSelfUpgradeEligible(server),
      auto_upgrade: server.auto_upgrade,
      upgrade: upgrade
        ? {
            state: upgrade.state,
            target_version: upgrade.targetVersion ?? null,
            error: upgrade.error ?? null,
            bad_versions: upgrade.badVersions ?? [],
          }
        : null,
      /** The version its ring pushes to it now, or why there is none. */
      pushed_version: target.kind === "push" ? target.version : null,
      no_push_reason: target.kind === "none" ? target.reason : null,
    };
  };

  const rolloutJson = async () => {
    const [rollout, servers, rollbackCounts] = await Promise.all([
      readWorkerRollout(fastify.storage),
      fastify.storage.remoteServers.getAll(),
      fastify.storage.workerRollout.rollbackCounts(),
    ]);
    const env = readWorkerUpgradeEnv();

    const versions = new Map<string, {
      version: string; machines: number; connected: number; canary: number; rollbacks: number; rolled_back_machines: number;
    }>();
    const row = (version: string) => {
      let r = versions.get(version);
      if (!r) {
        r = { version, machines: 0, connected: 0, canary: 0, rollbacks: 0, rolled_back_machines: 0 };
        versions.set(version, r);
      }
      return r;
    };
    for (const server of servers) {
      const r = row(server.worker_version ?? "unknown");
      r.machines += 1;
      if (fastify.reverseConnectManager.isConnected(server.id)) r.connected += 1;
      if (server.upgrade_channel === "canary") r.canary += 1;
    }
    for (const count of rollbackCounts) {
      const r = row(count.version);
      r.rollbacks = count.rollbacks;
      r.rolled_back_machines = count.machines;
    }

    return {
      instance: adminInstanceInfo(fastify.uiBuildId),
      generated_at: new Date().toISOString(),
      stable_version: rollout.stableVersion ?? null,
      npm_latest: getLatestWorkerVersion() ?? null,
      min_worker_version: MIN_WORKER_VERSION,
      halted_versions: [...rollout.haltedVersions].sort(byVersionDesc),
      /** Hub environment switches that overrule the rings. */
      upgrades_off: env.upgradesOff,
      override_version: env.overrideVersion ?? null,
      versions: [...versions.values()].sort((a, b) => byVersionDesc(a.version, b.version)),
      canary_machines: await Promise.all(servers.filter((s) => s.upgrade_channel === "canary").map(machineJson)),
    };
  };

  // GET /api/admin/worker-rollout?since=<event id>
  // Events are oldest first. Without `since`: the most recent ones. With it:
  // those after that id, a page at a time — keep passing `next_since` back
  // (0 to start from the beginning) while `events_has_more`.
  fastify.get<{ Querystring: { since?: string } }>("/api/admin/worker-rollout", async (request, reply) => {
    if (!isOperatorRequest(fastify, request)) return reply.code(404).send({ error: "Not found" });
    const { since } = request.query;
    if (since !== undefined && (!/^\d+$/.test(since) || !Number.isSafeInteger(Number(since)))) {
      return reply.code(400).send({ error: "since must be an event id" });
    }
    const afterSeq = since === undefined ? undefined : Number(since);
    const limit = afterSeq === undefined ? RECENT_EVENTS : EVENTS_PAGE;
    const found = await fastify.storage.workerRollout.listEvents({ afterSeq, limit: afterSeq === undefined ? limit : limit + 1 });
    const events = found.slice(0, limit);
    return reply.send({
      ...(await rolloutJson()),
      events: events.map(eventJson),
      events_has_more: found.length > limit,
      next_since: events.at(-1)?.seq ?? afterSeq ?? 0,
    });
  });

  // PUT /api/admin/worker-rollout { stable_version?: string|null, halt?: string, unhalt?: string }
  fastify.put<{ Body: unknown }>("/api/admin/worker-rollout", async (request, reply) => {
    if (!isOperatorRequest(fastify, request)) return reply.code(404).send({ error: "Not found" });
    const change = parseChange(request.body);
    if ("error" in change) return reply.code(400).send({ error: change.error });

    const { stableVersion } = change;
    if (stableVersion) {
      if ((compareVersionStrings(stableVersion, MIN_WORKER_VERSION) ?? -1) < 0) {
        return reply.code(400).send({ error: `${stableVersion} is below MIN_WORKER_VERSION ${MIN_WORKER_VERSION}` });
      }
      const published = await checkPublished(stableVersion);
      if (published === "missing") return reply.code(400).send({ error: `vibedeckx@${stableVersion} is not on npm` });
      if (published === "unknown") {
        return reply.code(502).send({ error: `Could not check vibedeckx@${stableVersion} on npm; nothing was changed` });
      }
    }

    try {
      await updateWorkerRollout(fastify.storage, (current, emit) => {
        const next = { ...current, haltedVersions: [...current.haltedVersions] };
        const { halt, unhalt } = change;
        if (unhalt && next.haltedVersions.includes(unhalt)) {
          next.haltedVersions = next.haltedVersions.filter((v) => v !== unhalt);
          emit({ kind: "unhalt", version: unhalt });
        }
        if (halt && !next.haltedVersions.includes(halt)) {
          next.haltedVersions.push(halt);
          emit({ kind: "halt", version: halt });
        }
        if (stableVersion) {
          // Checked inside the transaction: a canary may have rolled back
          // between the operator opening the dialog and confirming.
          if (next.haltedVersions.includes(stableVersion)) {
            throw new RolloutConflict(`${stableVersion} is halted; unhalt it before confirming it`);
          }
          if (current.stableVersion !== stableVersion) {
            next.stableVersion = stableVersion;
            emit({ kind: "confirm", version: stableVersion, detail: current.stableVersion && `was ${current.stableVersion}` });
          }
        } else if (stableVersion === null && current.stableVersion) {
          delete next.stableVersion;
          emit({ kind: "unconfirm", version: current.stableVersion });
        }
        return next;
      });
    } catch (err) {
      if (err instanceof RolloutConflict) return reply.code(409).send({ error: err.message });
      throw err;
    }
    const policiesSent = await fastify.workerUpgrades.recomputeAndDispatch();
    console.log(`[WorkerUpgrade] Rollout changed by admin: ${JSON.stringify(change)}; sent ${policiesSent} policies`);
    return reply.send({ ...(await rolloutJson()), policies_sent: policiesSent });
  });

  // GET /api/admin/remote-servers?user_id= — one user's machines, to pick a
  // canary from. The user is required on purpose; see the note at the top.
  fastify.get<{ Querystring: { user_id?: string } }>("/api/admin/remote-servers", async (request, reply) => {
    if (!isOperatorRequest(fastify, request)) return reply.code(404).send({ error: "Not found" });
    const userId = request.query.user_id;
    if (typeof userId !== "string" || userId === "") return reply.code(400).send({ error: "user_id is required" });
    const servers = await fastify.storage.remoteServers.getAll(userId);
    return reply.send({
      instance: adminInstanceInfo(fastify.uiBuildId),
      machines: await Promise.all(servers.map(machineJson)),
    });
  });

  // PUT /api/admin/remote-servers/:id/upgrade-channel { channel: "canary" | "stable" }
  fastify.put<{ Params: { id: string }; Body: { channel?: unknown } | null }>(
    "/api/admin/remote-servers/:id/upgrade-channel",
    async (request, reply) => {
      if (!isOperatorRequest(fastify, request)) return reply.code(404).send({ error: "Not found" });
      const channel = request.body?.channel;
      if (channel !== "canary" && channel !== "stable") {
        return reply.code(400).send({ error: 'channel must be "canary" or "stable"' });
      }
      const { id } = request.params;
      const updated = await fastify.storage.remoteServers.setUpgradeChannel(id, channel);
      const server = updated ? await fastify.storage.remoteServers.getById(id) : undefined;
      if (!server) return reply.code(404).send({ error: "No such machine" });
      console.log(`[WorkerUpgrade] ${id} moved to the ${channel} ring by admin`);
      try {
        await fastify.workerUpgrades.sendPolicy(id);
      } catch (err) {
        // The ring is stored; the machine gets its policy at the next handshake.
        console.warn(`[WorkerUpgrade] Policy dispatch to ${id} failed:`, err);
      }
      return reply.send({ instance: adminInstanceInfo(fastify.uiBuildId), machine: await machineJson(server) });
    },
  );
};

export default fp(routes, { name: "worker-rollout-routes" });
