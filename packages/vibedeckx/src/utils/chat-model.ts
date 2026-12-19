import { createDeepSeek } from "@ai-sdk/deepseek";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { createGateway, wrapLanguageModel } from "ai";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyLanguageModel = any;
import type { Storage } from "../storage/types.js";
import { usageMiddleware } from "../usage/middleware.js";
import type { LlmFeature } from "../usage/types.js";

/**
 * Provider registry — the single place where provider-specific knowledge lives.
 * Adding a new provider = add one entry here (and to `ProviderId`); the rest of
 * the app only ever deals with `{ provider, model }` choices.
 */
export type ProviderId = "deepseek" | "openrouter" | "gateway";

export interface ProviderDef {
  id: ProviderId;
  label: string;
  /** Fixed model list (for a dropdown UI), or null for free-form model ids. */
  models: readonly string[] | null;
  defaultModel: string;
  /** Env var consulted when no API key is stored for this provider. */
  envKey: string;
  create: (apiKey: string, model: string) => AnyLanguageModel;
}

export const PROVIDERS: Record<ProviderId, ProviderDef> = {
  deepseek: {
    id: "deepseek",
    label: "DeepSeek",
    models: ["deepseek-v4-flash", "deepseek-v4-pro"],
    defaultModel: "deepseek-v4-flash",
    envKey: "DEEPSEEK_API_KEY",
    create: (apiKey, model) => createDeepSeek({ apiKey })(model),
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    models: null,
    defaultModel: "deepseek/deepseek-chat-v3-0324",
    envKey: "OPENROUTER_API_KEY",
    create: (apiKey, model) => createOpenRouter({ apiKey })(model),
  },
  gateway: {
    id: "gateway",
    label: "Vercel AI Gateway",
    models: null,
    defaultModel: "anthropic/claude-sonnet-5",
    envKey: "AI_GATEWAY_API_KEY",
    create: (apiKey, model) => createGateway({ apiKey })(model),
  },
};

export const PROVIDER_IDS = Object.keys(PROVIDERS) as ProviderId[];

const DEFAULT_PROVIDER: ProviderId = "deepseek";

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === "string" && value in PROVIDERS;
}

/** A single model selection: which provider, and which model on that provider. */
export interface ModelChoice {
  provider: ProviderId;
  model: string;
}

export interface ChatProviderConfig {
  /** One API key per provider, shared across all model uses (main, fast, …). */
  apiKeys: Record<ProviderId, string>;
  /** Model used by the main chat session. */
  main: ModelChoice;
  /** Model used by lightweight background features (translate, session titles). */
  fast: ModelChoice;
}

function defaultApiKeys(): Record<ProviderId, string> {
  const keys = {} as Record<ProviderId, string>;
  for (const id of PROVIDER_IDS) keys[id] = "";
  return keys;
}

function defaultChoice(): ModelChoice {
  return { provider: DEFAULT_PROVIDER, model: PROVIDERS[DEFAULT_PROVIDER].defaultModel };
}

function defaultConfig(): ChatProviderConfig {
  return { apiKeys: defaultApiKeys(), main: defaultChoice(), fast: defaultChoice() };
}

