import { appendTargetFailures, type RetainedBranch, type WorkspaceMachineCheck, type WorkspaceMachineState, type WorkspaceTargetState, type WorktreeTargetOutcome } from "@/lib/worktree-target-results";
import type { LoopPresetMeta } from "@/lib/loop-presets";

// ============ Auth Token Management ============
// `_authToken` is a warm cache of the last-known Clerk session JWT. It exists so
// that synchronous callers (WebSocket/SSE URL builders) can read a token without
// awaiting. The source of truth, however, is `_tokenGetter` — Clerk's
// `getToken()` — which returns a guaranteed-valid token (refreshing in the
// background only when the cached JWT is near/after expiry). Always prefer
// `getFreshToken()` over the bare cache for anything that can await.
let _authToken: string | null = null;
// Client-clock time `_authToken` was received from the getter (0 = set from
// outside, unknown). Lets token age be judged without comparing the client
// clock to the issuer's — see cachedTokenUsable.
let _authTokenReceivedAt = 0;

function cacheToken(token: string | null) {
  if (token !== _authToken) _authTokenReceivedAt = token ? Date.now() : 0;
  _authToken = token;
}
let _tokenGetter:
  | ((opts?: { skipCache?: boolean }) => Promise<string | null>)
  | null = null;

export function setAuthToken(token: string | null) {
  _authToken = token;
  _authTokenReceivedAt = 0;
}

export function getAuthToken(): string | null {
  return _authToken;
}

// Registered once by the auth wrapper with Clerk's `getToken`. Passing `null`
// (on sign-out) makes `getFreshToken()` fall back to the bare cache.
export function setTokenGetter(
  fn: ((opts?: { skipCache?: boolean }) => Promise<string | null>) | null
) {
  _tokenGetter = fn;
  _tokenGeneration++;
  _mintInFlight = null;
}

// Bumped on every setTokenGetter(). A mint that started under an earlier getter
// (previous account, or pre-sign-out) must not write its result into the cache
// after the swap: sign-out runs `setTokenGetter(null); setAuthToken(null)`, and a
// late-resolving mint would otherwise put the old user's JWT straight back.
let _tokenGeneration = 0;

// Single-flight guard for forced network mints. On a cold page load `_authToken`
// is null, so every concurrent `getFreshToken()` caller (the warm-up plus the
// first wave of API fetches and WS/SSE connects — 20+ in parallel) decides
// `skipCache: true` before the first mint has landed. `skipCache` bypasses
// Clerk's own in-flight dedup, so without this each caller sent its own
// `POST /v1/client/sessions/:id/tokens` — one token storm per refresh. Callers
// that arrive while a mint is in flight await that same promise instead: the
// token it yields is just as fresh as one they would mint themselves.
let _mintInFlight: Promise<string | null> | null = null;
let _mintStartedAt = 0;
// Mints are numbered so one that resolves late (after a newer mint already
// landed) cannot overwrite the newer token in the cache.
let _mintSeq = 0;
let _cachedMintSeq = 0;

// How long a caller waits on a network mint. On a stalled network Clerk's
// request can hang far longer; past this the caller falls back to the cache,
// and the hung mint stops being joined — the next forced call starts a new one
// instead of waiting on a request that may never finish.
const MINT_WAIT_MS = 5000;

// Decode a JWT's `exp` and decide whether it is at/near expiry. The WS/SSE URL
// builders read the warm `_authToken` cache synchronously, so a stale value here
// becomes a token the server rejects ("Invalid authentication token"). Returns
// true for anything we can't vouch for (missing/unparseable token), so the caller
// forces a refresh instead of risking a dead JWT.
function tokenExpiringSoon(token: string | null, withinSeconds = 10): boolean {
  if (!token) return true;
  try {
    const payload = token.split(".")[1];
    if (!payload) return true;
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const { exp } = JSON.parse(json) as { exp?: number };
    if (typeof exp !== "number") return false; // no exp claim — assume long-lived
    return exp * 1000 - Date.now() < withinSeconds * 1000;
  } catch {
    return false; // unparseable — let Clerk's own cache logic decide
  }
}

// `exp - iat` in seconds: the issued lifetime, measured on the issuer's clock.
function tokenLifetimeSeconds(token: string): number | null {
  try {
    const payload = token.split(".")[1];
    if (!payload) return null;
    const { exp, iat } = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as { exp?: number; iat?: number };
    return typeof exp === "number" && typeof iat === "number" ? exp - iat : null;
  } catch {
    return null;
  }
}

// Whether the cached token still has more than `marginSeconds` of life. The
// `exp` check alone trusts the client clock: on a device running a minute
// ahead even a just-minted JWT reads as expired. So a token that fails it is
// still trusted while we have held it for less than its issued lifetime —
// both sides of that comparison are clock-skew-free.
function cachedTokenUsable(marginSeconds: number): boolean {
  if (!_authToken) return false;
  if (!tokenExpiringSoon(_authToken, marginSeconds)) return true;
  const lifetime = tokenLifetimeSeconds(_authToken);
  if (lifetime === null || _authTokenReceivedAt === 0) return false;
  return Date.now() - _authTokenReceivedAt < (lifetime - marginSeconds) * 1000;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("token mint timed out")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// Returns a guaranteed-valid token. When the cached JWT is comfortably valid this
// hits Clerk's in-memory cache with zero network cost; when it is at/near expiry
// we force a network mint so the warm cache the synchronous WS/SSE readers see is
// never an already-expired token. Clerk's own getToken() refresh threshold can lag
// the server's hard-expiry check, which left the cache holding a dead JWT across a
// reconnect storm (e.g. after a server restart) — hence the explicit exp check
// here rather than trusting getToken()'s default caching. Pass `{ skipCache: true }`
// to force a refresh unconditionally (401 retry, reconnect-after-close).
export async function getFreshToken(opts?: {
  skipCache?: boolean;
}): Promise<string | null> {
  if (_tokenGetter) {
    try {
      const skipCache = opts?.skipCache ?? tokenExpiringSoon(_authToken);
      const generation = _tokenGeneration;
      let token: string | null;
      if (!skipCache) {
        token = await _tokenGetter({ skipCache: false });
        if (generation === _tokenGeneration) cacheToken(token);
        return token;
      }
      if (!_mintInFlight || Date.now() - _mintStartedAt >= MINT_WAIT_MS) {
        const getter = _tokenGetter;
        const seq = ++_mintSeq;
        // The chain writes the cache itself, *before* the guard is cleared:
        // if the guard were dropped first, a caller landing in the microtask gap
        // before the waiters resume would see "cold cache, nothing in flight"
        // and start a second mint.
        const mint = getter({ skipCache: true })
          .then((t) => {
            if (generation === _tokenGeneration && seq > _cachedMintSeq) {
              _cachedMintSeq = seq;
              cacheToken(t);
            }
            return t;
          })
          .finally(() => {
            if (_mintInFlight === mint) _mintInFlight = null;
          });
        _mintInFlight = mint;
        _mintStartedAt = Date.now();
      }
      return await withTimeout(_mintInFlight, MINT_WAIT_MS);
    } catch {
      // Transient getToken() failure or stall. The last-known token only helps
      // while it still has real life left — handing back an already-expired JWT
      // just earns an "Invalid token" rejection and a reconnect loop.
      return cachedTokenUsable(5) ? _authToken : null;
    }
  }
  return _authToken;
}

// WS upgrades carry the cached token in their URL. After a mint that failed or
// stalled (flaky network), that cache can hold an already-expired JWT, and a
// socket opened with it can only be answered "Invalid authentication token".
// Stream openers check this first and retry later instead. No getter (auth
// disabled, or signed out) → true: there is no better token to wait for.
export function hasUsableStreamToken(): boolean {
  if (!_tokenGetter) return true;
  return cachedTokenUsable(2);
}

// The server's WS auth rejections (ws-authz.ts). They mean "this token was not
// accepted", which after a network blip is a transient state, not something to
// show the user verbatim.
export function isStreamAuthError(error: unknown): boolean {
  return error === "Invalid authentication token" || error === "Authentication required";
}

// Shown only once freshly minted tokens keep being rejected, i.e. the cause is
// not the network: usually a skewed device clock, or a sign-in that has ended.
export const STREAM_AUTH_FAILED_MESSAGE =
  "Couldn't verify your sign-in. Check that this device's clock is correct, or refresh the page.";

// Consecutive rejections of freshly minted tokens before the stream gives up
// treating them as transient and surfaces STREAM_AUTH_FAILED_MESSAGE.
export const STREAM_AUTH_REJECTS_BEFORE_ERROR = 3;

// Build Authorization headers with a freshly-validated token. Use for fetch
// calls that don't go through `authFetch` (e.g. the session hooks that build
// their own requests).
export async function getAuthHeaders(
  contentType?: string
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {};
  if (contentType) headers["Content-Type"] = contentType;
  const token = await getFreshToken();
  if (token) headers["Authorization"] = `Bearer ${token}`;
  return headers;
}

// ============ App Config ============
export interface AppConfig {
  authEnabled: boolean;
  clerkPublishableKey?: string;
  // Ephemeral / network-only — NEVER persisted (see persistConfig). Drives the
  // header Discord button; unsetting the server env var must reliably hide it.
  discordInviteUrl?: string;
  /**
   * Whether the composer offers "Remote access". False (or absent, on an
   * older server) when the cross-remote gateway cannot mint a token at all —
   * no public URL, or solo/no-auth mode — so the entry stays hidden rather
   * than granting something nothing will honour.
   */
  crossRemoteSessionGrants?: boolean;
  /**
   * Whether the server serves preview links (a `--preview-host` is set). False
   * or absent: the Preview tab explains how to enable them instead.
   */
  previewLinks?: boolean;
}

// ============ Preview links ============

/** One `<slug>.<preview-host>` origin serving `localhost:<port>` of a machine. */
export interface PreviewLink {
  slug: string;
  /** The machine's remote server id. */
  targetId: string;
  targetName: string;
  port: number;
  url: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface PreviewOpenResult {
  link: PreviewLink;
  /** One-time sign-in URL: open this (top-level), it sets the preview cookie and lands on the page. */
  authUrl: string;
}

export class PreviewLinkError extends Error {
  constructor(message: string, readonly errorCode?: string) {
    super(message);
    this.name = "PreviewLinkError";
  }
}

let _cachedConfig: AppConfig | null = null;
let _configInFlight: Promise<AppConfig> | null = null;

// Persist the app config (public, non-sensitive: an authEnabled flag plus the
// public Clerk publishable key) so a refresh can mount the auth provider on the
// first render instead of blocking it on the /api/config round-trip. The value
// is always revalidated against the server in the background — see getConfig.
const CONFIG_STORAGE_KEY = "vibedeckx:app-config";

// discordInviteUrl is network-only: it must never live in the synchronously-read
// persisted cache, so a removed env var can't leave a stale button and a stale
// invite can never resurrect from cache. Stripped on BOTH the write and the read
// path so the guarantee holds no matter how a value entered storage.
function withoutEphemeralFields(config: AppConfig): AppConfig {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { discordInviteUrl: _drop, ...rest } = config;
  return rest;
}

function persistConfig(config: AppConfig): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(withoutEphemeralFields(config)));
  } catch {
    // ignore storage failures (private mode / quota) — we still have it in memory
  }
}

// Synchronously read a previously persisted config. Returns null on the first
// ever visit (no cache yet), in which case callers fall back to the network.
export function getPersistedConfig(): AppConfig | null {
  if (_cachedConfig) return _cachedConfig;
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(CONFIG_STORAGE_KEY);
    if (!raw) return null;
    // Strip again on read: a cache written by an older build (or otherwise
    // seeded) may still carry discordInviteUrl — it must not surface here.
    _cachedConfig = withoutEphemeralFields(JSON.parse(raw) as AppConfig);
    return _cachedConfig;
  } catch {
    return null;
  }
}

// 检查是否是本地开发模式（Next.js dev server 在 3000 端口）
function isLocalDevMode(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  // 只有在 localhost:3000 时才是本地开发模式
  return window.location.hostname === "localhost" && window.location.port === "3000";
}

// 获取 API 基础地址
function getApiBase(): string {
  if (typeof window === "undefined") {
    return "";
  }
  // 本地开发模式：前端在 3000，后端在 5173
  if (isLocalDevMode()) {
    return "http://localhost:5173";
  }
  // 生产模式或通过 tunnel 访问：使用相对路径
  return "";
}

// Authenticated fetch: attaches a freshly-validated Clerk token and, if the
// server still rejects it as expired (a token that lapsed in the brief window
// between cache-hit and the server's clock check), force-refreshes once and
// retries. The retry is safe even for POSTs: the backend's auth preHandler
// rejects expired tokens before the route runs, so the first attempt never
// reached the handler.
export async function authFetch(
  url: string,
  init?: RequestInit
): Promise<Response> {
  const send = async (skipCache: boolean): Promise<Response> => {
    const headers = new Headers(init?.headers);
    if (!headers.has("Authorization")) {
      const token = await getFreshToken(skipCache ? { skipCache: true } : undefined);
      if (token) headers.set("Authorization", `Bearer ${token}`);
    }
    return fetch(url, { ...init, headers });
  };

  const res = await send(false);
  if (res.status === 401 && _tokenGetter && !new Headers(init?.headers).has("Authorization")) {
    return send(true);
  }
  return res;
}

// Builds a WebSocket URL with the auth token in the query string (WS can't send
// Authorization headers). Pass an explicit `token` (from `await getFreshToken()`)
// to guarantee freshness; omit it to fall back to the warm cache.
/**
 * Pulls a human-readable message out of a failed response. The body is not
 * guaranteed to be our JSON: an edge proxy (e.g. Cloudflare on a 502/504)
 * can replace it with an HTML error page, and `res.json()` would then throw
 * "Unexpected token '<'" at the user.
 */
export async function responseErrorMessage(res: Response, fallback: string): Promise<string> {
  return (await errorBody(res, fallback)).error;
}

/**
 * The workspace's machine has no worker connected, so nothing on it can be
 * read. Carries the machine id so callers can retry once it reconnects.
 */
export class WorkerOfflineError extends Error {
  constructor(message: string, readonly remoteServerId: string) {
    super(message);
    this.name = "WorkerOfflineError";
  }
}

/**
 * The hub's "worker not connected" answer (503 + `errorCode: worker_offline`)
 * as a WorkerOfflineError; null for any other response. Leaves the body
 * unread, so a caller can still take its message from it.
 */
export async function workerOfflineErrorFrom(res: Response): Promise<WorkerOfflineError | null> {
  if (res.status !== 503) return null;
  try {
    const body = await res.clone().json() as { errorCode?: string; error?: string; remoteServerId?: string };
    if (body.errorCode !== "worker_offline" || typeof body.remoteServerId !== "string") return null;
    return new WorkerOfflineError(body.error || "The machine running this workspace is offline.", body.remoteServerId);
  } catch {
    return null;
  }
}

/**
 * The JSON body of a failed response, for callers that need more than the
 * message (per-target results, error codes). Never throws on a non-JSON body,
 * and `error` is always a usable message — see `responseErrorMessage`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- error bodies are route-specific
export async function errorBody(res: Response, fallback: string): Promise<Record<string, any> & { error: string }> {
  const text = await res.text().catch(() => "");
  let data: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
  } catch {
    // Not JSON — fall through to a status-based message.
  }
  if (typeof data.error === "string" && data.error) return { ...data, error: data.error };
  const error = res.status === 502 || res.status === 503 || res.status === 504
    ? `${fallback}: the machine did not respond (HTTP ${res.status})`
    : `${fallback} (HTTP ${res.status})`;
  return { ...data, error };
}

export function getWebSocketUrl(path: string, token?: string | null): string {
  const authToken = token !== undefined ? token : _authToken;
  const withToken = (base: string): string => {
    if (!authToken) return base;
    const sep = path.includes("?") ? "&" : "?";
    return `${base}${sep}token=${encodeURIComponent(authToken)}`;
  };

  if (typeof window === "undefined") {
    return `ws://localhost:5173${path}`;
  }

  // 本地开发模式：连接到后端 5173 端口
  if (isLocalDevMode()) {
    return withToken(`ws://localhost:5173${path}`);
  }

  // 生产模式或通过 tunnel 访问：使用当前页面的 host
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const host = window.location.host;
  return withToken(`${protocol}//${host}${path}`);
}

export interface Project {
  id: string;
  name: string;
  remote_path?: string;
  is_remote: boolean;
  /** The machine (remote server id) agent sessions run on. */
  agent_mode: string;
  /** The machine (remote server id) executors run on. */
  executor_mode: string;
  created_at: string;
}

export type RemoteServerStatus = 'unknown' | 'online' | 'offline';
export type CrossRemoteAccess = 'off' | 'read' | 'exec';

export type WorkerUpdateStatus = 'unreported' | 'behind-min' | 'behind-latest' | 'current';

/** A connect token plus the ready-to-paste worker commands built from it. */
export interface ConnectTokenResult {
  token: string;
  /** Install as a service: starts at boot, restarts on crash (Linux/macOS). */
  installCommand: string;
  /** Run in the current terminal only (any OS). */
  connectCommand: string;
}

export interface RemoteServer {
  id: string;
  name: string;
  status: RemoteServerStatus;
  last_connected_at?: string;
  created_at: string;
  updated_at: string;
  cross_remote_access: CrossRemoteAccess;
  /** Version the worker reported at its last handshake; absent = pre-reporting worker. */
  worker_version?: string;
  worker_capabilities?: string[];
  worker_version_reported_at?: string;
  /** npm latest at list time (server-cached); absent when the registry check failed. */
  latest_worker_version?: string;
  worker_update_status?: WorkerUpdateStatus;
  /** The server's own built-in worker ("This machine"): no delete, no token management. */
  builtin?: boolean;
  /** Hub's hostname, present only on the built-in worker (which runs on the hub). */
  hostname?: string;
  /** How the worker says it was installed; absent = a worker that predates the report. */
  worker_install_mode?: WorkerInstallMode;
  /** The worker's last upgrade report; absent = never reported. */
  worker_upgrade_state?: WorkerUpgradeReport;
  /** Per-machine auto-update switch (default on); acted on only when `self_upgrade_supported`. */
  auto_upgrade?: boolean;
  /** A native-service worker that can update itself (`self-upgrade:v1`). List-time only. */
  self_upgrade_supported?: boolean;
  /** The version this machine's rollout would take it to now; absent = nothing to install. List-time only. */
  upgrade_target_version?: string;
  /** The user's projects linked to this machine, and their folder on it. List-time only. */
  projects?: Array<{ id: string; name: string; path: string }>;
}

