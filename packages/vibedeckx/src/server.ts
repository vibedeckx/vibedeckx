import fastify from "fastify";
import { setHostedMode } from "./utils/hosted-mode.js";
import { stripStoredTtsCredentials } from "./tts/config.js";
import type { FastifyRequest, FastifyReply, FastifyBaseLogger } from "fastify";
import { fastifyStatic } from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import fastifyMultipart from "@fastify/multipart";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { randomBytes } from "node:crypto";
import path from "path";
import { fileURLToPath } from "url";
import type { Storage } from "./storage/types.js";
import type { PreviewHostConfig } from "./preview/preview-host.js";
import { PreviewAuth } from "./preview/preview-auth.js";
import { createPreviewDispatch, createPreviewProxy } from "./preview/preview-proxy.js";
import sharedServices from "./plugins/shared-services.js";
import projectRoutes from "./routes/project-routes.js";
import remoteServerRoutes from "./routes/remote-server-routes.js";
import workerStatsRoutes from "./routes/worker-stats-routes.js";
import llmUsageRoutes from "./routes/llm-usage-routes.js";
import workerRolloutRoutes from "./routes/worker-rollout-routes.js";
import projectRemoteRoutes from "./routes/project-remote-routes.js";
import executorRoutes from "./routes/executor-routes.js";
import processRoutes from "./routes/process-routes.js";
import worktreeRoutes from "./routes/worktree-routes.js";
import diffRoutes from "./routes/diff-routes.js";
import fileRoutes from "./routes/file-routes.js";
import agentSessionRoutes from "./routes/agent-session-routes.js";
import agentSessionLifecycleRoutes from "./routes/agent-session-lifecycle-routes.js";
import sessionInventoryRoutes from "./routes/session-inventory-routes.js";
import branchActivityRoutes from "./routes/branch-activity-routes.js";
import mergeStatusRoutes from "./routes/merge-status-routes.js";
import chatSessionRoutes from "./routes/chat-session-routes.js";
import projectChatRoutes from "./routes/project-chat-routes.js";
import projectActivityRoutes from "./routes/project-activity-routes.js";
import taskRoutes from "./routes/task-routes.js";
import ruleRoutes from "./routes/rule-routes.js";
import commandRoutes from "./routes/command-routes.js";
import workflowRunRoutes from "./routes/workflow-run-routes.js";
import settingsRoutes from "./routes/settings-routes.js";
import translateRoutes from "./routes/translate-routes.js";
import ttsRoutes from "./routes/tts-routes.js";
import websocketRoutes from "./routes/websocket-routes.js";
import reverseConnectRoutes from "./routes/reverse-connect-routes.js";
import eventRoutes from "./routes/event-routes.js";
import terminalRoutes from "./routes/terminal-routes.js";
import previewLinkRoutes from "./routes/preview-link-routes.js";
import agentAuthRoutes from "./routes/agent-auth-routes.js";
import agentInstallRoutes from "./routes/agent-install-routes.js";
import crossRemoteTargetRoutes from "./routes/cross-remote-target-routes.js";
import crossRemoteMcpRoutes from "./routes/cross-remote-mcp-routes.js";
import { crossRemoteMcpEnabled } from "./cross-remote-mcp-config.js";
import sessionMcpRoutes from "./routes/session-mcp-routes.js";
import scheduleRoutes from "./routes/schedule-routes.js";
import searchRoutes from "./routes/search-routes.js";
import notificationRoutes from "./routes/notification-routes.js";
import notificationOutboxRoutes from "./routes/notification-outbox-routes.js";
import { getAuth, clerkClient } from "@clerk/fastify";
import { getLogger } from "./logger.js";
import { registerWorkerDrainGate } from "./worker-drain.js";
import { registerTraceContext } from "./trace-context-hooks.js";
import "./server-types.js";
import { startWorkerLoopbackListener, type WorkerLoopbackListener } from "./builtin-worker-listener.js";

// Operator secret for /api/admin/*. An empty value is normalized to "unset":
// `VIBEDECKX_API_KEY=` is what you get from uncommenting the line in the env
// examples without filling it in, and treating "" as configured would gate the
// admin routes on a secret nobody can fail to guess. admin-auth.ts
// normalizes identically — the two must agree or the gate and the route behind
// it disagree about whether a key exists.
const API_KEY = process.env.VIBEDECKX_API_KEY || undefined;

