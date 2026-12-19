"use client";

import { useState, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  api,
  PROVIDERS,
  PROVIDER_IDS,
  defaultChatProviderConfig,
  defaultModelChoice,
  emptyByProvider,
  type ChatProviderConfig,
  type ModelChoice,
  type ProviderId,
} from "@/lib/api";
import {
  Loader2,
  Sparkles,
  Triangle,
  Waypoints,
  type LucideIcon,
} from "lucide-react";
import {
  SettingsActions,
  SettingsCard,
  SettingsCardHeading,
  SettingsCode,
  SettingsRow,
} from "./settings-shell";
import { toast } from "sonner";

const TOAST_ID = "settings-ai-chat";

const PROVIDER_ICONS: Record<ProviderId, LucideIcon> = {
  deepseek: Sparkles,
  openrouter: Waypoints,
  gateway: Triangle,
};

/** Provider + model selectors for one model slot (main or fast). */
function ModelSlot({
  name,
  value,
  onChange,
  availableProviders,
}: {
  name: string;
  value: ModelChoice;
  onChange: (next: ModelChoice) => void;
  /** Hosted mode: only providers with a server env key can be picked. */
  availableProviders?: ProviderId[];
}) {
  const def = PROVIDERS[value.provider];
  return (
    <div className="flex w-full flex-col gap-2">
      <Select
        value={value.provider}
        onValueChange={(provider) => onChange(defaultModelChoice(provider as ProviderId))}
      >
        <SelectTrigger aria-label={`${name} provider`} className="w-full text-[12.5px]">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {PROVIDER_IDS.map((id) => {
            const Icon = PROVIDER_ICONS[id];
            const disabled = availableProviders !== undefined && !availableProviders.includes(id);
            return (
              <SelectItem key={id} value={id} disabled={disabled} className="text-[12.5px]">
                <Icon className="h-3.5 w-3.5 text-muted-foreground" />
                {PROVIDERS[id].label}
                {disabled && <span className="text-muted-foreground">(no server key)</span>}
              </SelectItem>
            );
          })}
        </SelectContent>
      </Select>
      {def.models ? (
        <Select value={value.model} onValueChange={(model) => onChange({ ...value, model })}>
          <SelectTrigger aria-label={`${name} model`} className="w-full font-mono text-[12.5px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {def.models.map((model) => (
              <SelectItem key={model} value={model} className="font-mono text-[12.5px]">
                {def.modelLabels?.[model] ?? model}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : (
        <Input
          aria-label={`${name} model`}
          className="font-mono text-[12.5px]"
          placeholder={def.placeholder}
          value={value.model}
          onChange={(e) => onChange({ ...value, model: e.target.value })}
        />
      )}
    </div>
  );
}

export function ChatProviderSettings() {
  const [apiKeys, setApiKeys] = useState<Record<ProviderId, string>>(() =>
    defaultChatProviderConfig().apiKeys,
  );
  const [keyDirty, setKeyDirty] = useState<Record<ProviderId, boolean>>(() =>
    emptyByProvider(false),
  );
  const [main, setMain] = useState<ModelChoice>(() => defaultModelChoice());
  const [fast, setFast] = useState<ModelChoice>(() => defaultModelChoice());
  // Only edited slots are sent on Save, so a stale tab editing one slot can't
  // revert another admin's newer change to the other (the PUT merges).
  const [mainDirty, setMainDirty] = useState(false);
  const [fastDirty, setFastDirty] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  // Hosted mode: one admin-chosen model for all users, keys from server env.
  const [envKeyProviders, setEnvKeyProviders] = useState<ProviderId[] | null>(null);
  const platform = envKeyProviders !== null;

  useEffect(() => {
    setLoading(true);
    setLoadError(null);
    api
      .getChatProviderSettings()
      .then((config) => {
        setApiKeys(config.apiKeys);
        setMain(config.main);
        setFast(config.fast);
        setMainDirty(false);
        setFastDirty(false);
        setKeyDirty(emptyByProvider(false));
        setEnvKeyProviders(config.scope === "platform" ? (config.envKeyProviders ?? []) : null);
      })
      .catch((e) => setLoadError(e instanceof Error ? e.message : "Failed to load AI Chat settings"))
      .finally(() => setLoading(false));
  }, [reloadToken]);

  const handleKeyChange = (provider: ProviderId, value: string) => {
    setApiKeys((prev) => ({ ...prev, [provider]: value }));
    setKeyDirty((prev) => ({ ...prev, [provider]: true }));
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const dirtyKeys: Partial<Record<ProviderId, string>> = {};
      for (const id of PROVIDER_IDS) {
        if (keyDirty[id]) dirtyKeys[id] = apiKeys[id];
      }
      const payload: Partial<ChatProviderConfig> = {};
      if (mainDirty) payload.main = main;
      if (fastDirty) payload.fast = fast;
      if (!platform && Object.keys(dirtyKeys).length > 0) {
        payload.apiKeys = dirtyKeys as Record<ProviderId, string>;
      }

      const updated = await api.updateChatProviderSettings(payload);
      setApiKeys(updated.apiKeys);
      setMain(updated.main);
      setFast(updated.fast);
      setMainDirty(false);
      setFastDirty(false);
      setKeyDirty(emptyByProvider(false));
      toast.success("AI Chat settings saved", { id: TOAST_ID });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to save AI Chat settings", { id: TOAST_ID });
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-6">
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="flex items-center justify-between gap-3 py-4 text-[12.5px]">
        <span className="text-destructive">{loadError}</span>
        <Button size="sm" variant="outline" onClick={() => setReloadToken((n) => n + 1)}>
          Retry
        </Button>
      </div>
    );
  }

  return (
    <SettingsCard title={platform ? "Platform model" : "API keys"}>
        {platform && (
          <SettingsRow
            label="API keys"
            hint={
              <>
                Hosted mode reads keys from the server environment only. Every user runs on the
                models below; set a provider&apos;s env var (e.g.{" "}
                <SettingsCode>{PROVIDERS.gateway.envKey}</SettingsCode>) to make it selectable.
              </>
            }
          >
            <span className="text-[12.5px] text-muted-foreground">
              {envKeyProviders.length > 0
                ? envKeyProviders.map((id) => PROVIDERS[id].label).join(", ")
                : "No provider key is set on the server"}
            </span>
          </SettingsRow>
        )}
        {!platform && PROVIDER_IDS.map((id) => {
          const def = PROVIDERS[id];
          const dirty = keyDirty[id];
          const stored = apiKeys[id];
          const Icon = PROVIDER_ICONS[id];
          return (
            <SettingsRow
              key={id}
              htmlFor={`chat-api-key-${id}`}
              label={
                <>
                  <Icon className="h-3.5 w-3.5 text-muted-foreground" />
                  {def.label}
                  {stored && !dirty && (
                    <span className="rounded-full bg-[color-mix(in_oklch,var(--chart-2)_14%,transparent)] px-1.5 py-px text-[10px] font-medium text-[color:var(--chart-2)]">
                      Set
                    </span>
                  )}
                </>
              }
              hint={
                <>
                  Leave empty to fall back to the <SettingsCode>{def.envKey}</SettingsCode> environment
                  variable.
                </>
              }
            >
              <Input
                id={`chat-api-key-${id}`}
                type="password"
                className="font-mono text-[12px]"
                placeholder={stored && !dirty ? stored : (def.keyPlaceholder ?? "sk-...")}
                value={dirty ? stored : ""}
                onChange={(e) => handleKeyChange(id, e.target.value)}
              />
            </SettingsRow>
          );
        })}

        <SettingsCardHeading>Models</SettingsCardHeading>
        <SettingsRow label="Main model" hint={`Powers the chat session. ${PROVIDERS[main.provider].description}.`}>
          <ModelSlot
            name="Main"
            availableProviders={envKeyProviders ?? undefined}
            value={main}
            onChange={(next) => {
              setMain(next);
              setMainDirty(true);
            }}
          />
        </SettingsRow>

        <SettingsRow
          label="Fast model"
          hint="Powers translate and agent session titles. Can use a different provider than the main model."
        >
          <ModelSlot
            name="Fast"
            availableProviders={envKeyProviders ?? undefined}
            value={fast}
            onChange={(next) => {
              setFast(next);
              setFastDirty(true);
            }}
          />
        </SettingsRow>

        <SettingsActions>
          <Button size="sm" onClick={handleSave} disabled={saving}>
            {saving && <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />}
            Save
          </Button>
        </SettingsActions>
    </SettingsCard>
  );
}
