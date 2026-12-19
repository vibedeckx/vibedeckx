import type { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import type { ProxyConfig } from "../utils/proxy-manager.js";
import {
  envKeyProviders,
  getChatModelScope,
  getChatProviderConfig,
  parseChatProviderConfig,
  parsePlatformChatConfig,
  PLATFORM_CHAT_MODEL_KEY,
  normalizeModel,
  isProviderId,
  PROVIDER_IDS,
  PROVIDERS,
  type ChatProviderConfig,
  type ModelChoice,
  type ProviderId,
} from "../utils/chat-model.js";
import { requireAuth } from "../server.js";
import { resolveUserId } from "../utils/resolve-user-id.js";
import { isAdminUser } from "../utils/admin-users.js";
import "../server-types.js";
import type { FastifyRequest, FastifyReply } from "fastify";
import {
  AGENT_PROCESS_SETTING_KEY,
  AGENT_PROCESS_SETTINGS_LIMITS,
  DEFAULT_AGENT_PROCESS_SETTINGS,
  parseStoredAgentProcessSettings,
  type AgentProcessSettings,
} from "../resident-agent-processes.js";
import {
  parseRetentionDays,
  SESSION_RETENTION_DAYS_MAX,
  SESSION_RETENTION_DAYS_MIN,
  SESSION_RETENTION_SETTING_KEY,
  SESSION_RETENTION_SUGGESTED_DAYS,
} from "../session-retention-config.js";
import { pushRetentionToWorkers } from "../session-retention-downlink.js";
import {
  pushAgentProcessSettingsToWorkers,
  resolveUserAgentProcessSettings,
} from "../agent-process-downlink.js";
import {
  AGENT_DEFAULTS_SETTING_KEY,
  isAgentDefaultMode,
  parseAgentDefaults,
  type AgentDefaultsSettings,
} from "../agent-defaults.js";
import { invalidAgentTypeMessage, isAgentType } from "../agent-types.js";

/** Thrown by the chat-provider PUT handler's merge callback to abort the
 * atomic settings.update() write and surface a 400 with the given message. */
class SettingsValidationError extends Error {}

const DEFAULT_PROXY_CONFIG: ProxyConfig = { type: "none", host: "", port: 0 };

export interface TerminalSettings {
  scrollback: number;
  fontSize: number;
  fontFamily: string;
}

const DEFAULT_TERMINAL_SETTINGS: TerminalSettings = {
  scrollback: 1000,
  fontSize: 13,
  fontFamily: 'Menlo, Monaco, "Courier New", monospace',
};

const SCROLLBACK_MIN = 500;
const SCROLLBACK_MAX = 100000;
const FONT_SIZE_MIN = 8;
const FONT_SIZE_MAX = 32;

export interface ConversationSettings {
  agentFontSize: number;
  chatFontSize: number;
  filesTreeFontSize: number;
  filesContentFontSize: number;
  tasksFontSize: number;
}

const DEFAULT_CONVERSATION_SETTINGS: ConversationSettings = {
  agentFontSize: 16,
  chatFontSize: 15,
  filesTreeFontSize: 14,
  filesContentFontSize: 14,
  tasksFontSize: 14,
};

const CONV_FONT_SIZE_MIN = 12;
const CONV_FONT_SIZE_MAX = 22;

function validateConvFontSize(value: unknown, field: string): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return `${field} must be a finite number`;
  }
  if (!Number.isInteger(value)) {
    return `${field} must be an integer`;
  }
  if (value < CONV_FONT_SIZE_MIN || value > CONV_FONT_SIZE_MAX) {
    return `${field} must be between ${CONV_FONT_SIZE_MIN} and ${CONV_FONT_SIZE_MAX}`;
  }
  return null;
}

