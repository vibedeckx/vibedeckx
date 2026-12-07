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
  CheckCircle2,
  Loader2,
  Sparkles,
  Triangle,
  Waypoints,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import {
  SettingsActions,
  SettingsCard,
  SettingsCardHeading,
  SettingsCode,
  SettingsRow,
  SettingsStatus,
} from "./settings-shell";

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
}: {
  name: string;
  value: ModelChoice;
  onChange: (next: ModelChoice) => void;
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
            return (
              <SelectItem key={id} value={id} className="text-[12.5px]">
                <Icon className="h-3.5 w-3.5 text-muted-foreground" />
                {PROVIDERS[id].label}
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
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    api
      .getChatProviderSettings()
      .then((config) => {
        setApiKeys(config.apiKeys);
        setMain(config.main);
        setFast(config.fast);
        setKeyDirty(emptyByProvider(false));
      })
      .finally(() => setLoading(false));
  }, []);

  const clearMessage = () => setSaveMessage(null);

  const handleKeyChange = (provider: ProviderId, value: string) => {
    setApiKeys((prev) => ({ ...prev, [provider]: value }));
    setKeyDirty((prev) => ({ ...prev, [provider]: true }));
    clearMessage();
  };

  const handleSave = async () => {
    setSaving(true);
    setSaveMessage(null);
    try {
      const dirtyKeys: Partial<Record<ProviderId, string>> = {};
      for (const id of PROVIDER_IDS) {
        if (keyDirty[id]) dirtyKeys[id] = apiKeys[id];
      }
      const payload: Partial<ChatProviderConfig> = { main, fast };
      if (Object.keys(dirtyKeys).length > 0) {
        payload.apiKeys = dirtyKeys as Record<ProviderId, string>;
      }

      const updated = await api.updateChatProviderSettings(payload);
      setApiKeys(updated.apiKeys);
      setMain(updated.main);
      setFast(updated.fast);
      setKeyDirty(emptyByProvider(false));
      setSaveMessage("Settings saved");
      setTimeout(() => setSaveMessage(null), 2000);
    } catch (e) {
      setSaveMessage(e instanceof Error ? e.message : "Failed to save");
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

  return (
    <SettingsCard title="API keys">
        {PROVIDER_IDS.map((id) => {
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
            value={main}
            onChange={(next) => {
              setMain(next);
              clearMessage();
            }}
          />
        </SettingsRow>

        <SettingsRow
          label="Fast model"
          hint="Powers translate and agent session titles. Can use a different provider than the main model."
        >
          <ModelSlot
            name="Fast"
            value={fast}
            onChange={(next) => {
              setFast(next);
              clearMessage();
            }}
          />
        </SettingsRow>

        <SettingsActions
          status={
            saveMessage && (
              <SettingsStatus
                variant={saveMessage === "Settings saved" ? "success" : "error"}
                icon={
                  saveMessage === "Settings saved" ? (
                    <CheckCircle2 className="h-3.5 w-3.5" />
                  ) : (
                    <XCircle className="h-3.5 w-3.5" />
                  )
                }
              >
                {saveMessage}
              </SettingsStatus>
            )
          }
        >
          <Button size="sm" onClick={handleSave} disabled={saving}>
            {saving && <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />}
            Save
          </Button>
        </SettingsActions>
    </SettingsCard>
  );
}
