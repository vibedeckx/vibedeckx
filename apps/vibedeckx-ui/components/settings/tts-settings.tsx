"use client";

import { useEffect, useMemo, useState } from "react";
import { Check, ChevronsUpDown, Loader2, Square, Volume2, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Slider } from "@/components/ui/slider";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { api, TtsRequestError, type TtsSettings, type TtsVoice } from "@/lib/api";
import { ttsPlayer, useTtsState } from "@/lib/tts/tts-player";
import {
  SettingsActions,
  SettingsCard,
  SettingsCardBlock,
  SettingsCardHeading,
  SettingsRow,
  SettingsStatus,
} from "./settings-shell";

const PREVIEW_OWNER = "settings:tts-preview";
const TOAST_ID = "settings-speech";
const PREVIEW_TEXT = "你好，这是语音朗读的试听。Hello, this is a preview of the selected voice.";

type Drafts = Record<string, Record<string, string>>;
type Dirty = Record<string, Record<string, boolean>>;

/**
 * Speech (read-aloud) settings. Rendered entirely from the server's provider
 * metadata — credential fields, limits and voices — so adding a provider on
 * the backend needs no change here.
 */
export function TtsSettings() {
  const [settings, setSettings] = useState<TtsSettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [provider, setProvider] = useState("");
  const [drafts, setDrafts] = useState<Drafts>({});
  const [dirty, setDirty] = useState<Dirty>({});
  const [voice, setVoice] = useState("");
  const [rate, setRate] = useState(1);
  const [voices, setVoices] = useState<TtsVoice[] | null>(null);
  const [voicesError, setVoicesError] = useState<string | null>(null);
  const [voicesLoading, setVoicesLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const apply = (next: TtsSettings) => {
    setSettings(next);
    setProvider(next.provider);
    setDrafts(next.credentials);
    setDirty({});
    setVoice(next.voice);
    setRate(next.rate);
  };

  useEffect(() => {
    api
      .getTtsSettings()
      .then(apply)
      .catch((e) => setLoadError(e instanceof Error ? e.message : "Failed to load speech settings"));
  }, []);

  const providerInfo = settings?.providers.find((p) => p.id === provider);
  const savedConfigured = providerInfo?.configured ?? false;

  // The voice list needs working credentials, so it follows the *saved* state.
  useEffect(() => {
    if (!provider || !savedConfigured) {
      setVoices(null);
      return;
    }
    let cancelled = false;
    setVoicesError(null);
    setVoicesLoading(true);
    api
      .listTtsVoices(provider)
      .then((list) => !cancelled && setVoices(list))
      .finally(() => !cancelled && setVoicesLoading(false))
      .catch((e) => {
        if (cancelled) return;
        setVoices(null);
        setVoicesError(e instanceof TtsRequestError && e.code === "tts_auth_failed"
          ? "The provider rejected these credentials."
          : e instanceof Error ? e.message : "Failed to load voices");
      });
    return () => {
      cancelled = true;
    };
  }, [provider, savedConfigured, settings]);

  const setField = (key: string, value: string) => {
    setDrafts((prev) => ({ ...prev, [provider]: { ...prev[provider], [key]: value } }));
    setDirty((prev) => ({ ...prev, [provider]: { ...prev[provider], [key]: true } }));
  };

  const handleProviderChange = (next: string) => {
    setProvider(next);
    const info = settings?.providers.find((p) => p.id === next);
    // A voice belongs to one provider; the server resets it the same way.
    setVoice(next === settings?.provider ? settings.voice : (info?.defaultVoice ?? ""));
  };

  const handleSave = async () => {
    if (!settings) return;
    setSaving(true);
    try {
      const credentials: Drafts = {};
      for (const [id, fields] of Object.entries(dirty)) {
        for (const [key, isDirty] of Object.entries(fields)) {
          if (!isDirty) continue;
          (credentials[id] ??= {})[key] = drafts[id]?.[key] ?? "";
        }
      }
      const updated = await api.updateTtsSettings({
        provider,
        voice,
        rate,
        ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
      });
      apply(updated);
      ttsPlayer.invalidateSettings();
      toast.success("Speech settings saved", { id: TOAST_ID });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to save speech settings", { id: TOAST_ID });
    } finally {
      setSaving(false);
    }
  };

  const playerState = useTtsState();
  const previewing =
    (playerState.status === "loading" || playerState.status === "playing") && playerState.ownerKey === PREVIEW_OWNER;
  useEffect(() => () => ttsPlayer.stopOwnersWithPrefix(PREVIEW_OWNER), []);
  const previewError = playerState.status === "error" && playerState.ownerKey === PREVIEW_OWNER ? playerState.message : null;

  if (loadError) {
    return (
      <SettingsStatus variant="error" icon={<XCircle className="h-3.5 w-3.5" />}>
        {loadError}
      </SettingsStatus>
    );
  }
  if (!settings || !providerInfo) {
    return (
      <div className="flex items-center justify-center py-6">
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const unsavedCredentials = Object.values(dirty[provider] ?? {}).some(Boolean);
  // Hosted mode: the server supplies the credentials; users only pick voice/speed.
  const serverCredentials = settings.credentialSource === "server";

  return (
    <SettingsCard title={settings.providers.length > 1 ? "Provider" : providerInfo.label}>
      {settings.providers.length > 1 && (
        <SettingsRow label="Provider" hint="Service that synthesizes the speech.">
          <Select value={provider} onValueChange={handleProviderChange}>
            <SelectTrigger aria-label="Provider" className="w-full text-[12.5px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {settings.providers.map((p) => (
                <SelectItem key={p.id} value={p.id} className="text-[12.5px]">
                  {p.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsRow>
      )}

      {serverCredentials && !savedConfigured && (
        <SettingsBlockNote>Speech isn&apos;t set up on this server yet.</SettingsBlockNote>
      )}

      {!serverCredentials && providerInfo.credentialFields.map((field) => {
        const value = drafts[provider]?.[field.key] ?? "";
        const isDirty = dirty[provider]?.[field.key] ?? false;
        return (
          <SettingsRow
            key={field.key}
            label={field.label}
            htmlFor={`tts-${provider}-${field.key}`}
            mono
            hint={field.fromEnv ? "Leave empty to use the server's default." : undefined}
          >
            <Input
              id={`tts-${provider}-${field.key}`}
              type={field.secret ? "password" : "text"}
              className="font-mono text-[12px]"
              // Secrets show their stored mask as a placeholder; typing replaces them.
              placeholder={field.secret && value && !isDirty ? value : field.placeholder}
              value={field.secret && !isDirty ? "" : value}
              onChange={(e) => setField(field.key, e.target.value)}
              autoComplete="off"
            />
          </SettingsRow>
        );
      })}

      <SettingsCardHeading>Voice</SettingsCardHeading>

      <SettingsRow
        label="Voice"
        hint={
          voicesError ??
          (savedConfigured
            ? "Every voice speaks multiple languages and switches on its own. HD voices are only available in some Azure regions."
            : serverCredentials
              ? "Available once speech is set up on this server."
              : "Save your credentials to load the voice list.")
        }
      >
        <VoicePicker value={voice} voices={voices} loading={voicesLoading} disabled={!savedConfigured} onChange={setVoice} />
      </SettingsRow>

      <SettingsRow
        label="Speed"
        hint="Applied during playback, so it works with every voice and takes effect without re-synthesizing."
      >
        <div className="flex w-full items-center gap-3">
          <span className="font-mono text-[10.5px] text-muted-foreground/80 tabular-nums">
            {settings.rateRange.min}×
          </span>
          <Slider
            aria-label="Speed"
            className="flex-1"
            min={settings.rateRange.min}
            max={settings.rateRange.max}
            step={0.05}
            value={[rate]}
            onValueChange={(v) => {
              setRate(Math.round(v[0] * 100) / 100);
            }}
          />
          <span className="font-mono text-[10.5px] text-muted-foreground/80 tabular-nums">
            {settings.rateRange.max}×
          </span>
          <span className="w-[42px] shrink-0 text-right font-mono text-[11.5px] text-foreground/85 tabular-nums">
            {rate.toFixed(2)}×
          </span>
        </div>
      </SettingsRow>

      <SettingsCardBlock className="py-3">
        <p className="text-[11.5px] leading-relaxed text-muted-foreground">
          When you read a message aloud, its text is sent to {providerInfo.label} for synthesis.
        </p>
      </SettingsCardBlock>

      <SettingsActions
        status={
          // Playback failures stay inline: they describe the current preview,
          // not a one-off save.
          previewError && (
            <SettingsStatus variant="error" icon={<XCircle className="h-3.5 w-3.5" />}>
              {previewError}
            </SettingsStatus>
          )
        }
      >
        <Button
          size="sm"
          variant="outline"
          // Previews the unsaved voice / speed, but uses the saved credentials.
          disabled={!savedConfigured || unsavedCredentials}
          title={unsavedCredentials ? "Save the credentials first" : undefined}
          onClick={() => ttsPlayer.toggle(PREVIEW_OWNER, PREVIEW_TEXT, { voice, rate })}
        >
          {previewing ? <Square className="h-3.5 w-3.5 mr-1.5" /> : <Volume2 className="h-3.5 w-3.5 mr-1.5" />}
          {previewing ? "Stop" : "Preview"}
        </Button>
        <Button size="sm" onClick={handleSave} disabled={saving}>
          {saving && <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />}
          Save
        </Button>
      </SettingsActions>
    </SettingsCard>
  );
}

function SettingsBlockNote({ children }: { children: React.ReactNode }) {
  return (
    <SettingsCardBlock className="py-3">
      <p className="text-[11.5px] leading-relaxed text-muted-foreground">{children}</p>
    </SettingsCardBlock>
  );
}

function VoicePicker({
  value,
  voices,
  loading,
  disabled,
  onChange,
}: {
  value: string;
  voices: TtsVoice[] | null;
  loading: boolean;
  disabled: boolean;
  onChange: (voice: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const selected = useMemo(() => voices?.find((v) => v.id === value), [voices, value]);
  const groups = useMemo(() => {
    const byGroup = new Map<string, TtsVoice[]>();
    for (const v of voices ?? []) {
      const heading = v.group ?? (v.multilingual ? "Multilingual" : "All voices");
      byGroup.set(heading, [...(byGroup.get(heading) ?? []), v]);
    }
    return [...byGroup].map(([heading, groupItems]) => ({ heading, items: groupItems }));
  }, [voices]);
  const pick = (id: string) => {
    onChange(id);
    setOpen(false);
    setSearch("");
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          role="combobox"
          aria-expanded={open}
          disabled={disabled}
          className="w-full justify-between font-mono text-[12px] font-normal"
        >
          <span className="truncate">{selected?.label ?? value}</span>
          {loading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin opacity-60" />
          ) : (
            <ChevronsUpDown className="h-3.5 w-3.5 opacity-60" />
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="p-0 w-[var(--radix-popover-trigger-width)]" align="start">
        <Command>
          <CommandInput
            placeholder="Search voices…"
            className="text-[12.5px]"
            value={search}
            onValueChange={setSearch}
          />
          <CommandList className="max-h-72">
            <CommandEmpty>No voice found.</CommandEmpty>
            {groups.map((group) => (
              <CommandGroup key={group.heading} heading={group.heading}>
                {group.items.map((v) => (
                  <CommandItem
                    key={v.id}
                    value={`${v.label} ${v.id}`}
                    onSelect={() => pick(v.id)}
                    className="text-[12.5px]"
                  >
                    <Check className={cn("h-3.5 w-3.5", v.id === value ? "opacity-100" : "opacity-0")} />
                    <span className="truncate">{v.label}</span>
                    <span className="ml-auto font-mono text-[10.5px] text-muted-foreground truncate">{v.id}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