export type WorkerInstallMode = "native-service" | "docker" | "manual";

export interface WorkerUpgradeReport {
  state: "idle" | "staging" | "staged" | "waiting-idle" | "activating" | "failed" | "rolled-back";
  /** The version being prepared, waited on, or that failed / was rolled back from. */
  targetVersion?: string;
  error?: string;
  badVersions?: string[];
  /** The worker's log file on its own machine; older workers leave it out. */
  logPath?: string;
}

export type WorkerUpgradeAction = "update" | "retry" | "restart-now";

export interface ProjectRemote {
  id: string;
  project_id: string;
  remote_server_id: string;
  remote_path: string;
  sort_order: number;
  server_name: string;
  // Optionally joined from the remote server (see useProjectRemotes withStatus)
  status?: RemoteServerStatus;
}

/**
 * What a project still has on a remote machine, as counted by the hub:
 * non-main worktrees and schedules targeting it. Sessions are not counted —
 * they live in worktrees, and deleting a worktree is where live ones are
 * stopped or refused.
 */
export interface RemoteUsage {
  workspaces: string[];
  schedules: string[];
}

/** 409 from unlinking: the machine answered and the project still uses it. Nothing overrides this. */
export interface RemoteInUseBody {
  errorCode: "remote-in-use";
  error: string;
  serverId: string;
  name: string;
  usage: RemoteUsage;
}

/** 409 from unlinking: the machine could not be asked, so usage is only what the hub last knew. */
export interface RemoteUnreachableBody {
  errorCode: "remote-unreachable";
  error: string;
  serverId: string;
  name: string;
  reason: "offline" | "sync-failed";
  lastConnectedAt: string | null;
  lastSyncedAt: string | null;
  tokenRevoked: boolean;
  lastKnownUsage: RemoteUsage | null;
}

export interface ExecutorProcessErrorBody {
  error?: string;
  /** Remote start conflicts: `already_running` (carries processId), `starting`, `start_unknown`. */
  code?: string;
  processId?: string;
  /** `start_unknown`: the hub keeps re-delivering the start on its own. */
  retrying?: boolean;
  /** `start_unknown` without retries: the machine whose worker is too old to retry safely. */
  workerUpdateServerId?: string;
}

/**
 * A remote start whose request was lost and that the hub is re-delivering
 * (`retrying`) or gave up on (`gave_up`). `delivered` / `rejected` only ever
 * arrive as events, ending the entry.
 */
export interface ExecutorDelivery {
  /** Local process id the start runs under once delivered. */
  processId: string;
  executorId: string;
  executorName: string | null;
  /** Main Chat session whose runExecutor call made this start; null for the user's own starts. */
  chatSessionId: string | null;
  projectId: string;
  remoteServerId: string;
  branch: string | null;
  state: "retrying" | "gave_up" | "rejected";
  attempts: number;
  reason: "offline" | "connection_closed" | "timeout" | null;
  error: string | null;
  /** Epoch ms; null while waiting for the remote to reconnect. */
  nextAttemptAt: number | null;
  firstSentAt: number;
  deadlineAt: number;
  /** An attempt may have reached the remote; false means the command did not run. */
  mayHaveRun: boolean;
}

/**
 * Start/stop failure that keeps the HTTP status and body: whether the process
 * is still running depends on which failure it was, not just that one happened.
 */
export class ExecutorProcessRequestError extends Error {
  readonly status: number;
  readonly body: ExecutorProcessErrorBody;

  constructor(status: number, body: ExecutorProcessErrorBody) {
    super(body.error ?? `Request failed with status ${status}`);
    this.name = "ExecutorProcessRequestError";
    this.status = status;
    this.body = body;
  }

  static async fromResponse(res: Response): Promise<ExecutorProcessRequestError> {
    const body = (await res.json().catch(() => ({}))) as ExecutorProcessErrorBody;
    return new ExecutorProcessRequestError(res.status, body ?? {});
  }
}

export class ProjectRemoteUnlinkError extends Error {
  readonly body: RemoteInUseBody | RemoteUnreachableBody;

  constructor(body: RemoteInUseBody | RemoteUnreachableBody) {
    super(body.error);
    this.name = "ProjectRemoteUnlinkError";
    this.body = body;
  }
}

/** 409 from DELETE /api/projects/:id — something in the project is still running. */
export interface ProjectBusyBody {
  errorCode: "project-busy";
  error: string;
  sessions: Array<{ machine: string; branch: string | null; title: string | null }>;
  executors: Array<{
    machine: string;
    kind: "executor" | "schedule";
    /** Executor id, or schedule id for a scheduled run. */
    id: string;
    name: string | null;
    branch: string | null;
  }>;
}

/** What deleting a project removes from the hub. */
export interface ProjectDeleteSummary {
  sessions: number;
  tasks: number;
  schedules: number;
}

export class ProjectDeleteBusyError extends Error {
  readonly body: ProjectBusyBody;

  constructor(body: ProjectBusyBody) {
    super(body.error);
    this.name = "ProjectDeleteBusyError";
    this.body = body;
  }
}

export interface RemoteBrowseItem {
  name: string;
  path: string;
  type: "directory";
}

export interface RemoteBrowseResponse {
  path: string;
  items: RemoteBrowseItem[];
}

export interface DirectoryEntry {
  name: string;
  type: "file" | "directory";
}

export interface Worktree {
  /** Stable workspace/session identity. */
  branch: string | null;
  /**
   * Every linked machine's state for this workspace, always sent by a server
   * that knows how (never for the root workspace, which is on every machine).
   * Absent only from older servers: nothing is inferred from its absence.
   */
  machines?: WorkspaceMachineState[];
  /**
   * Per-machine state, sent only when the machines disagree — a delete that
   * finished on some of them, or a machine holding an error. Older shape;
   * `machines` is its superset.
   */
  targets?: WorkspaceTargetState[];
  /** Deleted on some machines, still there on others. */
  unfinishedDelete?: boolean;
  /** Live checkout when it differs from `branch`; null means detached HEAD. */
  currentBranch?: string | null;
  /** Display name for the root workspace, whose `branch` identity is null. */
  expectedBranch?: string;
}

export interface WorktreeList {
  worktrees: Worktree[];
  /** The current remote could not be asked; the list is the hub's record of it. */
  stale?: { serverId: string; name: string };
  /** `agent_mode` names a remote the project no longer has; the first-linked one was listed. */
  activeRemoteInvalid?: boolean;
}

export type MergeStatusValue = "merged" | "partial" | "unmerged" | "no-unique-commits";

export interface MergeComparison {
  branch: string;
  /** Omitted = compare against the auto-detected default branch (main/master). */
  target?: string;
}

export type MergePairError = "target-not-found" | "branch-not-found" | "no-default-branch";

export type TargetSource = "request" | "stored" | "default";

/**
 * Merge-status entry returned by the project endpoint.
 * For target-not-found warnings, read requestedTarget: target is null because
 * the computation layer could not resolve it.
 */
export interface ProjectMergeStatusPairEntry {
  branch: string;
  /** Resolved target branch; null when errored before resolution. */
  target: string | null;
  targetSource: TargetSource;
  requestedTarget: string | null;
  status?: MergeStatusValue;
  unmergedCount?: number;
  dirty?: boolean;
  error?: MergePairError;
}

export type MergeStatusRepository = { kind: "remote"; remoteServerId: string; label: string };

export type MergeStatusBatchResult =
  | { ok: true; repository: MergeStatusRepository; entries: ProjectMergeStatusPairEntry[] }
  | { ok: false; status: number }; // status 0 = thrown fetch/network error

/**
 * A machine to create a workspace on: a remote server id, or the legacy
 * "remote" (every linked remote at once).
 */
export type WorktreeTarget = string;

export interface WorktreeTargetResult extends WorktreeTargetOutcome {
  worktree?: { branch: string };
}

// Keys are "remote" (single-remote projects) or a remote server id
// (multi-remote projects).
export interface WorktreeCreateResult {
  /** `adopted`: the branch already existed on that target and was reused. */
  worktree: Worktree & { adopted?: boolean };
  results?: Record<string, WorktreeTargetResult | undefined>;
  partialSuccess?: boolean;
}

export interface WorktreeDeleteResult {
  success: boolean;
  results?: Record<string, WorktreeTargetOutcome | undefined>;
  /** Single-target deletes answer flat, with no per-target map. */
  branchRetained?: RetainedBranch | null;
  partialSuccess?: boolean;
}

export type ExecutorType = 'command' | 'prompt';
/** Single source of truth: the type, validation and parsing all derive from this list. */
export const PROMPT_PROVIDERS = ['claude', 'codex', 'fx'] as const;
export type PromptProvider = typeof PROMPT_PROVIDERS[number];

export function isPromptProvider(value: unknown): value is PromptProvider {
  return (PROMPT_PROVIDERS as readonly unknown[]).includes(value);
}

export function parsePromptProvider(value: unknown): PromptProvider {
  if (value == null) return 'claude';
  if (isPromptProvider(value)) return value;
  throw new Error(`Unknown prompt provider: ${String(value)}`);
}

export const PROMPT_PROVIDER_LABELS: Record<PromptProvider, string> = { claude: 'Claude', codex: 'Codex', fx: 'fx' };
/** `service`: a dev server — the Main Chat treats it as done once started instead of waiting for it to exit. */
export type ExecutorLifecycle = 'oneshot' | 'service';

/** A ready-made executor from GET /api/executor-presets. */
export interface ExecutorPreset {
  id: string;
  name: string;
  command: string;
  executor_type: ExecutorType;
  pty: boolean;
  lifecycle: ExecutorLifecycle;
  description: string;
}

export interface Executor {
  id: string;
  project_id: string;
  workspace_id: string;
  name: string;
  command: string;
  executor_type: ExecutorType;
  prompt_provider: PromptProvider | null;
  cwd: string | null;
  pty: boolean;
  lifecycle: ExecutorLifecycle;
  position: number;
  // Machine ids (remote_server_id) on which this executor is
  // disabled. The UI checks membership for the currently-selected target.
  disabled_targets: string[];
  created_at: string;
  // Per-target "Last run" data, keyed by machine id (remote_server_id). The
  // UI looks up the entry for the currently selected target to (1) show the
  // "Last run: <datetime>" label and (2) reconnect to the buffered log of a
  // finished process after a workspace switch. Targets the executor has never
  // run on are simply absent from the map.
  last_runs?: Record<string, { started_at: string; process_id: string }>;
}

export type ExecutorProcessStatus = 'running' | 'completed' | 'failed' | 'killed';

export interface ExecutorProcess {
  id: string;
  executor_id: string;
  status: ExecutorProcessStatus;
  exit_code: number | null;
  started_at: string;
  finished_at: string | null;
  target?: string;
}

export interface TerminalSession {
  id: string;
  projectId: string;
  name: string;
  cwd: string;
  branch: string | null;
}

export type LogMessage =
  // `historical` is a frontend-only tag set at WS-receipt time (before
  // history_end arrives). xterm parses writes asynchronously, so query
  // responses to replayed history fire after history_end has already been
  // processed — the renderer needs to know per-entry which data is replay.
  | { type: "stdout"; data: string; historical?: boolean }
  | { type: "stderr"; data: string; historical?: boolean }
  | { type: "pty"; data: string; historical?: boolean }
  | { type: "finished"; exitCode: number | null }
  | { type: "init"; isPty: boolean }
  // `retryable` means the transport failed, not the process — the server could
  // not reach the worker. Re-subscribing later may well succeed.
  | { type: "error"; message: string; retryable?: boolean }
  | { type: "history_end" }
  // Shared PTY geometry: the size every page renders this terminal at, and
  // whether this page drives it. Kept out of `logs` by both log hooks.
  | ({ type: "pty_size" } & PtySize);

/**
 * One PTY has one size. The page the user last acted in drives it ("you");
 * every other page follows it ("other"). `owner: null` = the driver left; the
 * size stays and pages keep following it until someone acts.
 *
 * Hooks expose `PtySize | null | undefined`: undefined = the hub has not
 * answered yet (never resize then — another page may be driving), null = the
 * hub answered and nobody has sized this terminal.
 */
export interface PtySize {
  cols: number;
  rows: number;
  owner: "you" | "other" | null;
  /**
   * This page answers the program's terminal queries. Exactly one attached
   * page does: the driver, or the earliest page while nobody drives.
   */
  answers: boolean;
}

export type InputMessage =
  | { type: "input"; data: string }
  // `claim`: the user acted in this page — take the size over. Without it
  // the hub honours the resize only from the page that already drives.
  | { type: "resize"; cols: number; rows: number; claim?: boolean };

// 多路复用 executor 日志通道
export type MuxClientMessage =
  | { type: "subscribe"; processId: string }
  | { type: "unsubscribe"; processId: string }
  | { type: "input"; processId: string; data: string }
  | { type: "resize"; processId: string; cols: number; rows: number; claim?: boolean };

export type MuxServerMessage = { processId: string } & LogMessage;

export type TaskStatus = 'todo' | 'in_progress' | 'done' | 'cancelled';
export type TaskPriority = 'low' | 'medium' | 'high' | 'urgent';

export interface Task {
  id: string;
  project_id: string;
  title: string;
  description: string | null;
  status: TaskStatus;
  priority: TaskPriority;
  assigned_branch: string | null;
  position: number;
  archived_at: number | null;
  /** Set when this task came from an agent's propose_task card. */
  source_session_id?: string | null;
  source_tool_use_id?: string | null;
  /** Which item of that proposal's `tasks[]` this is. */
  source_item_index?: number | null;
  /** Enriched by GET /api/projects/:id/tasks; null for hand-made tasks. */
  source_session?: SourceSessionSummary | null;
  /** Parent task in the same project; null (or absent) for a top-level task. */
  parent_id?: string | null;
  created_at: string;
  updated_at: string;
}

/** Provenance sent when confirming a propose_task card; makes create idempotent. */
export interface TaskSourceInput {
  session_id: string;
  tool_use_id: string;
  item_index: number;
}

export interface Rule {
  id: string;
  project_id: string;
  branch: string | null;
  name: string;
  content: string;
  enabled: number;
  position: number;
  created_at: string;
  updated_at: string;
}

export interface Command {
  id: string;
  project_id: string;
  branch: string | null;
  name: string;
  content: string;
  position: number;
  created_at: string;
  updated_at: string;
}

export type ScheduleRunStatus = "starting" | "running" | "completed" | "failed" | "timeout" | "killed" | "skipped";

export interface ScheduleRun {
  id: string;
  schedule_id: string;
  project_id: string | null;
  status: ScheduleRunStatus;
  exit_code: number | null;
  /** Only populated by getScheduleRun; list endpoints return null. */
  output?: string | null;
  /** Agent's final message for prompt runs (Markdown). Only populated by getScheduleRun. */
  report?: string | null;
  process_id: string | null;
  started_at: string;
  finished_at: string | null;
}

export interface Schedule {
  id: string;
  project_id: string;
  name: string;
  cron_expr: string;
  timezone: string;
  target: string;
  enabled: boolean;
  run_type: "command" | "prompt";
  prompt_provider: PromptProvider | null;
  content: string;
  cwd_mode: "branch" | "directory";
  branch: string | null;
  directory: string | null;
  timeout_seconds: number;
  /** Set when this schedule came from an agent's propose_schedule card. */
  source_session_id?: string | null;
  source_tool_use_id?: string | null;
  created_at: string;
  updated_at: string;
  // Enriched by GET /api/projects/:id/schedules
  /** The session behind source_session_id, resolved by the server; null for hand-made schedules. */
  source_session?: SourceSessionSummary | null;
  last_run?: ScheduleRun | null;
  next_run_at?: string | null;
  running?: boolean;
}

/**
 * The agent session something (a schedule or a task) was created from. `exists`
 * goes false once the session is deleted; the link then has nowhere to go.
 */
export interface SourceSessionSummary {
  id: string;
  title: string | null;
  branch: string | null;
  exists: boolean;
}

export interface ScheduleInput {
  name: string;
  cron_expr: string;
  timezone: string;
  target: string;
  enabled?: boolean;
  run_type: "command" | "prompt";
  prompt_provider?: PromptProvider | null;
  content: string;
  cwd_mode: "branch" | "directory";
  branch?: string | null;
  directory?: string | null;
  timeout_seconds?: number;
  /**
   * Provenance of an agent proposal. Sending it makes creation idempotent: the
   * same (session, tool_use) pair can only ever produce one schedule, and a
   * replay returns the existing one.
   */
  source?: { session_id: string; tool_use_id: string };
}

// ============ Project Activity / Project Chat ============

export interface ProjectChatThread {
  id: string;
  project_id: string;
  user_id: string;
  title: string | null;
  created_at: string;
  updated_at: string;
  archived_at: number | null;
}

export interface ProjectChatThreadPage {
  threads: ProjectChatThread[];
  nextCursor: string | null;
}

export type ProjectChatMessageType =
  | "user"
  | "assistant"
  | "system"
  | "tool_use"
  | "tool_result"
  | "tool_approval_request"
  | "operation"
  | "error"
  | "turn_end";

export interface ProjectChatMessage {
  id: string;
  thread_id: string;
  sequence: number;
  type: ProjectChatMessageType;
  content: string;
  created_at: string;
}