/** Coerce an arbitrary model value to a valid one for the given provider. */
export function normalizeModel(provider: ProviderId, model: unknown): string {
  const def = PROVIDERS[provider];
  if (typeof model === "string" && model.length > 0) {
    if (def.models && !def.models.includes(model)) return def.defaultModel;
    return model;
  }
  return def.defaultModel;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeChoice(raw: any, fallback: ModelChoice): ModelChoice {
  if (!raw || typeof raw !== "object") return { ...fallback };
  const provider = isProviderId(raw.provider) ? raw.provider : fallback.provider;
  return { provider, model: normalizeModel(provider, raw.model) };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeApiKeys(raw: any): Record<ProviderId, string> {
  const keys = defaultApiKeys();
  if (raw && typeof raw === "object") {
    for (const id of PROVIDER_IDS) {
      if (typeof raw[id] === "string") keys[id] = raw[id];
    }
  }
  return keys;
}

/**
 * Migrate the legacy flat config shape
 * `{ provider, deepseekApiKey, deepseekModel, openrouterApiKey, openrouterModel }`
 * into the current `{ apiKeys, main, fast }` shape. `fast` starts equal to
 * `main` so existing installs keep behaving exactly as before.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function migrateLegacyConfig(parsed: any): ChatProviderConfig {
  const provider: ProviderId = isProviderId(parsed.provider) ? parsed.provider : DEFAULT_PROVIDER;
  const apiKeys = defaultApiKeys();
  if (typeof parsed.deepseekApiKey === "string") apiKeys.deepseek = parsed.deepseekApiKey;
  if (typeof parsed.openrouterApiKey === "string") apiKeys.openrouter = parsed.openrouterApiKey;

  const legacyModel = provider === "openrouter" ? parsed.openrouterModel : parsed.deepseekModel;
  const main: ModelChoice = { provider, model: normalizeModel(provider, legacyModel) };
  return { apiKeys, main, fast: { ...main } };
}

/**
 * Pure parse/migrate step, split out of `getChatProviderConfig` so a caller
 * that already has the raw value in hand (e.g. inside an atomic
 * `settings.update` merge callback) doesn't have to re-fetch it from
 * storage to interpret it.
 */
export function parseChatProviderConfig(raw: string | undefined): ChatProviderConfig {
  if (!raw) return defaultConfig();
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return defaultConfig();

    // Current shape
    if ("main" in parsed || "fast" in parsed || "apiKeys" in parsed) {
      const apiKeys = normalizeApiKeys(parsed.apiKeys);
      const main = normalizeChoice(parsed.main, defaultChoice());
      const fast = normalizeChoice(parsed.fast, main);
      return { apiKeys, main, fast };
    }

    // Legacy shape
    return migrateLegacyConfig(parsed);
  } catch {
    return defaultConfig();
  }
}

/**
 * Whose chat model config applies.
 * - "user": solo/no-auth (and workers) — each user (the "local" sentinel) picks
 *   provider, model and may store their own API keys.
 * - "platform": hosted `--auth` hub — the operator picks one main/fast model in
 *   a global setting that every user runs on; keys come only from the server's
 *   env vars, never from the DB, and per-user configs are ignored.
 * Set once at server start (`createServer`).
 */
export type ChatModelScope = "user" | "platform";

let chatModelScope: ChatModelScope = "user";

export function setChatModelScope(scope: ChatModelScope): void {
  chatModelScope = scope;
}

export function getChatModelScope(): ChatModelScope {
  return chatModelScope;
}

/** Global settings key holding the platform `{ main, fast }` choice. */
export const PLATFORM_CHAT_MODEL_KEY = "platform_chat_model";

/** Providers whose API key is present in the server environment. */
export function envKeyProviders(): ProviderId[] {
  return PROVIDER_IDS.filter((id) => Boolean(process.env[PROVIDERS[id].envKey]));
}

/** Parse a `provider:model` env value (model ids may themselves contain `/` or `:`). */
export function parseModelChoiceEnv(raw: string | undefined): ModelChoice | null {
  if (!raw) return null;
  const sep = raw.indexOf(":");
  const provider = (sep === -1 ? raw : raw.slice(0, sep)).trim();
  if (!isProviderId(provider)) return null;
  const model = sep === -1 ? "" : raw.slice(sep + 1).trim();
  return { provider, model: normalizeModel(provider, model) };
}

/**
 * Platform defaults when the operator hasn't saved a choice yet:
 * VIBEDECKX_CHAT_MODEL / VIBEDECKX_FAST_CHAT_MODEL (`provider:model`), else the
 * first provider that has an env key, else the registry default.
 */
function platformDefaults(): { main: ModelChoice; fast: ModelChoice } {
  const firstKeyed = envKeyProviders()[0];
  const main =
    parseModelChoiceEnv(process.env.VIBEDECKX_CHAT_MODEL) ??
    (firstKeyed ? { provider: firstKeyed, model: PROVIDERS[firstKeyed].defaultModel } : defaultChoice());
  const fast = parseModelChoiceEnv(process.env.VIBEDECKX_FAST_CHAT_MODEL) ?? { ...main };
  return { main, fast };
}

/** Parse the stored platform choice. API keys are always empty: env only. */
export function parsePlatformChatConfig(raw: string | undefined): ChatProviderConfig {
  const defaults = platformDefaults();
  let main = defaults.main;
  let fast = defaults.fast;
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        main = normalizeChoice(parsed.main, defaults.main);
        fast = normalizeChoice(parsed.fast, defaults.fast);
      }
    } catch {
      // fall through to defaults
    }
  }
  return { apiKeys: defaultApiKeys(), main, fast };
}

/**
 * Load the chat provider config that applies to one user. In "user" scope
 * that is the user's own row (`userId` = Clerk id or the "local" sentinel);
 * in "platform" scope every user gets the operator's global choice.
 */
export async function getChatProviderConfig(storage: Storage, userId: string): Promise<ChatProviderConfig> {
  if (chatModelScope === "platform") {
    return parsePlatformChatConfig(await storage.settings.get(PLATFORM_CHAT_MODEL_KEY));
  }
  const raw = await storage.userSettings.get(userId, "chat_provider");
  return parseChatProviderConfig(raw);
}

/**
 * The one place a model is built, so every hub-side model call is metered:
 * the usage middleware checks the active usage policy before each call and
 * records tokens + cost after (see usage/). A key from the user's settings is
 * BYOK; falling back to the server's env key means the operator pays.
 */
function resolveModel(
  choice: ModelChoice,
  apiKeys: Record<ProviderId, string>,
  storage: Storage,
  userId: string,
  feature: LlmFeature,
): AnyLanguageModel {
  const def = PROVIDERS[choice.provider];
  const userKey = apiKeys[choice.provider];
  const apiKey = userKey || process.env[def.envKey] || "";
  const model = choice.model || def.defaultModel;
  return wrapLanguageModel({
    model: def.create(apiKey, model),
    middleware: usageMiddleware(
      { userId, feature, provider: choice.provider, model, keySource: userKey ? "byok" : "platform" },
      storage,
    ),
  });
}

/** Whether the given model choice has an API key available (stored or env). */
export function isModelConfigured(config: ChatProviderConfig, choice: ModelChoice): boolean {
  const def = PROVIDERS[choice.provider];
  return Boolean(config.apiKeys[choice.provider] || process.env[def.envKey]);
}

/** Resolve the primary chat model for one user — used by the main chat session. */
export async function resolveChatModel(storage: Storage, userId: string, feature: LlmFeature): Promise<AnyLanguageModel> {
  const config = await getChatProviderConfig(storage, userId);
  return resolveModel(config.main, config.apiKeys, storage, userId, feature);
}

/**
 * Resolve one user's "fast" chat model — used by lightweight background
 * features (translate, agent session titles).
 */
export async function resolveFastChatModel(storage: Storage, userId: string, feature: LlmFeature): Promise<AnyLanguageModel> {
  const config = await getChatProviderConfig(storage, userId);
  return resolveModel(config.fast, config.apiKeys, storage, userId, feature);
}