function readStoredConversationSettings(saved: string | undefined): ConversationSettings {
  if (!saved) return DEFAULT_CONVERSATION_SETTINGS;
  try {
    const parsed = JSON.parse(saved) as Partial<ConversationSettings>;
    const agentValid =
      typeof parsed.agentFontSize === "number" &&
      validateConvFontSize(parsed.agentFontSize, "agentFontSize") === null;
    const chatValid =
      typeof parsed.chatFontSize === "number" &&
      validateConvFontSize(parsed.chatFontSize, "chatFontSize") === null;
    const filesTreeValid =
      typeof parsed.filesTreeFontSize === "number" &&
      validateConvFontSize(parsed.filesTreeFontSize, "filesTreeFontSize") === null;
    const filesContentValid =
      typeof parsed.filesContentFontSize === "number" &&
      validateConvFontSize(parsed.filesContentFontSize, "filesContentFontSize") === null;
    const tasksValid =
      typeof parsed.tasksFontSize === "number" &&
      validateConvFontSize(parsed.tasksFontSize, "tasksFontSize") === null;
    return {
      agentFontSize: agentValid
        ? (parsed.agentFontSize as number)
        : DEFAULT_CONVERSATION_SETTINGS.agentFontSize,
      chatFontSize: chatValid
        ? (parsed.chatFontSize as number)
        : DEFAULT_CONVERSATION_SETTINGS.chatFontSize,
      filesTreeFontSize: filesTreeValid
        ? (parsed.filesTreeFontSize as number)
        : DEFAULT_CONVERSATION_SETTINGS.filesTreeFontSize,
      filesContentFontSize: filesContentValid
        ? (parsed.filesContentFontSize as number)
        : DEFAULT_CONVERSATION_SETTINGS.filesContentFontSize,
      tasksFontSize: tasksValid
        ? (parsed.tasksFontSize as number)
        : DEFAULT_CONVERSATION_SETTINGS.tasksFontSize,
    };
  } catch {
    return DEFAULT_CONVERSATION_SETTINGS;
  }
}

/**
 * Auth-gate + resolve the settings scope for user-level settings routes.
 * Returns the userId to key `storage.userSettings` by ("local" in no-auth /
 * api-key-proxy mode), or null if a 401 reply was already sent.
 */
function requireSettingsUser(req: FastifyRequest, reply: FastifyReply): string | null {
  const auth = requireAuth(req, reply);
  if (auth === null) return null;
  return resolveUserId(auth);
}