export type ProjectChatContextEntityType =
  | "task"
  | "workspace"
  | "agent_session"
  | "schedule"
  | "schedule_run";

export type ProjectChatContextNavigation =
  | { kind: "task"; taskId: string; label: string }
  | { kind: "workspace"; target: string; branch: string | null; label: string }
  | { kind: "agent_session"; sessionId: string; target: string; branch: string | null; label: string }
  | { kind: "schedule"; scheduleId: string; label: string }
  | { kind: "schedule_run"; scheduleId: string; runId: string; label: string };

export interface ProjectChatContextRef {
  thread_id: string;
  entity_type: ProjectChatContextEntityType;
  entity_id: string;
  last_referenced_at: string;
  deleted: boolean;
  navigation: ProjectChatContextNavigation | null;
}

export interface ProjectChatThreadDetail {
  thread: ProjectChatThread;
  contextRefs: ProjectChatContextRef[];
}

export type ProjectChatOperationKind =
  | "task_create"
  | "task_update"
  | "agent_session_create"
  | "agent_instruction"
  | "schedule_run"
  | "workspace_selection";

export type ProjectChatOperationStatus = "pending" | "resolving" | "running" | "completed" | "failed";

export type ProjectChatOperationFailureCode =
  | "failed"
  | "timeout"
  | "remote_offline"
  | "deleted_target";

export interface ProjectChatOperationFailure {
  code: ProjectChatOperationFailureCode;
  message: string;
}

interface ProjectChatOperationMessageBase {
  version: 1;
  operationId: string;
  status: ProjectChatOperationStatus;
  failure?: ProjectChatOperationFailure;
}

export type ProjectChatOperationMessage = ProjectChatOperationMessageBase & (
  | {
    kind: "task_create";
    taskId: string;
    title?: string;
  }
  | {
    kind: "task_update";
    taskId: string;
    title?: string;
  }
  | {
    kind: "agent_session_create";
    sessionId: string;
    target?: string;
    branch?: string | null;
    instruction?: string;
    sessionAvailable: boolean;
  }
  | {
    kind: "agent_instruction";
    sessionId: string;
    instruction?: string;
  }
  | {
    kind: "schedule_run";
    scheduleId: string;
    runId: string;
    runAvailable: boolean;
  }
  | {
    kind: "workspace_selection";
    requestId: string;
    candidates: ProjectChatWorkspaceCandidate[];
  }
);

export interface ProjectChatWorkspaceCandidate {
  id: string;
  target: string;
  branch: string | null;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const PUBLIC_OPERATION_BASE_KEYS = ["version", "operationId", "kind", "status", "failure"] as const;
const PUBLIC_OPERATION_KEYS = {
  task_create: [...PUBLIC_OPERATION_BASE_KEYS, "taskId", "title"],
  task_update: [...PUBLIC_OPERATION_BASE_KEYS, "taskId", "title"],
  agent_session_create: [...PUBLIC_OPERATION_BASE_KEYS, "sessionId", "target", "branch", "instruction", "sessionAvailable"],
  agent_instruction: [...PUBLIC_OPERATION_BASE_KEYS, "sessionId", "instruction"],
  schedule_run: [...PUBLIC_OPERATION_BASE_KEYS, "scheduleId", "runId", "runAvailable"],
  workspace_selection: [...PUBLIC_OPERATION_BASE_KEYS, "requestId", "candidates"],
} as const;

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function isBoundedString(value: unknown, options: { optional?: boolean; allowEmpty?: boolean } = {}): value is string | undefined {
  if (value === undefined) return options.optional === true;
  return typeof value === "string" && value.length <= 512 && (options.allowEmpty === true || value.length > 0);
}

/**
 * Parses the versioned public operation envelope. This deliberately validates
 * the JSON shape and never derives operation state or identities from prose.
 */
export function parseProjectChatOperationMessage(content: string): ProjectChatOperationMessage | null {
  let value: unknown;
  try { value = JSON.parse(content); } catch { return null; }
  if (!isRecordValue(value) || value.version !== 1
    || !isBoundedString(value.operationId)
    || !["pending", "resolving", "running", "completed", "failed"].includes(String(value.status))
    || !["task_create", "task_update", "agent_session_create", "agent_instruction", "schedule_run", "workspace_selection"]
      .includes(String(value.kind))) return null;
  const kind = value.kind as keyof typeof PUBLIC_OPERATION_KEYS;
  if (!hasOnlyKeys(value, PUBLIC_OPERATION_KEYS[kind])) return null;
  if (value.failure !== undefined) {
    if (!isRecordValue(value.failure)
      || !hasOnlyKeys(value.failure, ["code", "message"])
      || !["failed", "timeout", "remote_offline", "deleted_target"].includes(String(value.failure.code))
      || !isBoundedString(value.failure.message)) return null;
  }
  if ((value.status === "failed") !== (value.failure !== undefined)) return null;
  if ((value.kind === "task_create" || value.kind === "task_update")
    && (!isBoundedString(value.taskId)
      || !isBoundedString(value.title, { optional: true, allowEmpty: true }))) return null;
  if (value.kind === "agent_instruction"
    && (!isBoundedString(value.sessionId)
      || !isBoundedString(value.instruction, { optional: true, allowEmpty: true }))) return null;
  if (value.kind === "agent_session_create"
    && (!isBoundedString(value.sessionId)
      || !isBoundedString(value.target, { optional: true, allowEmpty: true })
      || value.branch !== undefined && value.branch !== null
        && !isBoundedString(value.branch, { allowEmpty: true })
      || !isBoundedString(value.instruction, { optional: true, allowEmpty: true })
      || typeof value.sessionAvailable !== "boolean")) return null;
  if (value.kind === "schedule_run"
    && (!isBoundedString(value.scheduleId) || !isBoundedString(value.runId)
      || typeof value.runAvailable !== "boolean")) return null;
  if (value.kind === "workspace_selection") {
    if (!isBoundedString(value.requestId) || !Array.isArray(value.candidates)
      || value.candidates.length > 20) return null;
    if (!value.candidates.every((candidate) => isRecordValue(candidate)
      && hasOnlyKeys(candidate, ["id", "target", "branch"])
      && isBoundedString(candidate.id)
      && isBoundedString(candidate.target, { allowEmpty: true })
      && (candidate.branch === null || isBoundedString(candidate.branch, { allowEmpty: true })))) return null;
  }
  return value as unknown as ProjectChatOperationMessage;
}

export interface ProjectChatToolApprovalMessage {
  approvalId: string;
  tool?: string;
  input?: unknown;
  [key: string]: unknown;
}

export type ProjectChatStatus = "idle" | "running" | "queued";

export interface ProjectChatSnapshot {
  identity: { projectId: string; threadId: string; userId: string };
  thread: ProjectChatThread;
  messages: ProjectChatMessage[];
  hasEarlierMessages: boolean;
  earliestSequence: number | null;
  status: ProjectChatStatus;
  activeTurnId: string | null;
  pendingApprovalIds: string[];
  queueLength: number;
  contextRefs: ProjectChatContextRef[];
}

export interface ProjectChatMessagePage {
  messages: ProjectChatMessage[];
  hasMore: boolean;
  nextCursor: number | null;
}

export interface ProjectAgentSessionActivity {
  id: string;
  projectId: string;
  branch: string | null;
  status: "running" | "stopped" | "error" | "unknown";
  title: string | null;
  target: string;
  workspace: { target: string; branch: string | null };
  agentType: string | null;
  model: string | null;
  lastActiveAt: number | null;
  lastUserMessageAt: number | null;
  lastCompletedAt: number | null;
  /** When the user starred this session; null when it is not starred. */
  favoritedAt: number | null;
}

export interface ProjectScheduleRunActivity {
  id: string;
  schedule_id: string;
  status: ScheduleRunStatus;
  exit_code: number | null;
  process_id: string | null;
  started_at: string;
  finished_at: string | null;
  scheduleName: string;
  branch: string | null;
  target: string;
  reportPreview: string | null;
}

export interface ProjectActivityAttentionItem {
  type: "agent_session" | "schedule_run";
  entityId: string;
  status: string;
  title: string;
  occurredAt: string;
  target?: string;
  workspace?: { target: string; branch: string | null };
}

export interface ProjectActivity {
  recentThreads: ProjectChatThread[];
  recentAgentSessions: ProjectAgentSessionActivity[];
  /** Sessions the user starred, newest star first, capped server-side. */
  starredSessions: ProjectAgentSessionActivity[];
  /** True when stars were dropped by that cap, so the card can say "50+" instead of lying. */
  starredHasMore: boolean;
  recentScheduleRuns: ProjectScheduleRunActivity[];
  priorityTasks: Task[];
  attention: ProjectActivityAttentionItem[];
  summary: { running: number; nextScheduleAt: string | null };
}

export interface DiffLine {
  type: 'context' | 'add' | 'delete';
  content: string;
  oldLineNo?: number;
  newLineNo?: number;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface FileDiff {
  path: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed';
  oldPath?: string;
  hunks: DiffHunk[];
  /** git treated the file as binary, so there are no hunks. Absent from older workers. */
  binary?: true;
}

export interface DiffResponse {
  files: FileDiff[];
}

export interface CommitEntry {
  hash: string;
  shortHash: string;
  message: string;
  author: string;
  date: string;
}

export interface BrowseEntry {
  name: string;
  type: "file" | "directory";
  size?: number;
  mtime?: string;
}

export interface BrowseResponse {
  path: string;
  items: BrowseEntry[];
}

export interface FileContentResponse {
  binary: boolean;
  tooLarge?: boolean;
  content: string | null;
  size: number;
  /** Remote the file was read from — absent for a local read, or an older hub. */
  serverId?: string;
}

export interface UploadResponse {
  uploaded: string[];
}

export interface SymbolHit {
  file: string;
  line: number;
  text: string;
  kind: "definition" | "reference";
}

export interface SymbolSearchResponse {
  symbol: string;
  hits: SymbolHit[];
  truncated: boolean;
}

export interface ProxyConfig {
  type: 'none' | 'http' | 'socks5';
  host: string;
  port: number;
}

export type ProviderId = 'deepseek' | 'openrouter' | 'gateway';

export interface ProviderUiDef {
  id: ProviderId;
  label: string;
  /** One-line pitch shown on the provider radio card. */
  description: string;
  /** Fixed model list (rendered as a dropdown), or null for free-form input. */
  models: readonly string[] | null;
  modelLabels?: Record<string, string>;
  defaultModel: string;
  placeholder?: string;
  /** Placeholder for the API-key input, when the provider's keys aren't `sk-…`. */
  keyPlaceholder?: string;
  /** Env var name shown in the API-key hint. */
  envKey: string;
}

export const PROVIDERS: Record<ProviderId, ProviderUiDef> = {
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    description: 'Direct API access — lowest latency',
    models: ['deepseek-v4-flash', 'deepseek-v4-pro'],
    modelLabels: {
      'deepseek-v4-flash': 'DeepSeek V4 Flash — faster, lower cost',
      'deepseek-v4-pro': 'DeepSeek V4 Pro — higher quality',
    },
    defaultModel: 'deepseek-v4-flash',
    placeholder: 'sk-...',
    envKey: 'DEEPSEEK_API_KEY',
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    description: 'Aggregator routing — many models available',
    models: null,
    defaultModel: 'deepseek/deepseek-chat-v3-0324',
    placeholder: 'deepseek/deepseek-chat-v3-0324',
    envKey: 'OPENROUTER_API_KEY',
  },
  gateway: {
    id: 'gateway',
    label: 'Vercel AI Gateway',
    description: 'One key, unified billing and failover',
    models: null,
    defaultModel: 'anthropic/claude-sonnet-5',
    placeholder: 'anthropic/claude-sonnet-5',
    keyPlaceholder: 'vck_...',
    envKey: 'AI_GATEWAY_API_KEY',
  },
};

export const PROVIDER_IDS: ProviderId[] = ['deepseek', 'openrouter', 'gateway'];

export interface ModelChoice {
  provider: ProviderId;
  model: string;
}

export interface ChatProviderConfig {
  apiKeys: Record<ProviderId, string>;
  main: ModelChoice;
  fast: ModelChoice;
  /**
   * "user": solo mode, the user's own keys + models. "platform": hosted mode,
   * one admin-chosen model for every user; keys come from server env only.
   */
  scope?: ChatModelScope;
  /** Platform scope: providers whose API key is set in the server env. */
  envKeyProviders?: ProviderId[];
}

export type ChatModelScope = 'user' | 'platform';

export interface ChatProviderAccess {
  scope: ChatModelScope;
  /** Whether this user may see/edit AI Chat settings (hosted: admins only). */
  editable: boolean;
}

export function defaultModelChoice(provider: ProviderId = 'deepseek'): ModelChoice {
  return { provider, model: PROVIDERS[provider].defaultModel };
}

export function defaultChatProviderConfig(): ChatProviderConfig {
  return {
    apiKeys: emptyByProvider(''),
    main: defaultModelChoice(),
    fast: defaultModelChoice(),
  };
}

// ---- Text-to-speech (docs/agent-message-tts-design.md) ----
// Provider-neutral: the server describes each provider (credential fields,
// limits), so nothing here names a vendor.

export interface TtsCredentialFieldInfo {
  key: string;
  label: string;
  secret: boolean;
  placeholder?: string;
  /** The server has an env-var default for this field (value never exposed). */
  fromEnv: boolean;
}

export interface TtsProviderInfo {
  id: string;
  label: string;
  defaultVoice: string;
  maxCharsPerRequest: number;
  configured: boolean;
  credentialFields: TtsCredentialFieldInfo[];
}

export interface TtsSettings {
  /** "server": hosted mode, credentials come only from server env vars. */
  credentialSource?: 'server' | 'user';
  provider: string;
  voice: string;
  rate: number;
  configured: boolean;
  /** Per provider; secret fields come back masked ("****1234"). */
  credentials: Record<string, Record<string, string>>;
  rateRange: { min: number; max: number };
  providers: TtsProviderInfo[];
}

export interface TtsSettingsUpdate {
  provider?: string;
  credentials?: Record<string, Record<string, string>>;
  voice?: string;
  rate?: number;
}

export interface TtsVoice {
  id: string;
  label: string;
  locale?: string;
  multilingual?: boolean;
  /** Provider-defined picker section ("HD Omni", "Multilingual", …), in display order. */
  group?: string;
}

/** A failed TTS request. `code` is the server's machine-readable reason (e.g. "tts_not_configured"). */
export class TtsRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | undefined,
  ) {
    super(message);
    this.name = "TtsRequestError";
  }
}

async function ttsError(res: Response, fallback: string): Promise<TtsRequestError> {
  const body = (await res.json().catch(() => null)) as { error?: string; code?: string } | null;
  return new TtsRequestError(body?.error || fallback, res.status, body?.code);
}

/** `{ deepseek: v, openrouter: v, … }` — keeps callers off hardcoded provider lists. */
export function emptyByProvider<T>(value: T): Record<ProviderId, T> {
  return Object.fromEntries(PROVIDER_IDS.map((id) => [id, value])) as Record<ProviderId, T>;
}

export interface TerminalSettings {
  scrollback: number;
  fontSize: number;
  fontFamily: string;
}

export const DEFAULT_TERMINAL_SETTINGS: TerminalSettings = {
  scrollback: 1000,
  fontSize: 13,
  fontFamily: 'Menlo, Monaco, "Courier New", monospace',
};

export const TERMINAL_SETTINGS_LIMITS = {
  scrollbackMin: 500,
  scrollbackMax: 100000,
  fontSizeMin: 8,
  fontSizeMax: 32,
} as const;

export interface ConversationSettings {
  agentFontSize: number;
  chatFontSize: number;
  filesTreeFontSize: number;
  filesContentFontSize: number;
  tasksFontSize: number;
}

export const DEFAULT_CONVERSATION_SETTINGS: ConversationSettings = {
  agentFontSize: 16,
  chatFontSize: 15,
  filesTreeFontSize: 14,
  filesContentFontSize: 14,
  tasksFontSize: 14,
};

export const CONVERSATION_SETTINGS_LIMITS = {
  fontSizeMin: 12,
  fontSizeMax: 22,
} as const;

// ============ Agent Provider Types ============

/** Provider identifiers come from /api/agent-providers, including unknown future agents. */
export type AgentType = string;

/** Review-scope span; mirrors the backend `ReviewSpan` (frontend can't import backend types). */
export type ReviewSpan = "this_turn" | "session_start";
export type ReviewContextMode = "briefed" | "blind";

export interface AgentProviderInfo {
  type: AgentType;
  displayName: string;
  /**
   * Suggested model names for this agent. NOT a whitelist — the picker also
   * accepts free text, and nothing validates against this list.
   */
  models?: string[];
}

export async function getAgentProviders(): Promise<AgentProviderInfo[]> {
  const res = await authFetch(`${getApiBase()}/api/agent-providers`);
  if (!res.ok) throw new Error("Failed to load agent providers");
  const data = await res.json();
  return data.providers;
}

/**
 * The models the project's current agent target can use for one agent type —
 * the machine's own CLI catalog when it has one (fx: `fx models`, which follows
 * that machine's provider login), else the same static suggestions as
 * `AgentProviderInfo.models`. Still not a whitelist.
 */
export interface MachineModelList {
  models: string[];
  source: "machine" | "suggestions";
  /**
   * Time left on the machine's cache entry — relative, so it is added to this
   * browser's clock and never compared with the server's. Asking again before
   * then returns the same list.
   */
  expiresInMs?: number;
}

/**
 * Where to list models: an existing session's own machine (where a model change
 * is sent), or — before a session exists — the project's current agent target.
 */
export type ModelListScope = { sessionId: string } | { projectId: string };

