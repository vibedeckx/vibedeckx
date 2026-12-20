"use client";

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { getAgentProviders, type AgentProviderInfo } from "@/lib/api";
import { getAgentMetadata } from "@/lib/agent-metadata";
import {
  resolveDefaultAgentType,
  saveAgentDefaults,
  useAgentDefaults,
} from "@/hooks/use-agent-defaults";
import { SettingsCard, SettingsRow } from "./settings-shell";

const LAST_USED = "last";
const FIXED_PREFIX = "fixed:";

export function AgentDefaultsSettingsSection() {
  const { settings } = useAgentDefaults();
  const [providers, setProviders] = useState<AgentProviderInfo[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    getAgentProviders().then(setProviders).catch(() => {});
  }, []);

  if (!settings) {
    return (
      <div className="flex items-center justify-center py-6">
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const value = settings.mode === "fixed" ? `${FIXED_PREFIX}${settings.fixedAgentType}` : LAST_USED;
  const nameOf = (type: string) => getAgentMetadata(type, providers).displayName;
  // A stored agent the server no longer offers still needs an item to show.
  const options = providers.some((p) => p.type === settings.fixedAgentType)
    ? providers
    : [...providers, { type: settings.fixedAgentType, displayName: nameOf(settings.fixedAgentType) }];

  const handleChange = async (next: string) => {
    if (next === value) return;
    setSaving(true);
    try {
      await saveAgentDefaults(
        next === LAST_USED
          ? { mode: "last" }
          : { mode: "fixed", fixedAgentType: next.slice(FIXED_PREFIX.length) },
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to save default agent", {
        id: "settings-agent-defaults",
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsCard>
      <SettingsRow
        label="New sessions start with"
        hint={
          settings.mode === "last" ? (
            <span>
              The agent of the session you last started or switched by hand — reviews,
              loops and sessions Commander starts don&apos;t count. Now:{" "}
              <span className="text-foreground/70">{nameOf(resolveDefaultAgentType(settings))}</span>
            </span>
          ) : (
            "Every new session in the Agent window starts with this agent. You can still change it before sending."
          )
        }
      >
        <div className="flex w-full items-center gap-2">
          <Select value={value} onValueChange={handleChange} disabled={saving}>
            <SelectTrigger aria-label="New sessions start with" className="w-full text-[12.5px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={LAST_USED} className="text-[12.5px]">
                Last used agent
              </SelectItem>
              {options.map((p) => (
                <SelectItem key={p.type} value={`${FIXED_PREFIX}${p.type}`} className="text-[12.5px]">
                  {nameOf(p.type)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {saving && <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />}
        </div>
      </SettingsRow>
    </SettingsCard>
  );
}