const routes: FastifyPluginAsync = async (fastify) => {
  // Resident agent process limit. On a hub it is per user, and saving pushes
  // it to that user's own workers, where the processes actually run. A
  // reverse-connect worker belongs to one user, so it keeps the value
  // machine-wide — that is what its ensureResidentCapacity reads.
  fastify.get("/api/settings/agent-processes", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (auth === null) return;
    if (fastify.isReverseConnectWorker) {
      const saved = await fastify.storage.settings.get(AGENT_PROCESS_SETTING_KEY);
      return reply.code(200).send(parseStoredAgentProcessSettings(saved) ?? DEFAULT_AGENT_PROCESS_SETTINGS);
    }
    return reply.code(200).send(await resolveUserAgentProcessSettings(fastify.storage, resolveUserId(auth)));
  });

  fastify.put<{ Body: AgentProcessSettings }>("/api/settings/agent-processes", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (auth === null) return;
    const value = req.body?.maxResidentAgentProcesses;
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < AGENT_PROCESS_SETTINGS_LIMITS.min ||
      value > AGENT_PROCESS_SETTINGS_LIMITS.max
    ) {
      return reply.code(400).send({
        error: `maxResidentAgentProcesses must be an integer between ${AGENT_PROCESS_SETTINGS_LIMITS.min} and ${AGENT_PROCESS_SETTINGS_LIMITS.max}`,
      });
    }
    const config = { maxResidentAgentProcesses: value };

    // A worker receiving the hub's push stores it and stops here — it must not
    // push onward to remotes of its own.
    if (fastify.isReverseConnectWorker) {
      await fastify.storage.settings.set(AGENT_PROCESS_SETTING_KEY, JSON.stringify(config));
      return reply.code(200).send(config);
    }

    const userId = resolveUserId(auth);
    await fastify.storage.userSettings.set(userId, AGENT_PROCESS_SETTING_KEY, JSON.stringify(config));
    const workers = await pushAgentProcessSettingsToWorkers(
      { storage: fastify.storage, reverseConnectManager: fastify.reverseConnectManager },
      userId,
      config,
    );
    return reply.code(200).send({ ...config, workers });
  });

  // ---- Session retention ----
  //
  // Server-level (not per-user) and global across workers: one window for the
  // whole deployment (docs/plans/2026-08-08-session-retention.md §3). `days:
  // null` means retention is off, which is also the default.

  fastify.get("/api/settings/session-retention", async (req, reply) => {
    if (requireAuth(req, reply) === null) return;
    const days = parseRetentionDays(await fastify.storage.settings.get(SESSION_RETENTION_SETTING_KEY));
    return reply.code(200).send({
      days,
      suggestedDays: SESSION_RETENTION_SUGGESTED_DAYS,
      minDays: SESSION_RETENTION_DAYS_MIN,
      maxDays: SESSION_RETENTION_DAYS_MAX,
    });
  });

  fastify.put<{ Body: { days: number | null } }>(
    "/api/settings/session-retention",
    async (req, reply) => {
      if (requireAuth(req, reply) === null) return;
      const raw: unknown = req.body?.days;
      // Reject rather than silently coerce. Storing an unparseable value would
      // read back as "off", and an operator who typed 90.5 deserves to be told
      // that retention did not turn on.
      const disabling = raw === null || raw === undefined || raw === "";
      const days = disabling ? null : parseRetentionDays(raw);
      if (!disabling && days === null) {
        return reply.code(400).send({
          error: `days must be null (off) or an integer between ${SESSION_RETENTION_DAYS_MIN} and ${SESSION_RETENTION_DAYS_MAX}`,
        });
      }

      await fastify.storage.settings.set(SESSION_RETENTION_SETTING_KEY, days === null ? "" : String(days));
      console.log(`[Settings] Session retention ${days === null ? "disabled" : `set to ${days} days`}`);

      // Fan the value out to the workers, where the sessions actually live.
      // Failures are reported, not thrown: an offline worker picks the value
      // up when it reconnects.
      const workers = await pushRetentionToWorkers(
        { storage: fastify.storage, reverseConnectManager: fastify.reverseConnectManager },
        days,
      );

      // Run this server's own sweep immediately so the operator sees the
      // effect in seconds instead of concluding the setting did nothing. It is
      // single-flight, so this joins any sweep already in progress.
      void fastify.sessionRetention.sweep();

      return reply.code(200).send({ days, workers });
    },
  );

  // Worker-side receiver for the hub's downlink. Same storage key the local
  // sweeper reads, so a worker needs no separate notion of "pushed" config.
  fastify.put<{ Body: { days: number | null } }>(
    "/api/settings/session-retention/apply",
    async (req, reply) => {
      if (requireAuth(req, reply) === null) return;
      const days = parseRetentionDays(req.body?.days);
      await fastify.storage.settings.set(SESSION_RETENTION_SETTING_KEY, days === null ? "" : String(days));
      console.log(`[Settings] Session retention downlink applied: ${days === null ? "off" : `${days} days`}`);
      void fastify.sessionRetention.sweep();
      return reply.code(200).send({ days });
    },
  );

  // Get proxy settings
  fastify.get("/api/settings/proxy", async (req, reply) => {
    if (requireAuth(req, reply) === null) return;
    const saved = await fastify.storage.settings.get("proxy");
    if (!saved) {
      return reply.code(200).send(DEFAULT_PROXY_CONFIG);
    }
    try {
      const config = JSON.parse(saved) as ProxyConfig;
      return reply.code(200).send(config);
    } catch {
      return reply.code(200).send(DEFAULT_PROXY_CONFIG);
    }
  });

  // Update proxy settings
  fastify.put<{
    Body: ProxyConfig;
  }>("/api/settings/proxy", async (req, reply) => {
    if (requireAuth(req, reply) === null) return;
    const { type, host, port } = req.body;

    if (!type || !["none", "http", "socks5"].includes(type)) {
      return reply.code(400).send({ error: "type must be 'none', 'http', or 'socks5'" });
    }

    if (type !== "none") {
      if (!host || typeof host !== "string" || host.trim() === "") {
        return reply.code(400).send({ error: "host is required when proxy is enabled" });
      }
      if (!port || typeof port !== "number" || port < 1 || port > 65535) {
        return reply.code(400).send({ error: "port must be a number between 1 and 65535" });
      }
    }

    const config: ProxyConfig = {
      type,
      host: type === "none" ? "" : host.trim(),
      port: type === "none" ? 0 : port,
    };

    await fastify.storage.settings.set("proxy", JSON.stringify(config));
    fastify.proxyManager.updateConfig(config);

    console.log(`[Settings] Proxy updated: ${config.type}${config.type !== "none" ? ` ${config.host}:${config.port}` : ""}`);

    return reply.code(200).send(config);
  });

  // Test proxy connection
  fastify.post<{
    Body: ProxyConfig;
  }>("/api/settings/proxy/test", async (req, reply) => {
    if (requireAuth(req, reply) === null) return;
    const { type, host, port } = req.body;

    if (!type || !["none", "http", "socks5"].includes(type)) {
      return reply.code(400).send({ error: "type must be 'none', 'http', or 'socks5'" });
    }

    if (type === "none") {
      return reply.code(200).send({ success: true, message: "Direct connection (no proxy)" });
    }

    if (!host || !port) {
      return reply.code(400).send({ error: "host and port are required" });
    }

    try {
      // Create a temporary proxy manager to test the connection
      const { ProxyManager: PM } = await import("../utils/proxy-manager.js");
      const testPm = new PM();
      testPm.updateConfig({ type, host, port });

      const dispatcher = testPm.getFetchDispatcher();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);

      try {
        const fetchOptions: RequestInit & { dispatcher?: unknown } = {
          signal: controller.signal,
        };
        if (dispatcher) {
          fetchOptions.dispatcher = dispatcher;
        }
        const response = await fetch("https://httpbin.org/get", fetchOptions as RequestInit);
        clearTimeout(timer);

        if (response.ok) {
          return reply.code(200).send({ success: true, message: `Proxy connection successful (status ${response.status})` });
        } else {
          return reply.code(200).send({ success: false, message: `Proxy returned status ${response.status}` });
        }
      } catch (fetchError) {
        clearTimeout(timer);
        const msg = fetchError instanceof Error ? fetchError.message : "Connection failed";
        return reply.code(200).send({ success: false, message: `Proxy connection failed: ${msg}` });
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Unknown error";
      return reply.code(200).send({ success: false, message: `Failed to create proxy: ${msg}` });
    }
  });

  // ---- Chat Provider Settings ----

  function maskApiKey(key: string): string {
    if (!key || key.length <= 4) return key ? "****" : "";
    return "****" + key.slice(-4);
  }

  function maskApiKeys(keys: Record<ProviderId, string>): Record<ProviderId, string> {
    const masked = {} as Record<ProviderId, string>;
    for (const id of PROVIDER_IDS) masked[id] = maskApiKey(keys[id]);
    return masked;
  }

  function serializeConfig(config: ChatProviderConfig) {
    return {
      scope: "user" as const,
      apiKeys: maskApiKeys(config.apiKeys),
      main: config.main,
      fast: config.fast,
    };
  }

  /** Validate + normalize a model choice from the request body, or return an error string. */
  function parseChoice(
    raw: Partial<ModelChoice> | undefined,
    existing: ModelChoice,
    field: string,
  ): ModelChoice | { error: string } {
    if (raw === undefined) return existing;
    const provider = raw.provider !== undefined ? raw.provider : existing.provider;
    if (!isProviderId(provider)) {
      return { error: `${field}.provider must be one of: ${PROVIDER_IDS.join(", ")}` };
    }
    const rawModel = raw.model !== undefined ? raw.model : existing.model;
    const def = PROVIDERS[provider];
    if (def.models && typeof rawModel === "string" && rawModel.length > 0 && !def.models.includes(rawModel)) {
      return { error: `${field}.model for ${provider} must be one of: ${def.models.join(", ")}` };
    }
    return { provider, model: normalizeModel(provider, rawModel) };
  }

  /**
   * Whether the caller may see/edit AI Chat settings. "user" scope (solo):
   * always, it's their own config. "platform" scope (hosted --auth): only
   * operators listed in VIBEDECKX_ADMIN_USER_IDS; the UI hides the section
   * for everyone else.
   */
  fastify.get("/api/settings/chat-provider/access", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (auth === null) return;
    const scope = getChatModelScope();
    return reply.code(200).send({ scope, editable: scope === "user" || isAdminUser(auth) });
  });

  function serializePlatformConfig(config: ChatProviderConfig) {
    return {
      scope: "platform" as const,
      apiKeys: maskApiKeys(config.apiKeys),
      main: config.main,
      fast: config.fast,
      envKeyProviders: envKeyProviders(),
    };
  }

  fastify.get("/api/settings/chat-provider", async (req, reply) => {
    if (getChatModelScope() === "platform") {
      const auth = requireAuth(req, reply);
      if (auth === null) return;
      if (!isAdminUser(auth)) return reply.code(403).send({ error: "Only an administrator can view AI Chat settings" });
      const raw = await fastify.storage.settings.get(PLATFORM_CHAT_MODEL_KEY);
      return reply.code(200).send(serializePlatformConfig(parsePlatformChatConfig(raw)));
    }
    const userId = requireSettingsUser(req, reply);
    if (userId === null) return;
    const config = await getChatProviderConfig(fastify.storage, userId);
    return reply.code(200).send(serializeConfig(config));
  });

  fastify.put<{
    Body: Partial<ChatProviderConfig>;
  }>("/api/settings/chat-provider", async (req, reply) => {
    if (getChatModelScope() === "platform") {
      const auth = requireAuth(req, reply);
      if (auth === null) return;
      if (!isAdminUser(auth)) return reply.code(403).send({ error: "Only an administrator can change AI Chat settings" });
      const { apiKeys, main, fast } = req.body ?? {};
      if (apiKeys !== undefined) {
        return reply.code(400).send({ error: "API keys come from the server's environment variables in hosted mode" });
      }
      const keyed = new Set(envKeyProviders());
      let updated!: ChatProviderConfig;
      try {
        await fastify.storage.settings.update(PLATFORM_CHAT_MODEL_KEY, (current) => {
          const existing = parsePlatformChatConfig(current);
          const mainResult = parseChoice(main, existing.main, "main");
          if ("error" in mainResult) throw new SettingsValidationError(mainResult.error);
          const fastResult = parseChoice(fast, existing.fast, "fast");
          if ("error" in fastResult) throw new SettingsValidationError(fastResult.error);
          for (const [field, choice] of [["main", mainResult], ["fast", fastResult]] as const) {
            if (!keyed.has(choice.provider)) {
              throw new SettingsValidationError(
                `${field}: ${PROVIDERS[choice.provider].label} has no API key — set ${PROVIDERS[choice.provider].envKey} on the server`,
              );
            }
          }
          updated = { apiKeys: existing.apiKeys, main: mainResult, fast: fastResult };
          return JSON.stringify({ main: mainResult, fast: fastResult });
        });
      } catch (err) {
        if (err instanceof SettingsValidationError) return reply.code(400).send({ error: err.message });
        throw err;
      }
      console.log(
        `[Settings] Platform chat model updated by ${auth}: main=${updated.main.provider}/${updated.main.model}, fast=${updated.fast.provider}/${updated.fast.model}`,
      );
      return reply.code(200).send(serializePlatformConfig(updated));
    }

    const userId = requireSettingsUser(req, reply);
    if (userId === null) return;
    const { apiKeys, main, fast } = req.body;

    // Atomic read-modify-write: the merge is computed and persisted inside
    // one storage call (settings.update), so a concurrent chat-provider PUT
    // can no longer land between our read of `existing` and our write and
    // have its apiKey/model change silently reverted (lost update) — this
    // blob holds provider API keys and main/fast model routing, so losing a
    // concurrent edit here is a real functional regression, not just cosmetic.
    let updated!: ChatProviderConfig;
    try {
      await fastify.storage.userSettings.update(userId, "chat_provider", (current) => {
        const existing = parseChatProviderConfig(current);

        // Merge API keys per provider; only providers present in the body are updated.
        const mergedKeys = { ...existing.apiKeys };
        if (apiKeys !== undefined) {
          if (typeof apiKeys !== "object" || apiKeys === null) {
            throw new SettingsValidationError("apiKeys must be an object");
          }
          for (const id of PROVIDER_IDS) {
            const value = (apiKeys as Record<string, unknown>)[id];
            if (value !== undefined) {
              if (typeof value !== "string") {
                throw new SettingsValidationError(`apiKeys.${id} must be a string`);
              }
              mergedKeys[id] = value;
            }
          }
        }

        const mainResult = parseChoice(main, existing.main, "main");
        if ("error" in mainResult) throw new SettingsValidationError(mainResult.error);
        const fastResult = parseChoice(fast, existing.fast, "fast");
        if ("error" in fastResult) throw new SettingsValidationError(fastResult.error);

        updated = { apiKeys: mergedKeys, main: mainResult, fast: fastResult };
        return JSON.stringify(updated);
      });
    } catch (err) {
      if (err instanceof SettingsValidationError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }

    console.log(
      `[Settings] Chat provider updated: main=${updated.main.provider}/${updated.main.model}, fast=${updated.fast.provider}/${updated.fast.model}`,
    );

    return reply.code(200).send(serializeConfig(updated));
  });

  // ---- Terminal Settings ----

  fastify.get("/api/settings/terminal", async (req, reply) => {
    const userId = requireSettingsUser(req, reply);
    if (userId === null) return;
    const saved = await fastify.storage.userSettings.get(userId, "terminal");
    if (!saved) {
      return reply.code(200).send(DEFAULT_TERMINAL_SETTINGS);
    }
    try {
      const parsed = JSON.parse(saved) as Partial<TerminalSettings>;
      return reply.code(200).send({
        scrollback: typeof parsed.scrollback === "number" ? parsed.scrollback : DEFAULT_TERMINAL_SETTINGS.scrollback,
        fontSize: typeof parsed.fontSize === "number" ? parsed.fontSize : DEFAULT_TERMINAL_SETTINGS.fontSize,
        fontFamily: typeof parsed.fontFamily === "string" && parsed.fontFamily.trim()
          ? parsed.fontFamily
          : DEFAULT_TERMINAL_SETTINGS.fontFamily,
      });
    } catch {
      return reply.code(200).send(DEFAULT_TERMINAL_SETTINGS);
    }
  });

  fastify.put<{
    Body: Partial<TerminalSettings>;
  }>("/api/settings/terminal", async (req, reply) => {
    const userId = requireSettingsUser(req, reply);
    if (userId === null) return;
    const { scrollback, fontSize, fontFamily } = req.body;

    if (scrollback !== undefined) {
      if (typeof scrollback !== "number" || !Number.isFinite(scrollback) || scrollback < SCROLLBACK_MIN || scrollback > SCROLLBACK_MAX) {
        return reply.code(400).send({ error: `scrollback must be a number between ${SCROLLBACK_MIN} and ${SCROLLBACK_MAX}` });
      }
    }
    if (fontSize !== undefined) {
      if (typeof fontSize !== "number" || !Number.isFinite(fontSize) || fontSize < FONT_SIZE_MIN || fontSize > FONT_SIZE_MAX) {
        return reply.code(400).send({ error: `fontSize must be a number between ${FONT_SIZE_MIN} and ${FONT_SIZE_MAX}` });
      }
    }
    if (fontFamily !== undefined) {
      if (typeof fontFamily !== "string" || fontFamily.trim() === "") {
        return reply.code(400).send({ error: "fontFamily must be a non-empty string" });
      }
    }

    const saved = await fastify.storage.userSettings.get(userId, "terminal");
    const existing: TerminalSettings = (() => {
      if (!saved) return DEFAULT_TERMINAL_SETTINGS;
      try {
        const parsed = JSON.parse(saved) as Partial<TerminalSettings>;
        return {
          scrollback: typeof parsed.scrollback === "number" ? parsed.scrollback : DEFAULT_TERMINAL_SETTINGS.scrollback,
          fontSize: typeof parsed.fontSize === "number" ? parsed.fontSize : DEFAULT_TERMINAL_SETTINGS.fontSize,
          fontFamily: typeof parsed.fontFamily === "string" && parsed.fontFamily.trim()
            ? parsed.fontFamily
            : DEFAULT_TERMINAL_SETTINGS.fontFamily,
        };
      } catch {
        return DEFAULT_TERMINAL_SETTINGS;
      }
    })();

    const updated: TerminalSettings = {
      scrollback: Math.round(scrollback ?? existing.scrollback),
      fontSize: fontSize ?? existing.fontSize,
      fontFamily: (fontFamily ?? existing.fontFamily).trim(),
    };

    await fastify.storage.userSettings.set(userId, "terminal", JSON.stringify(updated));
    console.log(`[Settings] Terminal updated: scrollback=${updated.scrollback}, fontSize=${updated.fontSize}, fontFamily="${updated.fontFamily}"`);

    return reply.code(200).send(updated);
  });

  // ---- Agent defaults ----
  //
  // Which agent a new Agent-window conversation starts with. Per user; the
  // hub holds it (the UI talks to the hub), so no worker is involved.

  fastify.get("/api/settings/agent-defaults", async (req, reply) => {
    const userId = requireSettingsUser(req, reply);
    if (userId === null) return;
    return reply.code(200).send(parseAgentDefaults(await fastify.storage.userSettings.get(userId, AGENT_DEFAULTS_SETTING_KEY)));
  });

  fastify.put<{
    Body: { mode?: unknown; fixedAgentType?: unknown };
  }>("/api/settings/agent-defaults", async (req, reply) => {
    const userId = requireSettingsUser(req, reply);
    if (userId === null) return;
    const { mode, fixedAgentType } = req.body ?? {};
    if (mode !== undefined && !isAgentDefaultMode(mode)) {
      return reply.code(400).send({ error: "mode must be one of: last, fixed" });
    }
    if (fixedAgentType !== undefined && !isAgentType(fixedAgentType)) {
      return reply.code(400).send({ error: invalidAgentTypeMessage("fixedAgentType") });
    }
    // Atomic merge: a concurrent last-used write must not be lost.
    const saved = await fastify.storage.userSettings.update(userId, AGENT_DEFAULTS_SETTING_KEY, (current) => {
      const existing = parseAgentDefaults(current);
      const next: AgentDefaultsSettings = {
        ...existing,
        mode: mode ?? existing.mode,
        fixedAgentType: fixedAgentType ?? existing.fixedAgentType,
      };
      return JSON.stringify(next);
    });
    return reply.code(200).send(parseAgentDefaults(saved));
  });

  // Called by the Agent window only, when the user starts a conversation or
  // switches its agent by hand — so system-started sessions never count.
  fastify.put<{
    Body: { agentType?: unknown };
  }>("/api/settings/agent-defaults/last-used", async (req, reply) => {
    const userId = requireSettingsUser(req, reply);
    if (userId === null) return;
    const agentType = req.body?.agentType;
    if (!isAgentType(agentType)) {
      return reply.code(400).send({ error: invalidAgentTypeMessage() });
    }
    const saved = await fastify.storage.userSettings.update(userId, AGENT_DEFAULTS_SETTING_KEY, (current) =>
      JSON.stringify({ ...parseAgentDefaults(current), lastUsedAgentType: agentType }),
    );
    return reply.code(200).send(parseAgentDefaults(saved));
  });

  // ---- Conversation Settings ----

  fastify.get("/api/settings/conversation", async (req, reply) => {
    const userId = requireSettingsUser(req, reply);
    if (userId === null) return;
    const saved = await fastify.storage.userSettings.get(userId, "conversation");
    return reply.code(200).send(readStoredConversationSettings(saved));
  });

  fastify.put<{
    Body: Partial<ConversationSettings>;
  }>("/api/settings/conversation", async (req, reply) => {
    const userId = requireSettingsUser(req, reply);
    if (userId === null) return;
    const { agentFontSize, chatFontSize, filesTreeFontSize, filesContentFontSize, tasksFontSize } = req.body;

    if (agentFontSize !== undefined) {
      const err = validateConvFontSize(agentFontSize, "agentFontSize");
      if (err) return reply.code(400).send({ error: err });
    }
    if (chatFontSize !== undefined) {
      const err = validateConvFontSize(chatFontSize, "chatFontSize");
      if (err) return reply.code(400).send({ error: err });
    }
    if (filesTreeFontSize !== undefined) {
      const err = validateConvFontSize(filesTreeFontSize, "filesTreeFontSize");
      if (err) return reply.code(400).send({ error: err });
    }
    if (filesContentFontSize !== undefined) {
      const err = validateConvFontSize(filesContentFontSize, "filesContentFontSize");
      if (err) return reply.code(400).send({ error: err });
    }
    if (tasksFontSize !== undefined) {
      const err = validateConvFontSize(tasksFontSize, "tasksFontSize");
      if (err) return reply.code(400).send({ error: err });
    }

    const existing = readStoredConversationSettings(await fastify.storage.userSettings.get(userId, "conversation"));
    const updated: ConversationSettings = {
      agentFontSize: agentFontSize ?? existing.agentFontSize,
      chatFontSize: chatFontSize ?? existing.chatFontSize,
      filesTreeFontSize: filesTreeFontSize ?? existing.filesTreeFontSize,
      filesContentFontSize: filesContentFontSize ?? existing.filesContentFontSize,
      tasksFontSize: tasksFontSize ?? existing.tasksFontSize,
    };

    await fastify.storage.userSettings.set(userId, "conversation", JSON.stringify(updated));
    console.log(
      `[Settings] Conversation updated: agentFontSize=${updated.agentFontSize}, chatFontSize=${updated.chatFontSize}, filesTreeFontSize=${updated.filesTreeFontSize}, filesContentFontSize=${updated.filesContentFontSize}, tasksFontSize=${updated.tasksFontSize}`,
    );

    return reply.code(200).send(updated);
  });
};

export default fp(routes, { name: "settings-routes" });