/** `refresh` skips the machine's cache and re-runs the CLI (the picker's refresh button). */
export async function getAgentModels(scope: ModelListScope, agentType: AgentType, options?: { refresh?: boolean }): Promise<MachineModelList> {
  const base = "sessionId" in scope
    ? `/api/agent-sessions/${encodeURIComponent(scope.sessionId)}`
    : `/api/projects/${encodeURIComponent(scope.projectId)}`;
  const query = options?.refresh ? "?refresh=1" : "";
  const res = await authFetch(`${getApiBase()}${base}/agent-providers/${encodeURIComponent(agentType)}/models${query}`);
  if (!res.ok) throw new Error("Failed to load models");
  return res.json();
}

// ---- Agent CLI install (is the agent installed on a machine, and how to install it) ----
// Mirrors packages/vibedeckx/src/protocol/agent-install.ts — keep in step.

export interface AgentInstallMethod {
  id: string;
  label: string;
  /** The install command as shell text. */
  display: string;
  /** False when the machine lacks a command the installer needs (`missing`). */
  available: boolean;
  missing: string[];
}

export interface AgentInstallStatus {
  /** The CLI was found and reported its version. */
  installed: boolean;
  /** What was found. `version: null` with `installed: false`: the file is there but did not run. */
  binary?: { path: string; version: string | null };
  /** Only the methods for that machine's platform; may be empty. */
  methods: AgentInstallMethod[];
  docsUrl: string;
  /** Once installed (newer workers): the agent's login status on the machine. */
  auth?: AgentAuthStatus;
  /** The machine's worker can run the install from the card; otherwise the card is manual only. */
  canRun?: boolean;
  /** Installed, but below the version vibedeckx needs: the card offers an update (same installer). */
  outdated?: { minVersion: string };
  /**
   * Only for agents with an npm fallback. `available`: npx is on the machine.
   * `chosen`: the user picked npx over installing; sessions there run through
   * npx while there is no native binary.
   */
  npx?: { available: boolean; chosen: boolean };
}

export type AgentInstallFlowEvent =
  | { type: "output"; data: string }
  | {
      type: "done";
      result: "succeeded" | "failed" | "cancelled" | "timeout";
      binary?: { path: string; version: string | null };
      auth?: AgentAuthStatus;
      exitCode?: number | null;
      message?: string;
    };

export class AgentInstallStartError extends Error {
  /** `flowId`: on `install_in_progress`, the install already running — re-attach to it. */
  constructor(message: string, readonly code?: string, readonly flowId?: string) { super(message); }
}

/** Run the method's install command on the machine. Only the method id is sent. */
export async function startAgentInstallFlow(serverId: string, agentType: AgentType, methodId: string): Promise<{ flowId: string }> {
  const res = await authFetch(
    `${getApiBase()}/api/remote-servers/${encodeURIComponent(serverId)}/agent-install/${encodeURIComponent(agentType)}/flows`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ methodId }) },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new AgentInstallStartError(
      typeof data.error === "string" ? data.error : "Could not start the install",
      data.code,
      typeof data.flowId === "string" ? data.flowId : undefined,
    );
  }
  return { flowId: data.flowId };
}

/** Throws when the machine did not accept the cancel (the install keeps running). */
export async function cancelAgentInstallFlow(flowId: string): Promise<void> {
  const res = await authFetch(`${getApiBase()}/api/agent-install/flows/${encodeURIComponent(flowId)}`, { method: "DELETE" });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(typeof data.error === "string" ? data.error : "Could not cancel the install");
  }
}

/** Save, on the machine, whether this agent runs through npx while it is not installed. */
export async function setAgentNpxChoice(serverId: string, agentType: AgentType, chosen: boolean): Promise<void> {
  const res = await authFetch(
    `${getApiBase()}/api/remote-servers/${encodeURIComponent(serverId)}/agent-install/${encodeURIComponent(agentType)}/npx`,
    { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chosen }) },
  );
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(typeof data.error === "string" ? data.error : "Could not save the choice on the machine.");
  }
}

export async function getAgentInstallStatus(serverId: string, agentType: AgentType): Promise<AgentInstallStatus> {
  const res = await authFetch(
    `${getApiBase()}/api/remote-servers/${encodeURIComponent(serverId)}/agent-install/${encodeURIComponent(agentType)}`,
  );
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(typeof data.error === "string" ? data.error : "Could not check the machine.");
  }
  return res.json();
}

// ---- Agent CLI login (in-window sign-in on a machine) ----
// Mirrors packages/vibedeckx/src/protocol/agent-auth.ts — keep in step.

export interface AgentAuthMethod {
  id: string;
  label: string;
  /** False when it cannot be completed in-window. */
  available: boolean;
  /** An API-key method: ask for the key (labelled so) and send it with the start request. */
  secretInput?: { label: string };
}

export interface AgentAuthStatus {
  state: "ok" | "missing" | "expired" | "unknown";
  method?: string;
  account?: string;
  detail?: string;
}

/** Unknown step kinds must be treated as `raw_terminal`. */
export type AgentAuthStep =
  | { kind: "open_url"; id: string; url: string; code?: string; expiresAt?: number }
  | { kind: "ask_text"; id: string; label: string; secret: boolean }
  | { kind: "loopback_paste"; id: string; port: number }
  | { kind: "raw_terminal"; id: string };

export type AgentAuthFlowEvent =
  | { type: "steps"; steps: AgentAuthStep[] }
  | { type: "output"; data: string }
  | { type: "done"; result: "succeeded" | "failed" | "cancelled" | "timeout"; status: AgentAuthStatus; message?: string };

export class AgentAuthStartError extends Error {
  /** `flowId`: on `flow_in_progress`, the sign-in already running — re-attach to it. */
  constructor(message: string, readonly code?: string, readonly flowId?: string) { super(message); }
}

/**
 * The sign-in methods for an agent, and `manualCommand` — what a user runs in
 * a terminal on the machine to sign in by hand (e.g. "codex login").
 */
export async function getAgentAuthMethods(agentType: AgentType): Promise<{ methods: AgentAuthMethod[]; manualCommand?: string }> {
  const res = await authFetch(`${getApiBase()}/api/agent-auth/${encodeURIComponent(agentType)}/methods`);
  if (!res.ok) throw new Error("Failed to load sign-in methods");
  const data = await res.json();
  return { methods: data.methods, ...(typeof data.manualCommand === "string" ? { manualCommand: data.manualCommand } : {}) };
}

/**
 * `skipIfSignedIn`: when the agent already reports a login on that machine,
 * answer `alreadySignedIn` instead of running the login command. `secret`:
 * the API key for a `secretInput` method — relayed to the machine, never stored.
 */
export async function startAgentAuthFlow(
  serverId: string,
  agentType: AgentType,
  methodId: string,
  opts: { skipIfSignedIn?: boolean; secret?: string } = {},
): Promise<{ flowId: string } | { alreadySignedIn: true; status: AgentAuthStatus }> {
  const res = await authFetch(
    `${getApiBase()}/api/remote-servers/${encodeURIComponent(serverId)}/agent-auth/${encodeURIComponent(agentType)}/flows`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        methodId,
        ...(opts.skipIfSignedIn ? { skipIfSignedIn: true } : {}),
        ...(opts.secret !== undefined ? { secret: opts.secret } : {}),
      }),
    },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new AgentAuthStartError(
      typeof data.error === "string" ? data.error : "Could not start sign-in",
      data.code,
      typeof data.flowId === "string" ? data.flowId : undefined,
    );
  }
  if (data.alreadySignedIn === true) return { alreadySignedIn: true, status: data.status ?? { state: "ok" } };
  return { flowId: data.flowId };
}

/**
 * Answer an `ask_text` (a pasted code) or `loopback_paste` (the callback
 * address) step. `httpStatus`: for a callback, what the CLI on the machine
 * answered (>= 400: it refused that address). Throws with the machine's
 * reason when the input was not accepted.
 */
export async function submitAgentAuthInput(flowId: string, stepId: string, value: string): Promise<{ httpStatus?: number }> {
  const res = await authFetch(`${getApiBase()}/api/agent-auth/flows/${encodeURIComponent(flowId)}/input`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ stepId, value }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : "Couldn't send it to the machine.");
  return typeof data.httpStatus === "number" ? { httpStatus: data.httpStatus } : {};
}

/** Throws when the machine did not accept the cancel (the flow keeps running). */
export async function cancelAgentAuthFlow(flowId: string): Promise<void> {
  const res = await authFetch(`${getApiBase()}/api/agent-auth/flows/${encodeURIComponent(flowId)}`, { method: "DELETE" });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(typeof data.error === "string" ? data.error : "Could not cancel the sign-in");
  }
}

// ---- Notification inbox ----
// The server database is authoritative for both the list and the read state;
// `notification:created` SSE is only a low-latency hint that a new row exists.

export type NotificationKind =
  | "review_ready"
  | "session_result_ready"
  | "session_failed"
  | "workflow_failed"
  | "loop_done"
  | "commander_stalled"
  | "cross_remote_token_expired";

/** Server row shape — snake_case, exactly as `/api/notifications` returns it. */
export interface ServerNotification {
  id: string;
  kind: NotificationKind;
  project_id: string;
  branch: string | null;
  session_id: string | null;
  workflow_run_id: string | null;
  title: string;
  body: string | null;
  created_at: number;
  read_at: number | null;
}

export async function getNotifications(
  opts?: { unread?: boolean; limit?: number },
): Promise<ServerNotification[]> {
  const params = new URLSearchParams();
  if (opts?.unread) params.set("unread", "true");
  if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
  const query = params.toString();
  const res = await authFetch(`${getApiBase()}/api/notifications${query ? `?${query}` : ""}`);
  if (!res.ok) throw new Error(`Failed to fetch notifications: ${res.status}`);
  return (await res.json()).notifications;
}

export async function markNotificationRead(id: string): Promise<void> {
  const res = await authFetch(`${getApiBase()}/api/notifications/${encodeURIComponent(id)}/read`, {
    method: "PATCH",
  });
  if (!res.ok) throw new Error(`Failed to mark notification read: ${res.status}`);
}

export async function markAllNotificationsRead(): Promise<void> {
  const res = await authFetch(`${getApiBase()}/api/notifications/read-all`, { method: "POST" });
  if (!res.ok) throw new Error(`Failed to mark notifications read: ${res.status}`);
}

export async function sendApprovalResponse(sessionId: string, requestId: string, decision: string): Promise<void> {
  const res = await authFetch(`${getApiBase()}/api/agent-sessions/${sessionId}/approve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId, decision }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({ error: "Approval request failed" }));
    throw new Error(data.error || "Approval request failed");
  }
}

export async function translateText(text: string): Promise<{ translatedText: string; error?: string }> {
  try {
    const res = await authFetch(`${getApiBase()}/api/translate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    if (!res.ok) return { translatedText: text, error: "Translation failed" };
    return res.json();
  } catch {
    return { translatedText: text, error: "Translation failed" };
  }
}

// ============ Search Helpers ============

export type SearchCacheState = "cold" | "stale" | "fresh";
export interface SearchResultProject { id: string; name: string; path: string | null }
export interface SearchResultWorkspace { projectId: string; projectName: string; branch: string | null }
export interface SearchResultSession {
  sessionId: string; projectId: string; projectName: string; targetId: string;
  branch: string | null; title: string | null; lastActiveAt: number | null; favoritedAt: number | null;
}
export interface SearchResponse {
  projects: SearchResultProject[];
  workspaces: SearchResultWorkspace[];
  sessions: SearchResultSession[];
  // Recents mode (empty query) only: favorited sessions that didn't make the
  // recency cut in `sessions`. Always [] when a query term is present.
  favorites: SearchResultSession[];
  cacheState: SearchCacheState;
}

export async function searchAll(q: string, opts?: { signal?: AbortSignal }): Promise<SearchResponse> {
  const res = await authFetch(`${getApiBase()}/api/search?q=${encodeURIComponent(q)}`, { signal: opts?.signal });
  if (!res.ok) throw new Error(`searchAll failed: ${res.status}`);
  return res.json();
}

export type ContentSearchScope = "project" | "all";
export interface ContentSearchMatch {
  entryIndex: number;
  /** Tool name, or user / assistant / error / approval … */
  kind: string;
  excerpt: string;
}
export interface ContentSearchSession {
  id: string;
  projectId: string;
  projectName: string;
  targetId: string;
  branch: string | null;
  title: string | null;
  status: string;
  agentType: string | null;
  lastActiveAt: number | null;
  hitCount: number;
  matches: ContentSearchMatch[];
}
export interface ContentSearchResponse {
  sessions: ContentSearchSession[];
  truncated: boolean;
  incomplete: Array<{
    projectId: string;
    projectName: string;
    machineName: string;
    reason: "offline" | "worker too old" | "timed out" | "not searched" | "error";
  }>;
}

/** Full-text search over session transcripts. The query travels in the body. */
export async function searchSessionContent(
  body: { query: string; scope: ContentSearchScope; projectId?: string; maxSessions?: number },
  opts?: { signal?: AbortSignal },
): Promise<ContentSearchResponse> {
  const res = await authFetch(`${getApiBase()}/api/search/content`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: opts?.signal,
  });
  if (!res.ok) throw new Error(`searchSessionContent failed: ${res.status}`);
  return res.json();
}

export async function refreshSearchCache(): Promise<{ ok: boolean; cacheState: SearchCacheState }> {
  const res = await authFetch(`${getApiBase()}/api/search/refresh`, { method: "POST" });
  if (!res.ok) throw new Error(`refreshSearchCache failed: ${res.status}`);
  return res.json();
}

// ============ Agent Session Multi-Session Helpers ============

export interface BranchSessionSummary {
  id: string;
  status: string;
  title?: string | null;
  created_at: string;
  updated_at?: string;
  permission_mode?: string;
  agent_type?: string;
  model?: string | null;
  entry_count?: number;
  favorited_at?: number | null;
  branch?: string | null;
  projectId?: string;
  processAlive?: boolean;
}

// List all sessions for a (projectId, branch) pair
export async function listBranchSessions(
  projectId: string,
  branch: string | null
): Promise<{ sessions: BranchSessionSummary[] }> {
  // Main/default branch is represented by the empty-string sentinel ("") across
  // the system, so always send the param (empty for main) to keep the backend on
  // the branch-filtered query path rather than the unfiltered all-branches one.
  const qs = `?branch=${encodeURIComponent(branch ?? "")}`;
  const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/agent-sessions${qs}`);
  if (!res.ok) throw new Error(`listBranchSessions failed: ${res.status}`);
  return res.json();
}

/**
 * Resolve a `?session=` alias (lib/session-url-alias) to its full session id.
 * null when the project has no session with that alias, or more than one.
 * Other failures throw.
 */
export async function resolveSessionUrlAlias(
  projectId: string,
  alias: string,
): Promise<{ sessionId: string; branch: string | null } | null> {
  const res = await authFetch(
    `${getApiBase()}/api/projects/${encodeURIComponent(projectId)}/agent-sessions/by-url-alias/${encodeURIComponent(alias)}`,
  );
  if (res.status === 404 || res.status === 409 || res.status === 400) return null;
  if (!res.ok) throw new Error(`resolveSessionUrlAlias failed: ${res.status}`);
  return res.json();
}

// Deliberately minimal: a sidebar row's name, the workspace it hangs under,
// and its dot. No timestamp — the list arrives most-recently-active first.
export interface AliveSessionSummary {
  id: string;
  branch: string | null;
  title?: string | null;
  status: string;
}

/**
 * Every session in the project that currently holds a live agent process — one
 * request for the whole sidebar, instead of one per workspace. Rows come back
 * most recently active first.
 *
 * `complete: false` means the answer couldn't be enumerated (a remote worker
 * too old to serve the endpoint); the caller must fall back to
 * `listBranchSessions` per branch. A worker that is merely offline/erroring
 * REJECTS instead, so the caller keeps the rows it already has.
 */
export async function listAliveSessions(
  projectId: string
): Promise<{ sessions: AliveSessionSummary[]; complete: boolean }> {
  const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/agent-sessions/alive`);
  if (!res.ok) throw new Error(`listAliveSessions failed: ${res.status}`);
  return res.json();
}