// Cache policy for the bundled UI. Next's static export puts every JS/CSS/font
// under `/_next/static/` with a content hash in the name, so a new build is a
// new URL: those can be cached "forever" and marked immutable (browsers then
// skip even the revalidation on reload). HTML is the entry point that decides
// which hashes to reference, so it must always be revalidated. Everything else
// (sounds, favicon, svg) is unhashed and gets a short TTL.
export function staticCacheControl(filePath: string): string {
  const p = filePath.replace(/\\/g, "/");
  if (p.includes("/_next/static/")) return "public, max-age=31536000, immutable";
  if (p.endsWith(".html") || p.endsWith(".txt")) return "no-cache";
  return "public, max-age=86400";
}

/**
 * Check auth and send 401 if unauthorized. Returns userId (or undefined in no-auth mode).
 * Returns null if reply was sent (caller should return early).
 */
export function requireAuth(req: FastifyRequest, reply: FastifyReply): string | undefined | null {
  const server = req.server;
  if (!server.authEnabled) return undefined;

  // VIBEDECKX_API_KEY deliberately does NOT authenticate a principal here: it is
  // a door gate (the onRequest hook below), not an identity. It used to short
  // out Clerk and resolve to the `local` tenant, which was unreachable in the
  // only config where the key is actually enforced (--auth off) and actively
  // harmful in the one where it wasn't (a reverse proxy injecting the header for
  // origin-locking would collapse every Clerk user into one tenant). Who you are
  // is Clerk's answer alone. Operator-only surfaces that legitimately key off
  // the shared secret check the header themselves — see admin-auth.ts.
  try {
    const { userId } = getAuth(req);
    if (!userId) {
      reply.code(401).send({ error: "Unauthorized" });
      return null;
    }
    return userId;
  } catch (error) {
    console.error("Auth error:", error);
    reply.code(401).send({ error: "Authentication failed" });
    return null;
  }
}

// Path prefixes / exact paths that exist solely to serve another vibedeckx
// Server proxying into this instance as its remote provider. Only the
// reverse-connect worker (`vibedeckx connect`) enables acceptRemote — its
// tunnel injects these routes. On a regular server the caller is treating us
// as a remote we never opted into being — return 404 to make Server-mode
// invisible as a remote.
const REMOTE_PROVIDER_PREFIXES = ["/api/path/"];
const REMOTE_PROVIDER_EXACT = new Set(["/api/browse", "/api/mkdir", "/api/execute-one-shot"]);

function isRemoteProviderPath(url: string): boolean {
  const pathOnly = url.split("?")[0];
  if (REMOTE_PROVIDER_EXACT.has(pathOnly)) return true;
  for (const prefix of REMOTE_PROVIDER_PREFIXES) {
    if (pathOnly.startsWith(prefix)) return true;
  }
  return false;
}

// Strip the query string before logging a URL. WebSocket/SSE/remote-proxy
// auth material rides in query params (?token=, ?apiKey=), so diagnostic
// logs that echo req.url verbatim would leak credentials to anyone with log
// access. Redact the whole query rather than named keys to stay safe against
// future params.
function redactUrlForLog(url: string | undefined): string {
  if (!url) return "";
  const queryIndex = url.indexOf("?");
  return queryIndex === -1 ? url : `${url.slice(0, queryIndex)}?[REDACTED]`;
}

export interface TLSOptions {
  cert: string | Buffer;
  key: string | Buffer;
  // Optional client CA bundle for mTLS — e.g. Cloudflare Authenticated Origin Pulls.
  // When set, the server rejects TLS handshakes that don't present a cert signed by this CA.
  clientCA?: string | Buffer;
}

