/**
 * Frame types for the reverse connect WebSocket control channel protocol.
 *
 * The control channel carries multiplexed HTTP request/response pairs and
 * WebSocket sub-channels between the server and remote nodes.
 */

// ---------------------------------------------------------------------------
// Server → Remote frames
// ---------------------------------------------------------------------------

export interface HttpRequestFrame {
  type: "http_request";
  requestId: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
  /**
   * Encoding of `body`. Omitted means `body` is the raw text payload; "base64"
   * means `body` is base64-encoded raw bytes (a binary upload the preview proxy
   * forwards to a dev server). Additive: a worker that predates it reads the
   * string as text, which only matters for the preview proxy, and that is
   * capability-gated (`passthrough:preview-proxy`).
   */
  encoding?: "base64";
  /** When set, request targets localhost:{port} directly instead of the Fastify server */
  port?: number;
}

export interface WsOpenFrame {
  type: "ws_open";
  channelId: string;
  path: string;
  query?: string;
  /**
   * When set, the worker opens the local WebSocket against localhost:{port}
   * (a dev server's HMR endpoint) instead of its own Fastify server. Additive;
   * ignored by workers that predate it, so callers gate on
   * `passthrough:preview-proxy`.
   */
  port?: number;
  /** `Sec-WebSocket-Protocol` to offer the local server (Vite's HMR insists on "vite-hmr"). */
  protocols?: string;
}

export interface PingFrame {
  type: "ping";
  ts: number;
}

/**
 * Sent by the server right after token validation to challenge the remote to
 * prove it holds the stable machine private key. The remote must respond with
 * a MachineAuthFrame whose signature covers this nonce.
 */
export interface MachineChallengeFrame {
  type: "machine_challenge";
  /** base64-encoded random nonce, fresh per connection (anti-replay). */
  nonce: string;
}

/**
 * Desired upgrade state for a self-upgrading worker
 * (.dev/worker-auto-upgrade-design.md §3.1). The hub sends it once after the
 * handshake and again whenever any input changes — the target version, the
 * machine's auto-update switch, a user action, its rollout ring — and only to
 * workers that report the `self-upgrade:v1` capability and run as a native
 * service. The worker reconciles against the latest one it received; an older
 * frame is superseded, never queued. Additive: older workers ignore it.
 */
export interface UpgradePolicyFrame {
  type: "upgrade_policy";
  /**
   * The version this machine should run. Absent when nothing is to be pushed
   * (upgrades switched off, the ring has no confirmed version, the version is
   * halted, or the worker is already at or past it): a worker preparing an
   * upgrade to some other version abandons it.
   */
  targetVersion?: string;
  /** May the worker upgrade to `targetVersion` now: auto-update on, or the user asked. */
  allowed: boolean;
  /** When the user clicked Update / Retry for `targetVersion`. A new value means "upgrade now". */
  requestedAt?: number;
  /** The user asked to retry `targetVersion` although it rolled back before: forget it was bad. */
  retry?: boolean;
  /**
   * When the user clicked Restart now: activate a build of `targetVersion`
   * that is already staged without waiting for the machine to go idle.
   */
  activateRequestedAt?: number;
}

// ---------------------------------------------------------------------------
// Remote → Server frames
// ---------------------------------------------------------------------------

export type WorkerInstallMode = "native-service" | "docker" | "manual";

export type WorkerUpgradeStateName =
  | "idle"
  | "staging"
  | "staged"
  | "waiting-idle"
  | "activating"
  | "failed"
  | "rolled-back";

/** Where a self-upgrading worker is in its upgrade (§3.2). */
export interface WorkerUpgradeReport {
  state: WorkerUpgradeStateName;
  /** The version being prepared, waited on, or that failed / was rolled back from. */
  targetVersion?: string;
  error?: string;
  /** Versions this worker rolled back from; it will not upgrade to them on its own again. */
  badVersions?: string[];
  /**
   * With "rolled-back": when that rollback happened (unix seconds). Tells a
   * new rollback from the same version apart from a repeated report of an old
   * one. Additive: absent on builds that predate it.
   */
  rolledBackAt?: number;
  /** The worker's log file on its own machine (its data dir decides where). */
  logPath?: string;
}

export interface HttpResponseFrame {
  type: "http_response";
  requestId: string;
  status: number;
  headers: Record<string, string>;
  body?: string;
  /**
   * Encoding of `body`. Omitted/"utf8" means `body` is the raw text payload
   * (the default for JSON API responses). "base64" means `body` is the
   * base64-encoded raw bytes — used to carry binary responses (e.g. image
   * file-download) through the JSON control channel without corruption.
   */
  encoding?: "base64";
  /**
   * Each `Set-Cookie` header on its own. `headers` is a flat string map, so
   * several cookies would otherwise be folded into one comma-joined value the
   * browser cannot parse. Set by the `port` branch (preview proxy); additive.
   */
  setCookies?: string[];
}

export interface PongFrame {
  type: "pong";
  ts: number;
}

export interface StatusFrame {
  type: "status";
  ready: boolean;
  /** Worker package version. Absent on workers older than the reporting rollout. */
  version?: string;
  /** Worker capability keys (see reverse-connect-capabilities.ts). Absent on older workers. */
  capabilities?: string[];
  /** How the worker was installed. Absent on workers older than the upgrade rollout. */
  installMode?: WorkerInstallMode;
  /** Upgrade progress. Absent on workers older than the upgrade rollout. */
  upgrade?: WorkerUpgradeReport;
}

/**
 * Remote's response to a MachineChallengeFrame. Carries the remote's stable
 * public key (used to identify the machine across remote_servers.id changes)
 * and an Ed25519 signature over the challenge nonce proving private-key
 * possession.
 */
export interface MachineAuthFrame {
  type: "machine_auth";
  /** SPKI PEM of the remote's stable machine public key. */
  publicKey: string;
  /** base64-encoded Ed25519 signature over the challenge nonce. */
  signature: string;
  /**
   * Worker version/capabilities, duplicated from StatusFrame: the status frame
   * is sent at socket open and can arrive before the hub's handshake listener
   * is attached (the upgrade handler awaits storage calls first), so machine_auth
   * — parsed synchronously by that listener — is the reliable carrier.
   */
  version?: string;
  capabilities?: string[];
  installMode?: WorkerInstallMode;
  upgrade?: WorkerUpgradeReport;
}

// ---------------------------------------------------------------------------
// Bidirectional frames
// ---------------------------------------------------------------------------

export interface WsDataFrame {
  type: "ws_data";
  channelId: string;
  data: string;
}

export interface WsCloseFrame {
  type: "ws_close";
  channelId: string;
  code?: number;
  reason?: string;
}

// ---------------------------------------------------------------------------
// Union types
// ---------------------------------------------------------------------------

export type ServerToRemoteFrame =
  | HttpRequestFrame
  | WsOpenFrame
  | WsDataFrame
  | WsCloseFrame
  | PingFrame
  | MachineChallengeFrame
  | UpgradePolicyFrame;

export type RemoteToServerFrame =
  | HttpResponseFrame
  | WsDataFrame
  | WsCloseFrame
  | PongFrame
  | StatusFrame
  | MachineAuthFrame;

export type ControlFrame = ServerToRemoteFrame | RemoteToServerFrame;