// Explicitly create a new agent session (never reuses an existing one)
export async function createNewAgentSession(
  projectId: string,
  branch: string | null,
  permissionMode?: "plan" | "edit",
  agentType?: string,
  force?: boolean,
  model?: string | null,
): Promise<{
  session: { id: string; projectId: string; branch: string | null; status: string; permissionMode?: string; agentType?: string; model?: string | null; processAlive?: boolean };
  messages: unknown[];
}> {
  const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/agent-sessions/new`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ branch, permissionMode, agentType, force, model }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    if (res.status === 409 && body?.errorCode === "resident_limit_reached") {
      throw new ResidentLimitError(
        body.maxResidentAgentProcesses,
        Array.isArray(body.runningSessions) ? body.runningSessions : [],
      );
    }
    // A refusal that names its reason (the workspace is not on that remote,
    // say) is worth more than the status code.
    throw new Error(typeof body?.error === "string" ? body.error : `createNewAgentSession failed: ${res.status}`);
  }
  return res.json();
}

import type { ContentPart as LifecycleContentPart } from "@/hooks/use-agent-session";

// ============ Prepared-session lifecycle (design §9.1) ============
//
// A first send is a lifecycle operation with a stable key: `start` (text-only)
// or `prepare` → paste upload → `activate`. Every response carries `kind` and
// the row's lifecycle view; `session` is present only once the session is
// real (activated / replayed / uncertain), which is the moment the UI may
// cache, connect and select it. These helpers never throw on a lifecycle
// outcome — only on transport failure — so callers branch on `kind`.

export type LifecycleState = "pending_first_turn" | "active" | "activation_uncertain" | "expired";

export interface LifecycleView {
  sessionId: string;
  projectId: string;
  branch: string | null;
  state: LifecycleState;
  purpose: string;
  leaseHeld: boolean;
  activationKey: string | null;
  activationAttempt: number;
  activatedAt: number | null;
  activationErrorCode: string | null;
  userEntryIndex: number | null;
  expiredReason: string | null;
  expiredAt: number | null;
  pendingExpiresAt: number | null;
  remoteSessionId?: string;
  legacy?: boolean;
}

export type LifecycleKind =
  | "prepared" | "activated" | "replayed" | "uncertain" | "in_progress" | "cancelled" | "already_expired"
  | "idempotency_conflict" | "activation_conflict" | "activation_in_progress" | "not_pending"
  | "resident_limit" | "expired" | "not_found" | "retryable_failure" | "permanent_failure"
  | "workspace_unavailable" | "remote_unreachable";

export interface LifecycleSessionSummary {
  id: string;
  projectId: string;
  branch: string | null;
  status: string;
  permissionMode?: string;
  agentType?: string;
  model?: string | null;
  processAlive?: boolean;
}

export interface LifecycleResponse {
  status: number;
  kind: LifecycleKind;
  lifecycle?: LifecycleView;
  session?: LifecycleSessionSummary;
  error?: string;
  errorCode?: string;
  maxResidentAgentProcesses?: number;
  runningSessions?: RunningResidentSession[];
}

/** True for the outcomes that leave a real session behind. */
export function lifecycleSessionReady(kind: LifecycleKind): boolean {
  return kind === "activated" || kind === "replayed" || kind === "uncertain";
}

// Statuses a reverse proxy / CDN answers with when the origin itself is
// down or restarting (Cloudflare's 520–524 included): the request never
// reached a handler, or its outcome is unknown.
const GATEWAY_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524]);
/** Backoff between attempts; ~15s total rides out a routine server restart. */
export const LIFECYCLE_RETRY_DELAYS_MS = [500, 1000, 2000, 4000, 8000];
export const SERVER_UNREACHABLE_MESSAGE = "服务器暂时不可达，请稍后重试";

// Every lifecycle call is keyed (operationId / activationKey / session id),
// so the server replays rather than duplicates — retrying a gateway error
// or a dropped connection is safe even when the first attempt did land.
async function lifecycleRequest(url: string, method: string, body?: unknown): Promise<LifecycleResponse> {
  for (let attempt = 0; ; attempt++) {
    let res: Response | null = null;
    try {
      res = await authFetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      // Connection refused / reset: the same situation without a proxy in front.
    }
    const parsed = res ? await res.json().catch(() => ({})) : {};
    // The backend answers some refusals with 502/503 too (remote_unreachable,
    // retryable_failure) — those carry a `kind` and are real answers.
    if (res && typeof parsed?.kind === "string") {
      return { status: res.status, ...parsed } as LifecycleResponse;
    }
    const unreachable = res === null || GATEWAY_STATUSES.has(res.status);
    if (unreachable && attempt < LIFECYCLE_RETRY_DELAYS_MS.length) {
      await new Promise<void>((resolve) => setTimeout(resolve, LIFECYCLE_RETRY_DELAYS_MS[attempt]));
      continue;
    }
    if (unreachable) {
      throw new Error(res ? `${SERVER_UNREACHABLE_MESSAGE} (${res.status})` : SERVER_UNREACHABLE_MESSAGE);
    }
    throw new Error(`Lifecycle request failed: ${res!.status}${parsed?.error ? ` — ${parsed.error}` : ""}`);
  }
}

export interface StartAgentSessionRequest {
  operationId: string;
  sessionId?: string;
  branch: string | null;
  permissionMode?: "plan" | "edit";
  agentType?: string;
  model?: string | null;
  instruction: string | LifecycleContentPart[];
  force?: boolean;
  /** Cross-remote machines ticked in the composer before the session existed. */
  grantedRemoteIds?: string[];
}

/** prepare + activate in one round trip (§10.1 text-only first send). */
export function startAgentSession(projectId: string, body: StartAgentSessionRequest): Promise<LifecycleResponse> {
  return lifecycleRequest(`${getApiBase()}/api/projects/${projectId}/agent-sessions/start`, "POST", body);
}

export interface PrepareAgentSessionRequest {
  operationId: string;
  sessionId?: string;
  branch: string | null;
  permissionMode?: "plan" | "edit";
  agentType?: string;
  model?: string | null;
  purpose?: "interactive" | "interactive_upload";
  grantedRemoteIds?: string[];
}

/** Identity only — no process, invisible to every list — for the paste/upload first send. */
export function prepareAgentSession(projectId: string, body: PrepareAgentSessionRequest): Promise<LifecycleResponse> {
  return lifecycleRequest(`${getApiBase()}/api/projects/${projectId}/agent-sessions/prepare`, "POST", body);
}

export interface ActivateAgentSessionRequest {
  activationKey: string;
  instruction: string | LifecycleContentPart[];
  force?: boolean;
  /** The composer's declaration as of the send; the prepare-time one may be stale. */
  grantedRemoteIds?: string[];
}

export function activateAgentSession(sessionId: string, body: ActivateAgentSessionRequest): Promise<LifecycleResponse> {
  return lifecycleRequest(`${getApiBase()}/api/agent-sessions/${sessionId}/activate`, "POST", body);
}

export function cancelPreparedAgentSession(sessionId: string, reason: "cancelled" | "owner_failed" = "cancelled"): Promise<LifecycleResponse> {
  return lifecycleRequest(`${getApiBase()}/api/agent-sessions/${sessionId}/preparation`, "DELETE", { reason });
}

// ============ Cross-remote session grants ============

/** Mirror of packages/vibedeckx/src/project-references.ts. */
export type ProjectReferenceAccess = "local" | "cross_remote" | "needs_grant" | "unavailable";

/** Another of the user's projects, located relative to the machine this project's sessions run on. */
export interface ProjectReference {
  id: string;
  name: string;
  path: string;
  machine: string;
  machine_id: string;
  same_machine: boolean;
  access: ProjectReferenceAccess;
  machine_access: CrossRemoteAccess;
  machine_online: boolean;
}

export interface SessionRemoteGrant {
  id: string;
  name: string;
  access: CrossRemoteAccess;
  online: boolean;
}



export interface RunningResidentSession {
  id: string;
  projectId?: string;
  branch?: string | null;
  title?: string | null;
  lastActiveAt?: number;
}

export class ResidentLimitError extends Error {
  readonly maxResidentAgentProcesses: number;
  readonly runningSessions: RunningResidentSession[];

  constructor(maxResidentAgentProcesses: number, runningSessions: RunningResidentSession[]) {
    super("Resident agent process limit reached");
    this.name = "ResidentLimitError";
    this.maxResidentAgentProcesses = maxResidentAgentProcesses;
    this.runningSessions = runningSessions;
  }
}

export interface AgentProcessSettings {
  maxResidentAgentProcesses: number;
}

export const DEFAULT_AGENT_PROCESS_SETTINGS: AgentProcessSettings = {
  maxResidentAgentProcesses: 3,
};

export const AGENT_PROCESS_SETTINGS_LIMITS = {
  min: 1,
  max: 10,
} as const;

export async function getAgentProcessSettings(): Promise<AgentProcessSettings> {
  const res = await authFetch(`${getApiBase()}/api/settings/agent-processes`);
  if (!res.ok) throw new Error(`getAgentProcessSettings failed: ${res.status}`);
  return res.json();
}

export interface AgentProcessWorkerResult {
  remoteServerId: string;
  name: string;
  /** offline = re-pushed automatically on reconnect; error = save again to retry. */
  status: "applied" | "offline" | "error";
  detail?: string;
}

/** `workers` is absent when the server is itself a reverse-connect worker. */
export async function updateAgentProcessSettings(
  settings: AgentProcessSettings,
): Promise<AgentProcessSettings & { workers?: AgentProcessWorkerResult[] }> {
  const res = await authFetch(`${getApiBase()}/api/settings/agent-processes`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(settings),
  });
  if (!res.ok) throw new Error(`updateAgentProcessSettings failed: ${res.status}`);
  return res.json();
}

// ---- Agent defaults ----
// Which agent a new Agent-window conversation starts with. Per user.

export type AgentDefaultMode = "last" | "fixed";

export interface AgentDefaultsSettings {
  mode: AgentDefaultMode;
  fixedAgentType: AgentType;
  /** Agent of the conversation last started (or switched) by hand; null until then. */
  lastUsedAgentType: AgentType | null;
}

export async function getAgentDefaults(): Promise<AgentDefaultsSettings> {
  const res = await authFetch(`${getApiBase()}/api/settings/agent-defaults`);
  if (!res.ok) throw new Error(`getAgentDefaults failed: ${res.status}`);
  return res.json();
}

export async function updateAgentDefaults(
  patch: Partial<Pick<AgentDefaultsSettings, "mode" | "fixedAgentType">>,
): Promise<AgentDefaultsSettings> {
  const res = await authFetch(`${getApiBase()}/api/settings/agent-defaults`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw new Error(`updateAgentDefaults failed: ${res.status}`);
  return res.json();
}

export async function recordLastUsedAgent(agentType: AgentType): Promise<AgentDefaultsSettings> {
  const res = await authFetch(`${getApiBase()}/api/settings/agent-defaults/last-used`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agentType }),
  });
  if (!res.ok) throw new Error(`recordLastUsedAgent failed: ${res.status}`);
  return res.json();
}

// ---- Session retention ----
// Deletes sessions that have been inactive past the window, unless favorited.
// One global value for the whole deployment; the server fans it out to every
// worker, because a session is deleted by the machine that holds it.

export interface SessionRetentionSettings {
  /** null = retention off (the default). */
  days: number | null;
  /** Prefill for the input when the operator first turns retention on. */
  suggestedDays: number;
  minDays: number;
  maxDays: number;
}

/** Per-worker outcome of pushing the window down the tunnel. */
export interface SessionRetentionWorkerResult {
  remoteServerId: string;
  name: string;
  status: "applied" | "needs_upgrade" | "unreachable" | "error";
  detail?: string;
}

export async function getSessionRetentionSettings(): Promise<SessionRetentionSettings> {
  const res = await authFetch(`${getApiBase()}/api/settings/session-retention`);
  if (!res.ok) throw new Error(`getSessionRetentionSettings failed: ${res.status}`);
  return res.json();
}

export async function updateSessionRetentionSettings(
  days: number | null,
): Promise<{ days: number | null; workers: SessionRetentionWorkerResult[] }> {
  const res = await authFetch(`${getApiBase()}/api/settings/session-retention`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ days }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error ?? `updateSessionRetentionSettings failed: ${res.status}`);
  }
  return res.json();
}

// Branch an agent session: creates a new session that copies the source
// session's conversation history ("Branch - <title>"). Optionally switches
// the coding agent for the new session.
export async function branchAgentSession(
  sessionId: string,
  agentType?: string,
  upToEntryIndex?: number
): Promise<{
  session: { id: string; projectId: string; branch: string | null; status: string; permissionMode?: string; agentType?: string; title?: string | null };
  messages: unknown[];
}> {
  const res = await authFetch(`${getApiBase()}/api/agent-sessions/${sessionId}/branch`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agentType, upToEntryIndex }),
  });
  if (!res.ok) throw new Error(`branchAgentSession failed: ${res.status}`);
  return res.json();
}

// Send a text message into an arbitrary agent session (send-back: a branch
// posting a turn's answer into its parent). Works for local and remote-
// prefixed ids alike — the backend /message route owns the proxying. A 404
// means the target session no longer exists (e.g. reclaimed by retention).
export async function sendAgentSessionMessage(sessionId: string, content: string): Promise<void> {
  const res = await authFetch(`${getApiBase()}/api/agent-sessions/${sessionId}/message`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const detail = typeof body?.error === "string" ? ` — ${body.error}` : "";
    throw new Error(`sendAgentSessionMessage failed: ${res.status}${detail}`);
  }
}

// Rename (or clear) the title of an agent session
export async function renameSession(sessionId: string, title: string | null): Promise<void> {
  const res = await authFetch(`${getApiBase()}/api/agent-sessions/${sessionId}/title`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title }),
  });
  if (!res.ok) throw new Error(`renameSession failed: ${res.status}`);
}

// Delete an agent session
export async function deleteSession(sessionId: string): Promise<void> {
  const res = await authFetch(`${getApiBase()}/api/agent-sessions/${sessionId}`, {
    method: "DELETE",
  });
  if (!res.ok) throw new Error(`deleteSession failed: ${res.status}`);
}

// Mark or unmark an agent session as favorited
export async function setSessionFavorited(sessionId: string, favorited: boolean): Promise<void> {
  const res = await authFetch(`${getApiBase()}/api/agent-sessions/${sessionId}/favorite`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ favorited }),
  });
  if (!res.ok) throw new Error(`setSessionFavorited failed: ${res.status}`);
}

/**
 * Vouch for a background task: stop counting it toward the park deadline, so
 * the turn is not force-closed on its account and the session keeps its
 * resident-process shield.
 *
 * A worker older than the route 404s; the caller treats that as "this session
 * has no deadline to defuse" rather than an error.
 */
export async function keepBackgroundTaskRunning(sessionId: string, taskId: string): Promise<void> {
  const res = await authFetch(
    `${getApiBase()}/api/agent-sessions/${sessionId}/background-tasks/${encodeURIComponent(taskId)}/keep`,
    { method: "POST" },
  );
  if (!res.ok && res.status !== 404) throw new Error(`keepBackgroundTaskRunning failed: ${res.status}`);
}

/**
 * Ask the agent to stop one background task.
 *
 * Returns false when the agent has no such primitive (501, Codex) or the
 * worker predates the route (404) — the caller then points at stopping the
 * session, which always works.
 */
export async function stopBackgroundTask(sessionId: string, taskId: string): Promise<boolean> {
  const res = await authFetch(
    `${getApiBase()}/api/agent-sessions/${sessionId}/background-tasks/${encodeURIComponent(taskId)}/stop`,
    { method: "POST" },
  );
  if (res.status === 501 || res.status === 404) return false;
  if (!res.ok) throw new Error(`stopBackgroundTask failed: ${res.status}`);
  return true;
}

// ============ Workflow Runs (agent-review loop) ============

/**
 * A background task the agent launched that is still running. Mirrors the
 * backend ledger: `local_bash` is a real OS process, `local_agent` is a
 * subagent running inside the same CLI process — so "N background processes"
 * is only an honest label for the former.
 *
 * These outlive the turn that started them, and Claude Code does not bound
 * their runtime, so a task with a faulty exit condition can run indefinitely
 * while the session sits at "running" with no visible explanation.
 */
export interface BackgroundTask {
  taskId: string;
  taskType?: string;
  description?: string;
  /** Epoch ms, stamped when the server first saw the task. */
  startedAt: number;
  /**
   * The user vouched for this one ("keep running"), so it no longer pressures
   * the session: no park deadline, and it keeps shielding the session from
   * being reclaimed.
   */
  sanctioned?: boolean;
}

export interface WorkflowRun {
  id: string;
  project_id: string;
  branch: string | null;
  source_session_id: string;
  source_turn_end_index: number;
  reviewer_session_id: string | null;
  review_focus: string | null;
  review_target: string | null;
  feedback_snapshot: string | null;
  /**
   * `waiting_rereview` = review-loop gate: the source finished applying the
   * feedback and the NEXT round's run waits for the user to confirm the
   * re-review (no reviewer bound yet) or end the loop.
   */
  /**
   * Repeat loop (`kind: "repeat"`) adds `running_task` (the iteration's session
   * is working) and `waiting_resume` (the loop stopped and needs a human — the
   * reason is in `error`).
   */
  status: "preparing" | "waiting_reviewer" | "waiting_feedback" | "discussing" | "sending_feedback" | "waiting_rereview" | "running_task" | "waiting_resume" | "completed" | "cancelled" | "failed";
  error: string | null;
  /**
   * Review loop fields — absent from workers that predate loops, so every
   * reader must treat undefined like null / round 1 (a single-pass review).
   */
  loop_id?: string | null;
  round?: number;
  max_rounds?: number | null;
  /** 1 once the user stepped into the loop (messaged a side): every later gate waits for them. */
  loop_manual?: number;
  /** Reviewer's closing verdict, parsed by exact match; null/undefined = none or unrecognised. */
  verdict?: WorkflowVerdict | null;
  /** Absent (older workers) = "review". A `repeat` run is one iteration of a repeat-until-done loop. */
  kind?: "review" | "repeat";
  /** JSON `RepeatLoopParams` — see `repeatLoopParams()`. */
  params?: string | null;
  outcome_status?: "continue" | "done" | "blocked" | null;
  /**
   * The run's open dispatch step, from the run list only (absent on WS frames
   * and from older workers). `kind` is a step kind today — `feedback` with
   * role `source` = the source session is applying the review.
   */
  current_step?: { kind: string; role: string; session_id: string } | null;
  created_at: string;
  updated_at: string;
}

export type WorkflowVerdict = "ship" | "needs-changes" | "cannot-verify";
export type WorkflowGateAction = "approve" | "cancel" | "finalize" | "accept" | "rereview" | "pause" | "resume";

/** A review run's params (server: `ReviewRunParams` in workflow-engine.ts). */
export function reviewRunParams(run: Pick<WorkflowRun, "kind" | "params">): { stopAfterCurrent?: boolean } {
  if (run.kind === "repeat" || !run.params) return {};
  try {
    const parsed: unknown = JSON.parse(run.params);
    return parsed && typeof parsed === "object" ? parsed as { stopAfterCurrent?: boolean } : {};
  } catch {
    return {};
  }
}

/** The part of a repeat loop's params the UI reads (server: workflow-repeat-loop.ts). */
export interface RepeatLoopParams {
  name: string;
  prompt: string;
  maxIterations: number;
  maxMinutes: number;
  checkCommand?: string | null;
  /** Previous iteration's session — the one a gate's reason is about. */
  prevSessionId?: string | null;
  prevItem?: string | null;
  remaining?: string | null;
  /** Every `Item:` a completed iteration reported, in order — the loop's progress ledger. Absent until the first one. */
  doneItems?: string[];
  stopAfterCurrent?: boolean;
  /** Gate only: this iteration could not start (no session exists for it), as opposed to the previous one having ended. */
  dispatchFailed?: boolean;
  /** Where the instruction came from (New loop preset); absent on loops started by older workers. */
  preset?: LoopPresetMeta | null;
  /** Each iteration closes with a `Handoff:` note the engine passes to the next. */
  handoff?: boolean;
  /** The latest note — what the next iteration is (or was) handed. Null until one is written. */
  handoffNote?: string | null;
  /** Gate only: epoch ms the engine resumes the loop on its own. Absent = not scheduled. */
  resumeAt?: number | null;
}

/** The hub refused a batch task create — none of its tasks were created. */
export class TaskBatchRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskBatchRejectedError";
  }
}

/** A refused workflow request; `code` is the server's machine-readable reason (e.g. "worker_unsupported"). */
export class WorkflowRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | undefined,
  ) {
    super(message);
    this.name = "WorkflowRequestError";
  }
}

async function workflowRequestError(res: Response, fallback: string): Promise<WorkflowRequestError> {
  const body = (await res.json().catch(() => null)) as { error?: string; code?: string } | null;
  return new WorkflowRequestError(body?.error || fallback, res.status, body?.code);
}
export function repeatLoopParams(run: Pick<WorkflowRun, "params">): RepeatLoopParams | null {
  if (!run.params) return null;
  try { return JSON.parse(run.params) as RepeatLoopParams; } catch { return null; }
}
export const REPEAT_LOOP_DEFAULT_ITERATIONS = 20;
export const REPEAT_LOOP_MAX_ITERATIONS = 200;
export const REPEAT_LOOP_DEFAULT_MINUTES = 240;
export const REPEAT_LOOP_MAX_MINUTES = 24 * 60;
export const REVIEW_LOOP_DEFAULT_ROUNDS = 3;
export const REVIEW_LOOP_MAX_ROUNDS = 10;

export interface ReviewerCandidate {
  available: boolean;
  sessionId: string | null;
  title: string | null;
  agentType: AgentType | null;
  /** Epoch ms of the reviewer session's last activity; absent from older workers. */
  lastActiveAt?: number | null;
  reason:
    | "deleted"
    | "project-mismatch"
    | "branch-mismatch"
    | "running"
    | "busy"
    | "unsupported-agent"
    | "unavailable"
    | null;
}

export const api = {
  async getConfig(): Promise<AppConfig> {
    // Revalidate the persisted config once per page load and share that single
    // request across every consumer (AuthWrapper, UserMenu, GlobalEventStream…).
    // The resolved promise is cached for the page session so consumers mounting
    // in different waves reuse it instead of each firing their own /api/config;
    // a fresh load re-initializes this module and revalidates again. On failure
    // we clear it so a later caller can retry rather than inheriting the error.
    if (_configInFlight) return _configInFlight;
    _configInFlight = (async () => {
      try {
        const res = await fetch(`${getApiBase()}/api/config`);
        const data = (await res.json()) as AppConfig;
        _cachedConfig = data;
        persistConfig(data);
        return data;
      } catch (err) {
        _configInFlight = null;
        throw err;
      }
    })();
    return _configInFlight;
  },

  async getProjects(): Promise<Project[]> {
    const res = await authFetch(`${getApiBase()}/api/projects`);
    if (!res.ok) {
      throw new Error(`Failed to fetch projects: ${res.status}`);
    }
    const data = await res.json();
    return data.projects;
  },

  async getProject(id: string): Promise<Project> {
    const res = await authFetch(`${getApiBase()}/api/projects/${id}`);
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to load project"));
    }
    const data = await res.json();
    return data.project;
  },

  async createProject(opts: {
    name: string;
    remotePath?: string;
    agentMode?: string;
    executorMode?: string;
  }): Promise<Project> {
    const res = await authFetch(`${getApiBase()}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to create project"));
    }
    const data = await res.json();
    return data.project;
  },

  async updateProject(
    id: string,
    opts: {
      name?: string;
      remotePath?: string | null;
      agentMode?: string;
      executorMode?: string;
    }
  ): Promise<Project> {
    const res = await authFetch(`${getApiBase()}/api/projects/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to update project"));
    }
    const data = await res.json();
    return data.project;
  },

  async getProjectDeleteSummary(id: string): Promise<ProjectDeleteSummary> {
    const res = await authFetch(`${getApiBase()}/api/projects/${id}/delete-summary`);
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error(body?.error ?? `Failed to load project summary (${res.status})`);
    }
    return res.json();
  },

  async deleteProject(id: string): Promise<void> {
    const res = await authFetch(`${getApiBase()}/api/projects/${id}`, {
      method: "DELETE",
    });
    if (res.ok) return;
    const body = await res.json().catch(() => null);
    if (res.status === 409 && body?.errorCode === "project-busy") {
      throw new ProjectDeleteBusyError(body as ProjectBusyBody);
    }
    throw new Error(body?.error ?? `Failed to delete project (${res.status})`);
  },

  async getProjectFiles(id: string): Promise<DirectoryEntry[]> {
    const res = await authFetch(`${getApiBase()}/api/projects/${id}/files`);
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to get project files"));
    }
    const data = await res.json();
    return data.files;
  },

  // `target` names one machine: a remote server id, or legacy "remote".
  async getProjectBranches(id: string, target?: string): Promise<string[]> {
    try {
      const params = new URLSearchParams();
      if (target) params.set("target", target);
      const query = params.toString() ? `?${params.toString()}` : "";
      const res = await authFetch(`${getApiBase()}/api/projects/${id}/branches${query}`);
      if (!res.ok) return [];
      const data = await res.json();
      return data.branches ?? [];
    } catch {
      return [];
    }
  },

  async getProjectWorktrees(id: string, target?: string, signal?: AbortSignal): Promise<Worktree[]> {
    return (await api.getProjectWorktreeList(id, target, signal)).worktrees;
  },

  /**
   * The list with what the server says about its own reliability: `stale`
   * names the current remote when it could not be asked (the list is the
   * hub's record, not that machine's Git), and `activeRemoteInvalid` says
   * sessions target a remote the project no longer has.
   */
  async getProjectWorktreeList(id: string, target?: string, signal?: AbortSignal): Promise<WorktreeList> {
    const params = new URLSearchParams();
    if (target) params.set("target", target);
    const query = params.toString() ? `?${params.toString()}` : "";
    const res = await authFetch(`${getApiBase()}/api/projects/${id}/worktrees${query}`, { signal });
    if (!res.ok) {
      // Throw instead of fabricating a root-only list: callers must be able
      // to tell "the server says there is only main" from "the fetch failed"
      // (useWorktrees keeps failed results non-authoritative).
      throw new Error(`Failed to fetch worktrees: ${res.status}`);
    }
    const data = await res.json();
    return {
      worktrees: data.worktrees,
      ...(data.stale ? { stale: data.stale } : {}),
      ...(data.activeRemoteInvalid ? { activeRemoteInvalid: true } : {}),
    };
  },

  /**
   * The hub's own record of the list, answered without asking the machine —
   * a first paint while the full list (above) waits on the tunnel and Git.
   * Provisional: no Git facts, possibly short a workspace made outside the
   * app. Null when the hub has no record yet (or the request failed): the
   * caller simply waits for the full list.
   */
  async getProjectWorktreeRegistryList(id: string, signal?: AbortSignal): Promise<Worktree[] | null> {
    const res = await authFetch(`${getApiBase()}/api/projects/${id}/worktrees?source=registry`, { signal });
    if (!res.ok) return null;
    const data = await res.json();
    // A server that predates `source=registry` ignores it and sends the full
    // list; without the marker it is not this answer, so don't treat it as one.
    return data.provisional === true && Array.isArray(data.worktrees) ? data.worktrees : null;
  },

  /**
   * Ask every linked machine whether it has `branch` right now. Null on a
   * server that predates the route, so the caller can fall back to what the
   * worktree list already said.
   */
  async getWorktreeMachines(
    id: string,
    branch: string,
    signal?: AbortSignal,
  ): Promise<{ branch: string; machines: WorkspaceMachineCheck[] } | null> {
    const params = new URLSearchParams({ branch });
    const res = await authFetch(`${getApiBase()}/api/projects/${id}/worktrees/machines?${params.toString()}`, { signal });
    if (res.status === 404) return null;
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(error.error || `Failed to check machines: ${res.status}`);
    }
    return res.json();
  },

  /** Adopt `branch` as the main workspace's expected branch, clearing its drift warning. */
  async anchorRootWorkspace(id: string, branch: string, target?: string): Promise<string> {
    const res = await authFetch(`${getApiBase()}/api/projects/${id}/worktrees/anchor`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ branch, ...(target ? { target } : {}) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? "Failed to anchor workspace");
    return data.expectedBranch;
  },

  /**
   * Re-anchor the main workspace to `branch` regardless of what is checked out
   * there — the branch it now differs from shows up as drift, which the user
   * resolves with Git on their own terms.
   */
  async setRootWorkspaceBranch(id: string, branch: string, target?: string): Promise<string> {
    const res = await authFetch(`${getApiBase()}/api/projects/${id}/worktrees/anchor-branch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ branch, ...(target ? { target } : {}) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? "Failed to change workspace branch");
    return data.expectedBranch;
  },

  async getMergeStatus(id: string, comparisons: MergeComparison[]): Promise<MergeStatusBatchResult> {
    try {
      const res = await authFetch(`${getApiBase()}/api/projects/${id}/branches/merge-status`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ comparisons }),
      });
      if (!res.ok) return { ok: false, status: res.status };
      const data = await res.json();
      return { ok: true, repository: data.repository, entries: data.entries ?? [] };
    } catch {
      return { ok: false, status: 0 };
    }
  },

  async setMergeTarget(
    projectId: string,
    branch: string,
    target: string | null,
    opts?: { ifAbsent?: boolean },
  ): Promise<boolean> {
    try {
      const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/branches/merge-target`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          branch,
          target,
          ...(opts?.ifAbsent ? { ifAbsent: true } : {}),
        }),
      });
      return res.ok;
    } catch {
      return false;
    }
  },

  async createWorktree(
    projectId: string,
    branchName: string,
    targets?: WorktreeTarget[],
    // One base branch for every picked machine: the server cuts the new branch
    // from it wherever the branch does not already exist.
    baseBranch?: string
  ): Promise<WorktreeCreateResult> {
    const body: { branchName: string; targets?: WorktreeTarget[]; baseBranch?: string } = { branchName };
    if (targets && targets.length > 0) {
      body.targets = targets;
    }
    if (baseBranch) body.baseBranch = baseBranch;
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/worktrees`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    // Accept 207 as partial success
    if (!res.ok && res.status !== 207) {
      const error = await errorBody(res, "Failed to create worktree");
      // An all-targets failure carries the per-target reasons; keep them.
      throw new Error(appendTargetFailures(error.error, error.results));
    }
    const data = await res.json();
    return {
      worktree: data.worktree,
      results: data.results,
      partialSuccess: res.status === 207,
    };
  },

  async deleteWorktree(projectId: string, branch: string): Promise<WorktreeDeleteResult> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/worktrees`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ branch }),
    });
    // Accept 207 as partial success
    if (!res.ok && res.status !== 207) {
      const error = await errorBody(res, "Failed to delete worktree");
      throw new Error(appendTargetFailures(error.error, error.results));
    }
    const data = await res.json();
    return {
      success: data.success,
      results: data.results,
      branchRetained: data.branchRetained,
      partialSuccess: res.status === 207,
    };
  },

  // Executor API
  // `branch` scopes the list to one workspace; the "" main-workspace sentinel
  // is a real value here, so only `undefined` means "every executor".
  async getExecutors(projectId: string, branch?: string | null): Promise<Executor[]> {
    const params = new URLSearchParams();
    if (branch !== undefined && branch !== null) params.set("branch", branch);
    const query = params.toString() ? `?${params.toString()}` : "";
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/executors${query}`);
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to get executors"));
    }
    const data = await res.json();
    return data.executors;
  },

  /** The ready-made executors offered by "Select from presets". */
  async getExecutorPresets(): Promise<ExecutorPreset[]> {
    const res = await authFetch(`${getApiBase()}/api/executor-presets`);
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to load presets"));
    }
    const data = await res.json();
    return data.presets;
  },

  async createExecutor(
    projectId: string,
    opts: { name: string; command: string; executor_type?: ExecutorType; prompt_provider?: PromptProvider | null; cwd?: string; pty?: boolean; lifecycle?: ExecutorLifecycle; branch: string }
  ): Promise<Executor> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/executors`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to create executor"));
    }
    const data = await res.json();
    return data.executor;
  },

  async updateExecutor(
    id: string,
    opts: { name?: string; command?: string; executor_type?: ExecutorType; prompt_provider?: PromptProvider | null; cwd?: string | null; pty?: boolean; lifecycle?: ExecutorLifecycle; target?: string; disabled?: boolean }
  ): Promise<Executor> {
    const res = await authFetch(`${getApiBase()}/api/executors/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to update executor"));
    }
    const data = await res.json();
    return data.executor;
  },

  async deleteExecutor(id: string): Promise<void> {
    const res = await authFetch(`${getApiBase()}/api/executors/${id}`, {
      method: "DELETE",
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to delete executor"));
    }
  },

  async reorderExecutors(projectId: string, orderedIds: string[], branch: string): Promise<void> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/executors/reorder`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orderedIds, branch }),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to reorder executors"));
    }
  },

  // Process Control API
  // No branch: the server derives the working directory from the executor's
  // own workspace, so a stale selection here can't run it somewhere else.
  async getExecutorDeliveries(projectId: string): Promise<ExecutorDelivery[]> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/executor-deliveries`);
    if (!res.ok) throw new Error(`Failed to load executor deliveries (${res.status})`);
    const data = await res.json() as { deliveries: ExecutorDelivery[] };
    return data.deliveries;
  },

  /**
   * `retryProcessId`: re-send only that pending start (a delivery notice's
   * "Retry now"); the server answers 409 `retry_ended` instead of starting
   * anew when it is no longer pending.
   */
  async startExecutor(executorId: string, target?: string, retryProcessId?: string): Promise<string> {
    const res = await authFetch(`${getApiBase()}/api/executors/${executorId}/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target, ...(retryProcessId ? { retryProcessId } : {}) }),
    });
    if (!res.ok) throw await ExecutorProcessRequestError.fromResponse(res);
    const data = await res.json();
    return data.processId;
  },

  async stopProcess(processId: string): Promise<void> {
    const res = await authFetch(`${getApiBase()}/api/executor-processes/${processId}/stop`, {
      method: "POST",
    });
    if (!res.ok) throw await ExecutorProcessRequestError.fromResponse(res);
  },

  async getRunningProcesses(): Promise<ExecutorProcess[]> {
    const res = await authFetch(`${getApiBase()}/api/executor-processes/running`);
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to get running processes"));
    }
    const data = await res.json();
    return data.processes;
  },

  /** `machineId` picks one of the project's machines; omitted = the primary one. */
  async getDiff(projectId: string, branch?: string | null, commit?: string | null, compareTo?: string | null, machineId?: string | null): Promise<DiffResponse> {
    const params = new URLSearchParams();
    if (branch) {
      params.set('branch', branch);
    }
    if (commit) {
      params.set('commit', commit);
    }
    if (compareTo) {
      params.set('compareTo', compareTo);
    }
    if (machineId) {
      params.set('target', machineId);
    }
    const query = params.toString() ? `?${params.toString()}` : '';
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/diff${query}`);
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to get diff"));
    }
    return res.json();
  },

  async getCommits(projectId: string, branch?: string | null, limit?: number, machineId?: string | null): Promise<CommitEntry[]> {
    const params = new URLSearchParams();
    if (branch) {
      params.set('branch', branch);
    }
    if (limit) {
      params.set('limit', String(limit));
    }
    if (machineId) {
      params.set('target', machineId);
    }
    const query = params.toString() ? `?${params.toString()}` : '';
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/commits${query}`);
    if (!res.ok) {
      return [];
    }
    const data = await res.json();
    return Array.isArray(data?.commits) ? data.commits : [];
  },

  async browseRemoteServerDirectory(serverId: string, path?: string): Promise<RemoteBrowseResponse> {
    const res = await authFetch(`${getApiBase()}/api/remote-servers/${serverId}/browse`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to browse directory"));
    }
    return res.json();
  },

  async createRemoteServerDirectory(
    serverId: string,
    parentPath: string,
    name: string
  ): Promise<RemoteBrowseItem> {
    const res = await authFetch(`${getApiBase()}/api/remote-servers/${serverId}/mkdir`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ parentPath, name }),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to create directory"));
    }
    return res.json();
  },

  async updateProjectMode(
    id: string,
    field: 'agentMode' | 'executorMode',
    mode: string
  ): Promise<Project> {
    return this.updateProject(id, { [field]: mode });
  },

  // Task API
  async getTasks(projectId: string, opts?: { includeArchived?: boolean }): Promise<Task[]> {
    const qs = opts?.includeArchived ? "?includeArchived=true" : "";
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/tasks${qs}`);
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to get tasks"));
    }
    const data = await res.json();
    return data.tasks;
  },

  async getTask(projectId: string, taskId: string): Promise<Task> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/tasks/${taskId}`);
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(error.error ?? `Failed to fetch task: ${res.status}`);
    }
    return (await res.json()).task;
  },

  async createTask(
    projectId: string,
    opts: { title?: string; description: string; status?: TaskStatus; priority?: TaskPriority; assigned_branch?: string | null; source?: TaskSourceInput; parent_id?: string | null }
  ): Promise<Task> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to create task"));
    }
    const data = await res.json();
    return data.task;
  },

  /**
   * Several tasks in one go, filed in list order; all or nothing. Results are
   * in input order. Throws TaskBatchRejectedError only when the hub itself
   * refused the batch; any other error leaves the outcome unknown.
   */
  async createTasks(
    projectId: string,
    tasks: Array<{ title?: string; description: string; priority?: TaskPriority; source?: TaskSourceInput; parent_id?: string | null }>
  ): Promise<Task[]> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/tasks/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tasks }),
    });
    if (!res.ok) {
      // Only a 4xx is a refusal before anything was inserted. A 5xx may come
      // from a gateway after the hub committed — whatever its body says.
      const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
      const message = typeof body?.error === "string" ? body.error : `Request failed (${res.status})`;
      if (res.status < 500) throw new TaskBatchRejectedError(message);
      throw new Error(message);
    }
    const data = await res.json();
    return data.tasks;
  },

  /**
   * Several task patches in one go; all or nothing. Results are in input
   * order. Throws TaskBatchRejectedError only when the hub itself refused the
   * batch; any other error leaves the outcome unknown.
   */
  async updateTasks(
    projectId: string,
    updates: Array<{ id: string; title?: string; description?: string | null; status?: TaskStatus; priority?: TaskPriority; parent_id?: string | null }>
  ): Promise<Task[]> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/tasks/batch`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ updates }),
    });
    if (!res.ok) {
      // As in createTasks: only a 4xx is a refusal before anything changed.
      const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
      const message = typeof body?.error === "string" ? body.error : `Request failed (${res.status})`;
      if (res.status < 500) throw new TaskBatchRejectedError(message);
      throw new Error(message);
    }
    const data = await res.json();
    return data.tasks;
  },

  async updateTask(
    id: string,
    opts: { title?: string; description?: string | null; status?: TaskStatus; priority?: TaskPriority; assigned_branch?: string | null; position?: number; parent_id?: string | null }
  ): Promise<Task> {
    const res = await authFetch(`${getApiBase()}/api/tasks/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to update task"));
    }
    const data = await res.json();
    return data.task;
  },

  async deleteTask(id: string): Promise<void> {
    const res = await authFetch(`${getApiBase()}/api/tasks/${id}`, {
      method: "DELETE",
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to delete task"));
    }
  },

  async archiveTask(id: string): Promise<Task> {
    const res = await authFetch(`${getApiBase()}/api/tasks/${id}/archive`, { method: "POST" });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to archive task"));
    }
    const data = await res.json();
    return data.task;
  },

  async unarchiveTask(id: string): Promise<Task> {
    const res = await authFetch(`${getApiBase()}/api/tasks/${id}/unarchive`, { method: "POST" });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to unarchive task"));
    }
    const data = await res.json();
    return data.task;
  },

  async reorderTasks(projectId: string, orderedIds: string[]): Promise<void> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/tasks/reorder`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orderedIds }),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to reorder tasks"));
    }
  },

  async getRules(projectId: string, branch: string | null): Promise<Rule[]> {
    const params = new URLSearchParams();
    if (branch) params.set("branch", branch);
    const qs = params.toString();
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/rules${qs ? `?${qs}` : ""}`);
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to get rules"));
    }
    const data = await res.json();
    return data.rules;
  },

  async createRule(
    projectId: string,
    opts: { branch: string | null; name: string; content: string; enabled?: boolean }
  ): Promise<Rule> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/rules`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to create rule"));
    }
    const data = await res.json();
    return data.rule;
  },

  async updateRule(
    id: string,
    opts: { name?: string; content?: string; enabled?: boolean; position?: number }
  ): Promise<Rule> {
    const res = await authFetch(`${getApiBase()}/api/rules/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to update rule"));
    }
    const data = await res.json();
    return data.rule;
  },

  async deleteRule(id: string): Promise<void> {
    const res = await authFetch(`${getApiBase()}/api/rules/${id}`, {
      method: "DELETE",
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to delete rule"));
    }
  },

  async getCommands(projectId: string, branch: string | null): Promise<Command[]> {
    const params = new URLSearchParams();
    if (branch) params.set("branch", branch);
    const qs = params.toString();
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/commands${qs ? `?${qs}` : ""}`);
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to get commands"));
    }
    const data = await res.json();
    return data.commands;
  },

  async createCommand(
    projectId: string,
    opts: { branch: string | null; name: string; content: string }
  ): Promise<Command> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/commands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to create command"));
    }
    const data = await res.json();
    return data.command;
  },

  async updateCommand(
    id: string,
    opts: { name?: string; content?: string; position?: number }
  ): Promise<Command> {
    const res = await authFetch(`${getApiBase()}/api/commands/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to update command"));
    }
    const data = await res.json();
    return data.command;
  },

  async deleteCommand(id: string): Promise<void> {
    const res = await authFetch(`${getApiBase()}/api/commands/${id}`, {
      method: "DELETE",
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to delete command"));
    }
  },

  async getSchedules(projectId: string): Promise<Schedule[]> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/schedules`);
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to get schedules"));
    }
    const data = await res.json();
    return data.schedules;
  },

  async createSchedule(projectId: string, opts: ScheduleInput): Promise<Schedule> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to create schedule"));
    }
    const data = await res.json();
    return data.schedule;
  },

  async updateSchedule(id: string, opts: Partial<ScheduleInput>): Promise<Schedule> {
    const res = await authFetch(`${getApiBase()}/api/schedules/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to update schedule"));
    }
    const data = await res.json();
    return data.schedule;
  },

  async deleteSchedule(id: string): Promise<void> {
    const res = await authFetch(`${getApiBase()}/api/schedules/${id}`, { method: "DELETE" });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to delete schedule"));
    }
  },

  async runScheduleNow(
    id: string,
    request: { requestId: string; runId: string; sourceRunId?: string },
  ): Promise<{ runId: string; replay?: boolean; status?: ScheduleRun["status"] }> {
    const res = await authFetch(`${getApiBase()}/api/schedules/${id}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
    if (!res.ok) {
      const error = await errorBody(res, "Failed to run schedule now");
      throw Object.assign(new Error(error.error), {
        status: res.status,
        durable: error.durable === true,
        runId: error.runId,
        runStatus: error.status,
      });
    }
    return res.json();
  },

  async getScheduleRuns(id: string): Promise<ScheduleRun[]> {
    const res = await authFetch(`${getApiBase()}/api/schedules/${id}/runs`);
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to get schedule runs"));
    }
    const data = await res.json();
    return data.runs;
  },

  async getScheduleRun(runId: string): Promise<ScheduleRun> {
    const res = await authFetch(`${getApiBase()}/api/schedule-runs/${runId}`);
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to get schedule run"));
    }
    const data = await res.json();
    return data.run;
  },

  async getProjectActivity(projectId: string, opts?: { signal?: AbortSignal }): Promise<ProjectActivity> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/activity`, {
      signal: opts?.signal,
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Failed to fetch project activity: ${res.status}`);
    }
    return res.json();
  },

  async listProjectChatThreads(
    projectId: string,
    includeArchived = false,
    opts?: { signal?: AbortSignal },
  ): Promise<ProjectChatThread[]> {
    const query = includeArchived ? "?includeArchived=true" : "";
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/project-chat/threads${query}`, {
      signal: opts?.signal,
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Failed to list Project Chat threads: ${res.status}`);
    }
    return (await res.json()).threads;
  },

  async listProjectChatThreadPage(
    projectId: string,
    opts?: {
      includeArchived?: boolean;
      query?: string;
      cursor?: string;
      signal?: AbortSignal;
    },
  ): Promise<ProjectChatThreadPage> {
    const query = new URLSearchParams();
    if (opts?.includeArchived) query.set("includeArchived", "true");
    if (opts?.query?.trim()) query.set("q", opts.query.trim());
    if (opts?.cursor) query.set("cursor", opts.cursor);
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/project-chat/threads${suffix}`, {
      signal: opts?.signal,
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Failed to list Project Chat thread history: ${res.status}`);
    }
    const body = await res.json() as Partial<ProjectChatThreadPage>;
    return {
      threads: Array.isArray(body.threads) ? body.threads : [],
      nextCursor: typeof body.nextCursor === "string" ? body.nextCursor : null,
    };
  },

  async createProjectChatThread(
    projectId: string,
    message?: string,
    createRequestId?: string,
  ): Promise<ProjectChatThread> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/project-chat/threads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(message === undefined ? {} : { message }),
        ...(createRequestId === undefined ? {} : { createRequestId }),
      }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw Object.assign(
        new Error(body.error ?? `Failed to create Project Chat thread: ${res.status}`),
        { status: res.status },
      );
    }
    return (await res.json()).thread;
  },

  async getProjectChatThread(
    threadId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<ProjectChatThreadDetail> {
    const res = await authFetch(`${getApiBase()}/api/project-chat/threads/${threadId}`, {
      signal: opts?.signal,
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw Object.assign(
        new Error(body.error ?? `Failed to fetch Project Chat thread: ${res.status}`),
        { status: res.status },
      );
    }
    return res.json();
  },

  async listProjectChatMessages(
    threadId: string,
    opts: { beforeSequence: number },
  ): Promise<ProjectChatMessagePage> {
    const query = new URLSearchParams({ beforeSequence: String(opts.beforeSequence) });
    const res = await authFetch(`${getApiBase()}/api/project-chat/threads/${threadId}/messages?${query}`);
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw Object.assign(
        new Error(body.error ?? `Failed to fetch Project Chat messages: ${res.status}`),
        { status: res.status },
      );
    }
    return res.json();
  },

  async updateProjectChatThread(
    threadId: string,
    patch: { title?: string | null; archived?: boolean },
  ): Promise<ProjectChatThread> {
    const res = await authFetch(`${getApiBase()}/api/project-chat/threads/${threadId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Failed to update Project Chat thread: ${res.status}`);
    }
    return (await res.json()).thread;
  },

  async deleteProjectChatThread(threadId: string): Promise<void> {
    const res = await authFetch(`${getApiBase()}/api/project-chat/threads/${threadId}`, { method: "DELETE" });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Failed to delete Project Chat thread: ${res.status}`);
    }
  },

  async sendProjectChatMessage(threadId: string, content: string): Promise<void> {
    const res = await authFetch(`${getApiBase()}/api/project-chat/threads/${threadId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Failed to send Project Chat message: ${res.status}`);
    }
  },

  async stopProjectChatTurn(threadId: string, expectedActiveTurnId: string): Promise<boolean> {
    const res = await authFetch(`${getApiBase()}/api/project-chat/threads/${threadId}/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedActiveTurnId }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Failed to stop Project Chat turn: ${res.status}`);
    }
    return (await res.json()).stopped;
  },

  async approveProjectChatTool(threadId: string, approvalId: string, approved: boolean): Promise<void> {
    const res = await authFetch(`${getApiBase()}/api/project-chat/threads/${threadId}/tool-approval`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approvalId, approved }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Failed to resolve Project Chat tool approval: ${res.status}`);
    }
  },

  async selectProjectChatWorkspace(
    threadId: string,
    requestId: string,
    workspaceId: string,
  ): Promise<{ status: ProjectChatOperationStatus; sessionId?: string }> {
    const res = await authFetch(`${getApiBase()}/api/project-chat/threads/${threadId}/workspace-selection`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId, workspaceId }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw Object.assign(
        new Error(body.error ?? `Failed to select Project Chat workspace: ${res.status}`),
        { status: res.status },
      );
    }
    return res.json();
  },

  // File Browser API
  async browseProjectDirectory(
    projectId: string,
    relativePath?: string,
    branch?: string | null,
    showHidden?: boolean
  ): Promise<BrowseResponse> {
    const params = new URLSearchParams();
    if (relativePath) params.set("path", relativePath);
    if (branch) params.set("branch", branch);
    if (showHidden) params.set("hidden", "1");
    const query = params.toString() ? `?${params.toString()}` : "";
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/browse${query}`);
    if (!res.ok) {
      throw (await workerOfflineErrorFrom(res)) ?? new Error(await responseErrorMessage(res, "Failed to browse files"));
    }
    return res.json();
  },

  async listProjectFiles(
    projectId: string,
    branch?: string | null,
  ): Promise<{ files: string[]; truncated: boolean; root?: string }> {
    const params = new URLSearchParams();
    if (branch) params.set("branch", branch);
    const query = params.toString() ? `?${params.toString()}` : "";
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/list-files${query}`);
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to list project files"));
    }
    return res.json();
  },

  async getFileContent(
    projectId: string,
    filePath: string,
    branch?: string | null,
    sessionId?: string | null
  ): Promise<FileContentResponse> {
    const params = new URLSearchParams({ path: filePath });
    if (branch) params.set("branch", branch);
    if (sessionId) params.set("sessionId", sessionId);
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/file-content?${params.toString()}`);
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to get file content"));
    }
    return res.json();
  },

  async searchSymbol(
    projectId: string,
    symbol: string,
    branch?: string | null,
  ): Promise<SymbolSearchResponse> {
    const params = new URLSearchParams({ symbol });
    if (branch) params.set("branch", branch);
    const res = await authFetch(
      `${getApiBase()}/api/projects/${projectId}/symbol-search?${params.toString()}`
    );
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(error.error || "Symbol search failed");
    }
    return res.json();
  },

  // `sessionId` tells the backend which conversation is asking. It only matters
  // for a path outside the checkout: the machine that wrote `/tmp/shot.png` is
  // the one the session's agent runs on, or one it reached through the
  // cross-remote gateway — never knowable from the path alone.
  getFileDownloadUrl(
    projectId: string,
    filePath: string,
    branch?: string | null,
    sessionId?: string | null
  ): string {
    const params = new URLSearchParams({ path: filePath });
    if (branch) params.set("branch", branch);
    if (sessionId) params.set("sessionId", sessionId);
    return `${getApiBase()}/api/projects/${projectId}/file-download?${params.toString()}`;
  },

  // Fetch the file's raw bytes as a Blob, carrying auth headers via authFetch.
  // Used for inline previews (e.g. images): a plain <img src={downloadUrl}> can't
  // send the Authorization header the download route requires under --auth, so we
  // fetch here and hand the caller an object URL via URL.createObjectURL.
  // Returns the bytes together with the machine they came from (empty for a
  // local read), so a preview can say which remote an artifact actually lives on.
  async getFileBlob(
    projectId: string,
    filePath: string,
    branch?: string | null,
    sessionId?: string | null
  ): Promise<{ blob: Blob; serverId: string | null }> {
    const url = this.getFileDownloadUrl(projectId, filePath, branch, sessionId);
    const res = await authFetch(url);
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(error.error || "Failed to load file");
    }
    return { blob: await res.blob(), serverId: res.headers.get("X-Vibedeckx-Source-Server") };
  },

  // Fetch the file as a blob (carrying auth headers) and trigger a real browser
  // download. Using authFetch + an <a download> element avoids opening the file
  // inline in a new tab, which window.open() does when the browser renders the
  // content instead of honoring Content-Disposition (and which also can't send
  // the Authorization header the download route requires under --auth).
  async downloadFile(
    projectId: string,
    filePath: string,
    branch?: string | null,
    sessionId?: string | null
  ): Promise<void> {
    const url = this.getFileDownloadUrl(projectId, filePath, branch, sessionId);
    const res = await authFetch(url);
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(error.error || "Download failed");
    }
    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = filePath.split("/").pop() || "download";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(objectUrl);
  },

  async uploadFiles(
    projectId: string,
    files: File[],
    targetPath: string,
    branch?: string | null,
  ): Promise<UploadResponse> {
    const params = new URLSearchParams();
    if (targetPath) params.set("path", targetPath);
    if (branch) params.set("branch", branch);
    const query = params.toString() ? `?${params.toString()}` : "";

    const form = new FormData();
    for (const file of files) {
      form.append("file", file, file.name);
    }

    // Do NOT set Content-Type — the browser sets the multipart boundary.
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/upload${query}`, {
      method: "POST",
      body: form,
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(error.error || "Upload failed");
    }
    return res.json();
  },

  async deleteFile(
    projectId: string,
    filePath: string,
    branch?: string | null,
  ): Promise<{ deleted: string }> {
    const params = new URLSearchParams({ path: filePath });
    if (branch) params.set("branch", branch);

    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/file?${params.toString()}`, {
      method: "DELETE",
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(error.error || "Delete failed");
    }
    return res.json();
  },

  // Terminal API
  async getTerminals(projectId: string, branch?: string | null): Promise<TerminalSession[]> {
    const params = new URLSearchParams();
    if (branch !== undefined) params.set("branch", branch ?? "");
    const qs = params.toString();
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/terminals${qs ? `?${qs}` : ""}`);
    if (!res.ok) return [];
    const data = await res.json();
    return data.terminals;
  },

  /** Opens a shell on `remoteServerId`, or on the project's primary machine when omitted. */
  async createTerminal(projectId: string, branch?: string | null, remoteServerId?: string): Promise<TerminalSession> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/terminals`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ branch, remote_server_id: remoteServerId }),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to create terminal"));
    }
    const data = await res.json();
    return data.terminal;
  },

  async closeTerminal(terminalId: string): Promise<void> {
    await authFetch(`${getApiBase()}/api/terminals/${terminalId}`, {
      method: "DELETE",
    });
  },

  // Chat Session Event Listening
  async setChatEventListening(sessionId: string, enabled: boolean): Promise<boolean> {
    const res = await authFetch(`${getApiBase()}/api/chat-sessions/${sessionId}/event-listening`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    if (!res.ok) throw new Error("Failed to toggle event listening");
    const data = await res.json();
    return data.enabled;
  },

  // Reset Chat Session (clear conversation)
  async resetChatSession(sessionId: string): Promise<void> {
    const res = await authFetch(`${getApiBase()}/api/chat-sessions/${sessionId}/reset`, {
      method: "POST",
    });
    if (!res.ok) throw new Error("Failed to reset chat session");
  },

  // Chat Tool Approval
  // `edits`: what the user changed on an executor proposal before confirming it.
  async chatToolApproval(sessionId: string, approvalId: string, approved: boolean, edits?: Record<string, unknown>): Promise<void> {
    const res = await authFetch(`${getApiBase()}/api/chat-sessions/${sessionId}/tool-approval`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approvalId, approved, ...(edits ? { edits } : {}) }),
    });
    if (!res.ok) throw new Error(await responseErrorMessage(res, "Tool approval failed"));
  },

  // Settings API
  async getProxySettings(): Promise<ProxyConfig> {
    const res = await authFetch(`${getApiBase()}/api/settings/proxy`);
    if (!res.ok) {
      return { type: 'none', host: '', port: 0 };
    }
    return res.json();
  },

  async updateProxySettings(config: ProxyConfig): Promise<ProxyConfig> {
    const res = await authFetch(`${getApiBase()}/api/settings/proxy`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to update proxy settings"));
    }
    return res.json();
  },

  async testProxyConnection(config: ProxyConfig): Promise<{ success: boolean; message?: string }> {
    const res = await authFetch(`${getApiBase()}/api/settings/proxy/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to test proxy connection"));
    }
    return res.json();
  },

  // Chat Provider Settings
  async getChatProviderSettings(): Promise<ChatProviderConfig> {
    const res = await authFetch(`${getApiBase()}/api/settings/chat-provider`);
    // Throw rather than fall back to defaults: a scope-less default would
    // render the solo key form and let a Save overwrite the platform model.
    if (!res.ok) throw new Error(await responseErrorMessage(res, "Failed to load AI Chat settings"));
    return res.json();
  },

  async getChatProviderAccess(): Promise<ChatProviderAccess> {
    const res = await authFetch(`${getApiBase()}/api/settings/chat-provider/access`);
    if (!res.ok) return { scope: 'platform', editable: false };
    return res.json();
  },

  async updateChatProviderSettings(config: Partial<ChatProviderConfig>): Promise<ChatProviderConfig> {
    const res = await authFetch(`${getApiBase()}/api/settings/chat-provider`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to update chat provider settings"));
    }
    return res.json();
  },

  // Text-to-speech
  async getTtsSettings(): Promise<TtsSettings> {
    const res = await authFetch(`${getApiBase()}/api/settings/tts`);
    if (!res.ok) throw await ttsError(res, "Failed to load speech settings");
    return res.json();
  },

  async updateTtsSettings(update: TtsSettingsUpdate): Promise<TtsSettings> {
    const res = await authFetch(`${getApiBase()}/api/settings/tts`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(update),
    });
    if (!res.ok) throw await ttsError(res, "Failed to save speech settings");
    return res.json();
  },

  async listTtsVoices(provider?: string): Promise<TtsVoice[]> {
    const query = provider ? `?provider=${encodeURIComponent(provider)}` : "";
    const res = await authFetch(`${getApiBase()}/api/tts/voices${query}`);
    if (!res.ok) throw await ttsError(res, "Failed to load voices");
    return ((await res.json()) as { voices: TtsVoice[] }).voices;
  },

  /**
   * One chunk of speech at normal speed (speed is applied at playback), as
   * the raw response so the body can be played while it streams in.
   * `voice` overrides the saved voice (settings preview).
   */
  async openSpeechStream(
    text: string,
    opts: { voice?: string; signal?: AbortSignal } = {},
  ): Promise<Response> {
    const res = await authFetch(`${getApiBase()}/api/tts/synthesize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, voice: opts.voice }),
      signal: opts.signal,
    });
    if (!res.ok) throw await ttsError(res, "Speech synthesis failed");
    return res;
  },

  // Terminal Settings
  async getTerminalSettings(): Promise<TerminalSettings> {
    const res = await authFetch(`${getApiBase()}/api/settings/terminal`);
    if (!res.ok) {
      return { ...DEFAULT_TERMINAL_SETTINGS };
    }
    return res.json();
  },

  async updateTerminalSettings(config: Partial<TerminalSettings>): Promise<TerminalSettings> {
    const res = await authFetch(`${getApiBase()}/api/settings/terminal`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to update terminal settings"));
    }
    return res.json();
  },

  async getConversationSettings(): Promise<ConversationSettings> {
    const res = await authFetch(`${getApiBase()}/api/settings/conversation`);
    if (!res.ok) {
      return { ...DEFAULT_CONVERSATION_SETTINGS };
    }
    return res.json();
  },

  async updateConversationSettings(
    config: Partial<ConversationSettings>,
    options: { keepalive?: boolean } = {},
  ): Promise<ConversationSettings> {
    const res = await authFetch(`${getApiBase()}/api/settings/conversation`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
      // keepalive: true lets the request finish after the page unmounts/unloads,
      // so a drag-then-close-tab inside the debounce window still persists.
      keepalive: options.keepalive,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to update conversation settings" }));
      throw new Error(err.error || "Failed to update conversation settings");
    }
    return res.json();
  },

  // Machines API (/api/remote-servers)
  async getRemoteServers(): Promise<RemoteServer[]> {
    const res = await authFetch(`${getApiBase()}/api/remote-servers`);
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to get machines"));
    }
    const data = await res.json();
    return data;
  },

  async createRemoteServer(opts: { name: string }): Promise<RemoteServer> {
    const res = await authFetch(`${getApiBase()}/api/remote-servers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to create machine"));
    }
    // The POST handler replies with the sanitized server object directly, not { server }.
    return (await res.json()) as RemoteServer;
  },

  async updateRemoteServer(
    id: string,
    opts: { name?: string; crossRemoteAccess?: CrossRemoteAccess; autoUpgrade?: boolean },
  ): Promise<RemoteServer> {
    const res = await authFetch(`${getApiBase()}/api/remote-servers/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to update machine"));
    }
    // The PUT handler replies with the sanitized server object directly, not { server }.
    return (await res.json()) as RemoteServer;
  },

  async deleteRemoteServer(id: string): Promise<void> {
    const res = await authFetch(`${getApiBase()}/api/remote-servers/${id}`, {
      method: "DELETE",
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to delete machine"));
    }
  },

  /** Update / Retry / Restart now (.dev/worker-auto-upgrade-design.md §7). The target is the hub's, never the caller's. */
  async upgradeRemoteServer(id: string, action: WorkerUpgradeAction): Promise<{ targetVersion: string; delivered: boolean }> {
    const res = await authFetch(`${getApiBase()}/api/remote-servers/${id}/upgrade`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to update the worker"));
    }
    return res.json();
  },

  async testRemoteServer(id: string): Promise<{ success: boolean; status?: string }> {
    const res = await authFetch(`${getApiBase()}/api/remote-servers/${id}/test`, {
      method: "POST",
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to test machine"));
    }
    return res.json();
  },

  /** Current connect token (minted on first call). Idempotent — safe to re-open the dialog. */
  async getRemoteServerConnectToken(id: string): Promise<ConnectTokenResult> {
    const res = await authFetch(`${getApiBase()}/api/remote-servers/${id}/connect-token`, {
      method: "POST",
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to get machine connect token"));
    }
    return res.json();
  },

  /** Replaces the connect token — the previous one stops working immediately. */
  async rotateRemoteServerConnectToken(id: string): Promise<ConnectTokenResult> {
    const res = await authFetch(`${getApiBase()}/api/remote-servers/${id}/connect-token/rotate`, {
      method: "POST",
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to rotate machine connect token"));
    }
    return res.json();
  },

  async revokeRemoteServerConnectToken(id: string): Promise<{ success: boolean }> {
    const res = await authFetch(`${getApiBase()}/api/remote-servers/${id}/connect-token`, {
      method: "DELETE",
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to revoke machine connect token"));
    }
    return res.json();
  },

  /** The user's other projects as an agent session of `projectId` would reach them. */
  async getProjectReferences(
    projectId: string,
    opts: { grantedServerIds?: string[]; sessionId?: string | null } = {},
  ): Promise<ProjectReference[]> {
    const params = new URLSearchParams();
    if (opts.grantedServerIds?.length) params.set("granted", opts.grantedServerIds.join(","));
    // An existing conversation is located by the machine it runs on, not the project's current default.
    if (opts.sessionId) params.set("sessionId", opts.sessionId);
    const query = params.size > 0 ? `?${params}` : "";
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/project-references${query}`);
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(error.error ?? "Failed to load projects");
    }
    return (await res.json()).references;
  },

  // Project Remotes API
  async getProjectRemotes(projectId: string): Promise<ProjectRemote[]> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/remotes`);
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to get project machines"));
    }
    const data = await res.json();
    return data;
  },

  async addProjectRemote(projectId: string, opts: {
    remoteServerId: string;
    remotePath: string;
    sortOrder?: number;
  }): Promise<ProjectRemote> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/remotes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to add project machine"));
    }
    const data = await res.json();
    return data.remote;
  },

  async updateProjectRemote(projectId: string, remoteId: string, opts: {
    remotePath?: string;
    sortOrder?: number;
  }): Promise<ProjectRemote> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/remotes/${remoteId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to update project machine"));
    }
    const data = await res.json();
    return data.remote;
  },

  async setProjectRemotePrimary(projectId: string, remoteId: string): Promise<void> {
    const res = await authFetch(
      `${getApiBase()}/api/projects/${projectId}/remotes/${remoteId}/primary`,
      { method: "POST" },
    );
    if (!res.ok) {
      throw new Error(await responseErrorMessage(res, "Failed to set primary machine"));
    }
  },

  /**
   * Unlink a remote from a project. A 409 carries the reason as a whole
   * (`ProjectRemoteUnlinkError`): confirmed usage, which cannot be overridden,
   * or an unreachable machine, which `force` unlinks anyway.
   */
  async removeProjectRemote(projectId: string, remoteId: string, opts?: { force?: boolean }): Promise<void> {
    const query = opts?.force ? "?force=1" : "";
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/remotes/${remoteId}${query}`, {
      method: "DELETE",
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      if (res.status === 409 && (body?.errorCode === "remote-in-use" || body?.errorCode === "remote-unreachable")) {
        throw new ProjectRemoteUnlinkError(body as RemoteInUseBody | RemoteUnreachableBody);
      }
      throw new Error(typeof body?.error === "string" ? body.error : `removeProjectRemote failed: ${res.status}`);
    }
  },

  // ---- Preview links (docs/preview-links-design.md) ----

  async getPreviewLinks(projectId: string): Promise<{ enabled: boolean; links: PreviewLink[] }> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/preview-links`);
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to load preview links" }));
      throw new Error(error.error || "Failed to load preview links");
    }
    return res.json();
  },

  /** Create (or reuse) the link for a machine+port; the result carries a one-time sign-in URL to open. */
  async createPreviewLink(projectId: string, targetId: string, port: number): Promise<PreviewOpenResult> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/preview-links`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetId, port }),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to create preview link" })) as { error?: string; errorCode?: string };
      throw new PreviewLinkError(error.error || "Failed to create preview link", error.errorCode);
    }
    return res.json();
  },

  /** A fresh one-time sign-in URL for an existing link. */
  async openPreviewLink(slug: string): Promise<PreviewOpenResult> {
    const res = await authFetch(`${getApiBase()}/api/preview-links/${encodeURIComponent(slug)}/open`, { method: "POST" });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to open preview link" })) as { error?: string; errorCode?: string };
      throw new PreviewLinkError(error.error || "Failed to open preview link", error.errorCode);
    }
    return res.json();
  },

  async deletePreviewLink(projectId: string, slug: string): Promise<void> {
    const res = await authFetch(`${getApiBase()}/api/projects/${projectId}/preview-links/${encodeURIComponent(slug)}`, {
      method: "DELETE",
    });
    if (!res.ok && res.status !== 404) {
      const error = await res.json().catch(() => ({ error: "Failed to delete preview link" }));
      throw new Error(error.error || "Failed to delete preview link");
    }
  },

  // ---- Workflow Runs ----

  async createWorkflowRun(opts: {
    projectId: string; branch: string | null; sourceSessionId: string;
    reviewFocus?: string; sourceTurnEndIndex?: number; reviewerAgentType?: AgentType;
    reviewerSessionId?: string;
    /** Review-scope span: `this_turn` (default) or `session_start`. */
    reviewSpan?: ReviewSpan;
    /** `briefed` (default) or `blind` — blind withholds all session context from the reviewer. */
    reviewContextMode?: ReviewContextMode;
    /** Pre-generated tier-1 brief (see generateReviewIntentBrief); when present the server skips its own distillation. */
    intentBrief?: string;
    /**
     * Review loop: after the source applies the feedback, a gate for the next
     * re-review round appears (every hop still confirmed). Absent = single pass.
     * A worker that predates loops ignores it — check `run.loop_id` on the result.
     */
    loop?: { maxRounds: number };
  }): Promise<WorkflowRun> {
    const res = await authFetch(`${getApiBase()}/api/workflow-runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Failed to start review: ${res.status}`);
    }
    return (await res.json()).run;
  },

  /**
   * Distill the source conversation into a tier-1 intent brief for the
   * reviewer. Called when the review dialog opens so the LLM latency hides
   * behind the user filling in the form; null means no brief (no chat model
   * configured, or distillation failed) — the review degrades to tier 2.
   */
  async generateReviewIntentBrief(
    projectId: string,
    sourceSessionId: string,
  ): Promise<string | null> {
    const res = await authFetch(`${getApiBase()}/api/workflow-runs/intent-brief`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId, sourceSessionId }),
    });
    if (!res.ok) throw new Error(`Failed to generate intent brief: ${res.status}`);
    return (await res.json()).brief;
  },

  async getReviewerCandidate(
    projectId: string,
    sourceSessionId: string,
  ): Promise<ReviewerCandidate | null> {
    const params = new URLSearchParams({ projectId, sourceSessionId });
    const res = await authFetch(
      `${getApiBase()}/api/workflow-runs/reviewer-candidate?${params}`,
    );
    if (!res.ok) {
      throw new Error(`Failed to fetch reviewer candidate: ${res.status}`);
    }
    return (await res.json()).candidate;
  },

  /**
   * `reviewedSessionIds` — source sessions on this branch that already have a
   * completed review. Absent (not empty) when a remote worker predates the
   * field; callers must keep the two apart. See lib/workflow-runs-fetch.ts.
   */
  async getActiveWorkflowRuns(
    projectId: string,
    branch: string | null,
  ): Promise<{ runs: WorkflowRun[]; reviewedSessionIds?: string[]; awaitingDismissal?: WorkflowRun[]; addressingFeedback?: WorkflowRun[] }> {
    const params = new URLSearchParams({ projectId });
    if (branch) params.set("branch", branch);
    const res = await authFetch(`${getApiBase()}/api/workflow-runs?${params}`);
    if (!res.ok) throw new Error(`Failed to fetch workflow runs: ${res.status}`);
    const data = await res.json();
    return {
      runs: data.runs ?? [],
      ...(Array.isArray(data.reviewedSessionIds) ? { reviewedSessionIds: data.reviewedSessionIds } : {}),
      // Finished runs whose card the user has not closed.
      awaitingDismissal: data.awaitingDismissal ?? [],
      // Completed reviews whose feedback the source session is still applying.
      addressingFeedback: data.addressingFeedback ?? [],
    };
  },

  /**
   * One run by id, terminal states included — the only read that still sees a
   * run after it left the active listing. `null` = the server has no such run.
   */
  async getWorkflowRun(runId: string): Promise<WorkflowRun | null> {
    const res = await authFetch(`${getApiBase()}/api/workflow-runs/${runId}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Failed to fetch workflow run: ${res.status}`);
    return (await res.json()).run;
  },

  /**
   * Start a repeat-until-done loop on this workspace: the same instruction runs
   * in a fresh session per item until a session reports `Status: done`.
   */
  async createRepeatLoop(opts: {
    projectId: string;
    branch: string | null;
    name?: string;
    prompt: string;
    agentType?: string;
    maxIterations?: number;
    maxMinutes?: number;
    checkCommand?: string;
    preset?: LoopPresetMeta;
    /** Always sent by the dialog: the hub refuses only `true` on a worker that predates it (409 worker_unsupported). */
    handoff?: boolean;
  }): Promise<WorkflowRun> {
    const res = await authFetch(`${getApiBase()}/api/workflow-loops`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    if (!res.ok) throw await workflowRequestError(res, `Failed to start loop: ${res.status}`);
    return (await res.json()).run;
  },

  /**
   * Have a loop's gate resume itself at `at` (epoch ms, future, ≤ 7 days), or
   * cancel the schedule with `null`. Addressed to the loop, like pause.
   */
  async scheduleResume(runId: string, at: number | null): Promise<WorkflowRun> {
    const res = await authFetch(`${getApiBase()}/api/workflow-runs/${runId}/schedule-resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ at }),
    });
    if (!res.ok) throw await workflowRequestError(res, `Failed to schedule resume: ${res.status}`);
    return (await res.json()).run;
  },

  async workflowRunGate(
    runId: string,
    action: WorkflowGateAction,
    editedPayload?: string,
    opts?: { /** `rereview` past the round cap: confirm adding one more round. */ extend?: boolean },
  ): Promise<WorkflowRun> {
    const res = await authFetch(`${getApiBase()}/api/workflow-runs/${runId}/gate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, editedPayload, ...(opts?.extend ? { extend: true } : {}) }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `Gate action failed: ${res.status}`);
    }
    return (await res.json()).run;
  },

  /**
   * `null` = the server has no such run (404). Ending a review is idempotent —
   * a run that already finished, was cancelled elsewhere, or is simply gone
   * needs no second kill — and the panel is workspace-scoped and 5s-polled, so
   * a stale row is normal. Surfacing that as an error told the user the cancel
   * failed when the run was already over; callers just refresh instead.
   */
  /** Close a finished loop's card in Main Chat. */
  async dismissWorkflowRun(runId: string): Promise<WorkflowRun> {
    const res = await authFetch(`${getApiBase()}/api/workflow-runs/${runId}/dismiss`, { method: "POST" });
    if (!res.ok) throw await workflowRequestError(res, `Failed to close loop: ${res.status}`);
    return (await res.json()).run;
  },

  async cancelWorkflowRun(runId: string): Promise<WorkflowRun | null> {
    const res = await authFetch(`${getApiBase()}/api/workflow-runs/${runId}/cancel`, { method: "POST" });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Failed to cancel run: ${res.status}`);
    return (await res.json()).run;
  },
};