export const createServer = async (opts: {
  storage: Storage;
  authEnabled?: boolean;
  // Internal: expose the remote-provider surface (/api/path/*, /api/browse,
  // /api/mkdir, /api/execute-one-shot). Set only by `vibedeckx connect`, whose
  // reverse-connect tunnel serves these routes to the upstream server.
  acceptRemote?: boolean;
  // Remote server id of the built-in worker this hub runs (builtin-worker.ts).
  // Set only while it is actually started, so a hub that turned it off
  // (--no-local-projects) treats the machine as an ordinary one.
  builtinRemoteServerId?: string | null;
  tls?: TLSOptions;
  // Directory of UI static assets. undefined = use the baked-in dist/ui if it
  // exists (legacy default); null = API-only, no UI served (reverse-connect
  // workers, --no-ui). Resolved by resolveUiRoot() in command.ts.
  uiRoot?: string | null;
  // Preview links (docs/preview-links-design.md): the origin that serves
  // `<slug>.<host>`. Resolved by resolvePreviewHostConfig() in command.ts;
  // null/undefined = feature off (the only fallback — never same-origin).
  previewHost?: PreviewHostConfig | null;
}) => {
  const authEnabled = opts.authEnabled ?? false;
  const acceptRemote = opts.acceptRemote ?? false;
  const tls = opts.tls;
  const previewHost = opts.previewHost ?? null;
  const previewDispatch = previewHost ? createPreviewDispatch(previewHost) : null;

  // Validate Clerk env vars when auth is enabled
  if (authEnabled) {
    const secretKey = process.env.CLERK_SECRET_KEY;
    const publishableKey = process.env.CLERK_PUBLISHABLE_KEY;
    if (!secretKey || !publishableKey) {
      console.error("Error: --auth requires CLERK_SECRET_KEY and CLERK_PUBLISHABLE_KEY environment variables");
      process.exit(1);
    }
  }

  // Hosted mode: the operator pays for AI Chat and Speech, so their credentials
  // come only from env vars. AI Chat runs on one operator-wide model; per-user
  // configs no longer apply. Drop the stale per-user rows so tenants'
  // previously-entered API keys aren't kept around unused.
  setHostedMode(authEnabled);
  if (authEnabled) {
    const removed = await opts.storage.userSettings.deleteKeyForAllUsers("chat_provider");
    if (removed > 0) console.log(`[Settings] Removed ${removed} per-user AI Chat config(s); hosted mode uses the platform model`);
    // Same for Speech credentials; each user's voice and speed are kept.
    const ttsStripped = await stripStoredTtsCredentials(opts.storage);
    if (ttsStripped > 0) console.log(`[Settings] Removed stored Speech credentials for ${ttsStripped} user(s); hosted mode uses the server's`);
  }

  const bakedUiRoot = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "./ui"
  );
  // undefined keeps the legacy behavior (serve the baked dist/ui when present);
  // @fastify/static throws on a missing root, so absence must resolve to null.
  const UI_ROOT =
    opts.uiRoot !== undefined
      ? opts.uiRoot
      : fs.existsSync(bakedUiRoot)
        ? bakedUiRoot
        : null;

  // Build fingerprint of the UI assets actually being served (written into the
  // export by apps/vibedeckx-ui/next.config.ts), broadcast on the /api/events
  // handshake so long-lived tabs can detect version skew. Read from UI_ROOT —
  // not from this server's own build — because a --ui-dir override may serve a
  // different build than the binary shipped with; announcing the wrong side
  // would make every tab report skew forever. Absent file (API-only mode, a
  // pre-build-id ui-dist package) leaves it undefined and disables the check.
  let uiBuildId: string | undefined;
  if (UI_ROOT) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(UI_ROOT, "build-id.json"), "utf8")) as {
        buildId?: unknown;
      };
      if (typeof parsed.buildId === "string" && parsed.buildId) uiBuildId = parsed.buildId;
    } catch {
      // Missing or malformed — skew detection stays off for this UI bundle.
    }
  }

  // maxParamLength: remote session IDs are ~117 chars (remote-{serverId}-{projectId}-{sessionId}),
  // which exceeds find-my-way's default limit of 100, causing silent 404s on route matching.
  // bodyLimit: 16MB to accommodate large paste uploads and image attachments. Per-route
  // limits do not always reach the body parser when requests arrive via the reverse-connect
  // tunnel (server.inject), so the global bound has to be at least as large.
  const server = fastify({
    maxParamLength: 500,
    bodyLimit: 16 * 1024 * 1024,
    // Route Fastify's own errors (hook/handler failures, previously silent)
    // into the shared rotating-file logger; keep per-request access logging
    // off — it would drown real signal at info level. Cast to the base logger
    // type so the FastifyInstance generic doesn't specialize to this pino
    // version's Logger type across every consumer.
    loggerInstance: getLogger().child({ mod: "http" }) as FastifyBaseLogger,
    disableRequestLogging: true,
    // The Node server is ours so preview hosts can be dispatched BEFORE
    // Fastify routing (docs/preview-links-design.md): a request for
    // `<slug>.<preview-host>` must never meet the app's routes, hooks or Clerk
    // middleware. With a factory Fastify applies none of its own server
    // defaults, so the one that matters (keep-alive) is set here to match.
    serverFactory: (handler) => {
      const raw = tls
        ? https.createServer({
            cert: tls.cert,
            key: tls.key,
            ...(tls.clientCA && { ca: tls.clientCA, requestCert: true, rejectUnauthorized: true }),
          })
        : http.createServer();
      raw.keepAliveTimeout = 72_000;
      if (previewDispatch) previewDispatch.attachUpgrade(raw);
      raw.on("request", (req, res) => {
        if (previewDispatch?.matches(req)) previewDispatch.handleRequest(req, res);
        else handler(req, res);
      });
      return raw as unknown as http.Server;
    },
  });

  // Diagnostic: log raw HTTP upgrade events to confirm they reach the server
  // This fires at the Node.js level, before @fastify/websocket or any Fastify routing
  server.server.on("upgrade", (req) => {
    console.log(`[WS-RAW] HTTP upgrade event: ${redactUrlForLog(req.url)}`);
  });

  // Decorate authEnabled so routes can access it
  server.decorate("authEnabled", authEnabled);

  // Preview links: host config + the ticket/cookie authority the mint routes
  // and the preview proxy share. Null = feature off.
  server.decorate(
    "previewLinks",
    previewHost
      ? {
          config: previewHost,
          auth: new PreviewAuth(() =>
            opts.storage.settings.getOrCreate("preview_cookie_secret", () => randomBytes(32).toString("hex")),
          ),
        }
      : null,
  );

  // Build id of the served UI, for the /api/events skew-detection handshake
  server.decorate("uiBuildId", uiBuildId);

  server.decorate("builtinRemoteServerId", opts.builtinRemoteServerId ?? null);

  // Only `vibedeckx connect` sets acceptRemote, so it doubles as "this process
  // is a reverse-connect worker, not a hub" — settings routes use it to skip
  // fanning values out to remotes a worker should never push to.
  server.decorate("isReverseConnectWorker", acceptRemote);

  // Trace context — must be the first onRequest hook. The gates below return
  // 404 before any later hook runs, and a rejected request is exactly the kind
  // worth tracing.
  registerTraceContext(server);

  // CORS - must be set before all routes
  server.addHook("onRequest", (req, reply, done) => {
    reply.header("access-control-allow-origin", "*");
    reply.header("access-control-allow-methods", "GET, POST, PUT, DELETE, OPTIONS");
    // traceparent is not a CORS-safelisted request header, so the frontend dev
    // origin (:3000 → :5173) needs it allowed or every request preflight-fails.
    reply.header("access-control-allow-headers", "Content-Type, Upgrade, Connection, X-Vibedeckx-Api-Key, X-Request-Id, Authorization, traceparent");
    // Response headers are unreadable from JS unless exposed — without this
    // the UI cannot show the user the trace ID it just received, nor which
    // machine a downloaded artifact turned out to live on.
    reply.header("access-control-expose-headers", "traceparent, X-Vibedeckx-Source-Server");
    done();
  });

  // Log WebSocket upgrade requests (catches rejections before route handler, e.g. by Clerk)
  server.addHook("onRequest", (req, reply, done) => {
    if (req.headers.upgrade?.toLowerCase() === "websocket") {
      console.log(`[WS] Upgrade request: ${req.method} ${redactUrlForLog(req.url)}`);
    }
    done();
  });

  // Operator gate for /api/admin/*. VIBEDECKX_API_KEY is the operator's shared
  // secret — the credential for cross-tenant fleet endpoints that no end user,
  // Clerk or otherwise, may reach. It deliberately does NOT gate the rest of
  // /api/: it grants no identity (see requireAuth), the bundled UI cannot send
  // it, and locking the whole surface with it only ever produced a UI that
  // loaded and then 401'd on every request. User-facing auth is --auth (Clerk)
  // or an authenticating proxy in front. Machine callers on other paths carry
  // their own credential — the connect token for /api/reverse-connect*, a
  // session-scoped token for the cross-remote MCP gateway — so neither needs an
  // exemption here.
  server.addHook("onRequest", (req, reply, done) => {
    // Unset: leave the decision to the route, which treats a solo no-auth
    // deployment as its own operator.
    if (!API_KEY) return done();
    if (!req.url.startsWith("/api/admin/")) return done();
    if (req.method === "OPTIONS") return done();

    const providedKey = req.headers["x-vibedeckx-api-key"] ||
      (req.query as { apiKey?: string })?.apiKey;

    // 404, not 401, to match the routes behind it: an operator surface should
    // not confirm its own existence to a caller without the secret.
    if (providedKey !== API_KEY) {
      return reply.code(404).send({ error: "Not found" });
    }
    done();
  });

  // A worker about to restart into an upgrade turns away work-starting
  // requests with a retryable 503 (worker-drain.ts).
  if (acceptRemote) registerWorkerDrainGate(server);

  // Gate remote-provider endpoints behind acceptRemote (connect mode). In Server mode
  // these endpoints are not exposed at all (404), preventing other Servers
  // from treating us as their remote and inserting bookkeeping rows
  // (e.g. path:* pseudo-projects) into our database.
  if (!acceptRemote) {
    server.addHook("onRequest", (req, reply, done) => {
      if (req.method === "OPTIONS") return done();
      if (isRemoteProviderPath(req.url)) {
        return reply.code(404).send({ error: "Not found. This server does not expose the remote-provider API (only reverse-connect workers do)." });
      }
      done();
    });
  }

  // (The X-Request-Id request/response logging that used to sit here was dead
  // code: its only sender was the direct-URL outbound mode removed in c6b04d8.
  // registerTraceContext above supersedes it and works for every request, not
  // just proxied ones.)

  // Handle CORS preflight requests
  server.options("/*", async (req, reply) => {
    return reply.code(204).send();
  });

  // Public config endpoint — no auth required, must be before Clerk plugin
  server.get("/api/config", async () => ({
    authEnabled,
    clerkPublishableKey: authEnabled ? process.env.CLERK_PUBLISHABLE_KEY : undefined,
    // No hub runs projects itself; kept for UIs that still read the field.
    localProjectsEnabled: false,
    discordInviteUrl: process.env.VIBEDECKX_DISCORD_URL || undefined,
    // Capability flag for the reverse-connect identity preflight. Workers
    // check this before calling /api/reverse-connect/identity so an auth
    // middleware 401 from an older hub (which lacks the endpoint AND its
    // exemptions) is never confused with a genuinely rejected token.
    reverseConnectIdentity: true,
    // Per-session cross-remote grants (the composer's "Remote access").
    // Off without a public URL (no gateway token is minted at all) and off in
    // solo/no-auth mode (the mint refuses an unscoped token), so the UI hides
    // the entry rather than offering a control that cannot do anything.
    crossRemoteSessionGrants: crossRemoteMcpEnabled() && authEnabled,
    // Preview links (the Preview tab). Off when no preview host is configured
    // — the UI then explains how to enable it instead of offering dead controls.
    previewLinks: previewHost !== null,
  }));

  // Register plugins and routes
  server.register(sharedServices, { storage: opts.storage, authEnabled, isReverseConnectWorker: acceptRemote });
  server.register(fastifyWebsocket);
  // Multipart uploads (Files page drag-and-drop). 50MB per-file cap; the
  // remote-upload path is further bounded by the 16MB JSON bodyLimit.
  server.register(fastifyMultipart, {
    limits: { fileSize: 50 * 1024 * 1024, files: 50 },
  });

  // Conditionally register Clerk auth for API routes when auth is enabled.
  // We use a manual preHandler instead of clerkPlugin because clerkPlugin uses fp()
  // (escapes encapsulation) and registers a global preHandler that calls
  // authenticateRequest() on ALL requests — including WebSocket upgrades.
  // For WS upgrades (no Authorization header), Clerk returns a 307 redirect or throws,
  // killing the connection before the route handler runs.
  if (authEnabled) {
    server.decorateRequest("auth", null);
    server.addHook("preHandler", async (req, reply) => {
      // Skip WebSocket upgrades — they handle auth via query param token
      if (req.headers.upgrade?.toLowerCase() === "websocket") return;

      // Skip the reverse-connect identity preflight — it authenticates itself
      // with the connect token (its route is registered after this hook, so
      // unlike /api/config it can't rely on registration order to escape).
      if (req.url.split("?")[0] === "/api/reverse-connect/identity") return;

      // Convert Fastify request to standard Request (same as clerkPlugin does)
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value) headers.set(key, Array.isArray(value) ? value.join(",") : String(value));
      }
      const url = new URL(req.url || "", `${req.protocol}://clerk-dummy`);
      const request = new Request(url, { method: req.method, headers });

      const requestState = await clerkClient.authenticateRequest(request, {
        acceptsToken: "any",
        publishableKey: process.env.CLERK_PUBLISHABLE_KEY,
        secretKey: process.env.CLERK_SECRET_KEY,
      });
      requestState.headers.forEach((value: string, key: string) => reply.header(key, value));
      if (requestState.headers.get("location")) {
        return reply.code(307).send();
      }
      (req as unknown as Record<string, unknown>).auth = requestState.toAuth();
    });
  }

  server.register(websocketRoutes);
  server.register(reverseConnectRoutes);
  server.register(projectRoutes);
  server.register(remoteServerRoutes);
  server.register(workerStatsRoutes);
  server.register(llmUsageRoutes);
  server.register(workerRolloutRoutes);
  server.register(projectRemoteRoutes);
  server.register(searchRoutes);
  server.register(executorRoutes);
  server.register(scheduleRoutes);
  server.register(processRoutes);
  server.register(worktreeRoutes);
  server.register(diffRoutes);
  server.register(fileRoutes);
  server.register(agentSessionRoutes);
  server.register(agentSessionLifecycleRoutes);
  server.register(sessionInventoryRoutes);
  server.register(branchActivityRoutes);
  server.register(mergeStatusRoutes);
  server.register(chatSessionRoutes);
  server.register(projectChatRoutes);
  server.register(projectActivityRoutes);
  server.register(taskRoutes);
  server.register(ruleRoutes);
  server.register(commandRoutes);
  server.register(workflowRunRoutes);
  server.register(settingsRoutes);
  server.register(translateRoutes);
  server.register(ttsRoutes);
  server.register(eventRoutes);
  server.register(notificationRoutes);
  server.register(notificationOutboxRoutes);
  server.register(terminalRoutes);
  server.register(previewLinkRoutes);
  server.register(agentAuthRoutes);
  server.register(agentInstallRoutes);
  server.register(crossRemoteTargetRoutes);

  // The preview proxy needs storage and the tunnel manager, which exist once
  // the shared-services plugin has loaded; until then preview hosts get a 503.
  if (previewDispatch && previewHost) {
    server.addHook("onReady", async () => {
      previewDispatch.setProxy(createPreviewProxy({
        config: previewHost,
        storage: server.storage,
        reverseConnectManager: server.reverseConnectManager,
        auth: server.previewLinks!.auth,
        authEnabled,
        publicUrl: process.env.VIBEDECKX_PUBLIC_URL?.trim() || null,
      }));
    });
  }
  server.register(crossRemoteMcpRoutes);
  server.register(sessionMcpRoutes);

  // 提供静态 UI 文件（reverse-connect worker / --no-ui 模式下不提供）
  if (UI_ROOT) {
    server.register(fastifyStatic, {
      root: UI_ROOT,
      wildcard: false,
      // Cache policy is ours, not send's default (`public, max-age=0`): with no
      // origin Cache-Control, Cloudflare was stamping a 4h TTL on every asset
      // and every reload re-downloaded ~1.2MB of content-hashed chunks.
      cacheControl: false,
      setHeaders: (res, filePath) => {
        res.setHeader("Cache-Control", staticCacheControl(filePath));
      },
    });
  }

  // Catch errors in hooks/handlers (Fastify default logger is disabled, so errors are silent)
  server.addHook("onError", (req, _reply, error, done) => {
    console.error(`[Server] onError: ${req.method} ${redactUrlForLog(req.url)}:`, error);
    done();
  });

  // SPA 路由支持 - 只对非 API 路径返回 index.html
  server.setNotFoundHandler(async (req, reply) => {
    // Detect WebSocket upgrade requests that didn't match any route
    if (req.headers.upgrade?.toLowerCase() === "websocket") {
      console.error(`[WS] 404 - No matching WebSocket route for: ${req.method} ${redactUrlForLog(req.url)}`);
    }
    if (req.url.startsWith("/api/")) {
      return reply.code(404).send({ error: "Not found" });
    }
    if (!UI_ROOT) {
      return reply
        .code(404)
        .type("text/plain")
        .send(
          "Vibedeckx is running in API-only mode (no UI assets installed).\n" +
            "Install the UI with: npm install -g @vibedeckx/ui-dist\n" +
            "or point --ui-dir / VIBEDECKX_UI_DIR at a UI build directory."
        );
    }
    return reply.status(200).sendFile("index.html");
  });

  // Track route count + WebSocket routes so startup confirms WS routes are
  // registered without dumping every static asset (KaTeX fonts etc.) to the log.
  let routeCount = 0;
  const wsRoutes: string[] = [];
  server.addHook("onRoute", (routeOptions) => {
    routeCount += 1;
    if (routeOptions.websocket) {
      const methods = Array.isArray(routeOptions.method) ? routeOptions.method.join(",") : routeOptions.method;
      wsRoutes.push(`${methods} ${routeOptions.url}`);
    }
  });

  // Print a compact diagnostic on ready (confirms WS routes are registered)
  server.addHook("onReady", (done) => {
    console.log(
      `[Server] ${routeCount} routes registered; ${wsRoutes.length} WebSocket route(s):\n` +
        wsRoutes.map((r) => `  ${r}`).join("\n"),
    );
    done();
  });

  let workerLoopback: WorkerLoopbackListener | undefined;

  return {
    // Defaults to loopback (127.0.0.1) so a no-auth instance isn't reachable
    // from the LAN or by other devices on a shared network. Callers opt into
    // wider exposure by passing an explicit host (e.g. "0.0.0.0").
    start: async (port: number, host: string = "127.0.0.1") => {
      await server.listen({ port, host });
      const protocol = tls ? "https" : "http";
      // Loopback base URL for agent-facing local endpoints (session MCP tools).
      // Every bind includes loopback, so 127.0.0.1 is always reachable from the
      // agent processes this instance spawns. Left null under TLS: a loopback
      // https URL can't pass hostname verification against a public cert, and
      // the tool degrades to simply not being offered.
      const boundAddr = server.server.address();
      const boundPort = typeof boundAddr === "object" && boundAddr ? boundAddr.port : port;
      server.agentSessionManager.localApiOrigin = tls ? null : `http://127.0.0.1:${boundPort}`;
      // Wildcard binds include loopback, so localhost is the friendly URL.
      // A specific interface IP isn't reachable via localhost, so show it as-is.
      const displayHost = host === "0.0.0.0" || host === "::" ? "localhost" : host;
      return { url: `${protocol}://${displayHost}:${port}`, port: boundPort };
    },
    startLocal: async (port: number) => {
      await server.listen({ port, host: "127.0.0.1" });
      const addr = server.server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : port;
      // Reverse-connect workers spawn their own agent processes; this is the
      // origin those processes reach the session MCP tools on (see `start`).
      server.agentSessionManager.localApiOrigin = `http://127.0.0.1:${actualPort}`;
      return { url: `http://127.0.0.1:${actualPort}`, port: actualPort, instance: server };
    },
    // The built-in worker's way in when the hub only speaks HTTPS
    // (builtin-worker-listener.ts). Call after start(); closed with the server.
    startWorkerLoopback: async () => {
      workerLoopback ??= await startWorkerLoopbackListener(server.server);
      return workerLoopback;
    },
    close: async () => {
      await workerLoopback?.close();
      await server.close();
    },
  };
};
