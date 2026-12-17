import type { Storage } from "./storage/types.js";

/** Header carrying the reverse-connect token on the identity preflight request. */
export const CONNECT_IDENTITY_HEADER = "x-vibedeckx-connect-token";

/**
 * Header carrying the server ID this data-dir is pinned to, so the hub can say
 * whether that remote still exists. Old hubs ignore it.
 */
export const PINNED_SERVER_ID_HEADER = "x-vibedeckx-pinned-server-id";

/**
 * Settings key prefix for the per-hub pinned remote identity. Full key is
 * `reverse_pinned_identity:<canonical hub URL>` so one machine can serve
 * different remotes on different hubs without the pins colliding.
 */
export const PINNED_IDENTITY_SETTING_PREFIX = "reverse_pinned_identity:";

export interface RemoteIdentity {
  serverId: string;
  name: string;
}

/**
 * The hub rejected the token (401) or its remote does not accept inbound
 * connections (403). Retrying with the same token cannot help; a new token or
 * a hub-side change can.
 */
export class PreflightAuthError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "PreflightAuthError";
  }
}

/**
 * The token belongs to a different remote than the one this data-dir is pinned
 * to. Never retried against the hub: only a different token or an explicit
 * re-pin resolves it.
 */
export class PinMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PinMismatchError";
  }
}

/**
 * The hub could not be asked (network error, 5xx). Not "old hub": the caller
 * must retry the check before using the token, never connect unchecked.
 */
export class PreflightUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreflightUnavailableError";
  }
}

export interface PreflightResult {
  /** false = old hub without the identity endpoint; nothing was verified. */
  checked: boolean;
  identity?: RemoteIdentity;
  /** Set when the pin moved off a remote the hub says no longer exists. */
  repinnedFrom?: RemoteIdentity;
}

/**
 * Canonicalize a hub URL so equivalent spellings (`https://HUB.example:443/`,
 * `https://hub.example`) map to the same pin key. URL parsing lowercases the
 * hostname and drops default ports; trailing slashes are stripped while an
 * explicit path prefix is preserved (the WS client appends
 * `/api/reverse-connect` to the same base, so path-mounted hubs stay
 * addressable).
 */
export function canonicalizeHubUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid --connect-to URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`--connect-to must be an http(s) URL, got: ${raw}`);
  }
  const pathname = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${pathname}`;
}

function parsePin(raw: string): Partial<RemoteIdentity> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object") return parsed as Partial<RemoteIdentity>;
  } catch {
    // fall through — treat a corrupt pin as absent so it gets repaired
  }
  return {};
}

/**
 * Pre-connect guard against running the wrong remote's token on this machine.
 * Connecting first and checking afterwards is too late: registering under the
 * wrong server ID kicks the legitimate worker off (last-writer-wins) and the
 * executor-recovery hook that fires on `online` can plant a server alias. So
 * this runs — and must be awaited — before the WS client is even constructed.
 *
 * Flow: capability discovery via the public `/api/config` (old hubs lack the
 * `reverseConnectIdentity` field, or hide config behind API-key auth — both
 * skip the check entirely, preserving status-quo behavior), then resolve the
 * token's identity, then compare against the pin stored in this data-dir's
 * settings. First connect pins atomically via `settings.getOrCreate`, so two
 * concurrent first connects with different tokens can't both pass.
 */
export async function preflightIdentityCheck(opts: {
  connectTo: string;
  token: string;
  settings: Storage["settings"];
  force?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<PreflightResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const hubUrl = canonicalizeHubUrl(opts.connectTo);

  let config: { reverseConnectIdentity?: boolean } | undefined;
  let configRes: Response;
  try {
    configRes = await fetchImpl(`${hubUrl}/api/config`);
  } catch (error) {
    // Unreachable is not "old hub": skipping here would let a token be used
    // unchecked once the hub comes back.
    throw new PreflightUnavailableError(
      `Hub unreachable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // Only two responses mean "this hub predates identity checks": config hidden
  // behind API-key auth (401/403), or readable config without the capability
  // flag. Anything else (429, other statuses, a body that cannot be read or
  // parsed) is transient and must be retried, never treated as "skip".
  if (configRes.status === 401 || configRes.status === 403) return { checked: false };
  if (!configRes.ok) {
    throw new PreflightUnavailableError(`Hub config returned status ${configRes.status}`);
  }
  try {
    config = JSON.parse(await configRes.text()) as { reverseConnectIdentity?: boolean };
  } catch (error) {
    throw new PreflightUnavailableError(
      `Hub config could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (config?.reverseConnectIdentity !== true) return { checked: false };

  // Capability confirmed: from here every failure is a real error, never
  // "maybe an old hub".
  const key = `${PINNED_IDENTITY_SETTING_PREFIX}${hubUrl}`;
  // Tell the hub which remote we are pinned to, so it can report that remote
  // as deleted (deleting a remote and adding it again is a routine fix and
  // must not need `--force`).
  const existingPin = opts.force ? {} : parsePin((await opts.settings.get(key)) ?? "");
  const headers: Record<string, string> = { [CONNECT_IDENTITY_HEADER]: opts.token };
  if (existingPin.serverId) headers[PINNED_SERVER_ID_HEADER] = existingPin.serverId;
  const res = await fetchImpl(`${hubUrl}/api/reverse-connect/identity`, { headers });
  if (res.status === 401) {
    throw new PreflightAuthError("Connect token was rejected by the server (invalid or revoked)", 401);
  }
  if (res.status === 403) {
    throw new PreflightAuthError("This token's remote is not configured for inbound connections", 403);
  }
  if (!res.ok) {
    throw new Error(`Identity preflight failed with status ${res.status}`);
  }
  const body = (await res.json()) as Partial<RemoteIdentity> & { pinnedServerGone?: unknown };
  if (!body || typeof body.serverId !== "string" || body.serverId.length === 0) {
    throw new Error("Malformed identity response from server");
  }
  const identity: RemoteIdentity = { serverId: body.serverId, name: body.name ?? "" };

  const desired = JSON.stringify(identity);

  if (opts.force) {
    await opts.settings.set(key, desired);
    return { checked: true, identity };
  }

  const persisted = await opts.settings.getOrCreate(key, () => desired);
  const pinned = parsePin(persisted);
  if (pinned.serverId && pinned.serverId !== identity.serverId) {
    // The pin guards a live remote's worker from being displaced. When the hub
    // confirms the pinned remote was deleted there is nothing left to guard,
    // so follow the token. Only trust the answer for the ID we actually sent.
    if (body.pinnedServerGone === true && existingPin.serverId === pinned.serverId) {
      await opts.settings.set(key, desired);
      return {
        checked: true,
        identity,
        repinnedFrom: { serverId: pinned.serverId, name: pinned.name ?? "" },
      };
    }
    const pinnedLabel = pinned.name || pinned.serverId;
    const tokenLabel = identity.name || identity.serverId;
    throw new PinMismatchError(
      `This machine previously served remote "${pinnedLabel}" on ${hubUrl}, ` +
        `but the provided token belongs to "${tokenLabel}". ` +
        `If this is intentional, re-pin with \`vibedeckx connect setup --force\` (or re-run with --force).`,
    );
  }
  if (!pinned.serverId || pinned.name !== identity.name) {
    // Repair a corrupt pin, or refresh the stored name after a rename so a
    // future mismatch error names the right remote.
    await opts.settings.set(key, desired);
  }
  return { checked: true, identity };
}
