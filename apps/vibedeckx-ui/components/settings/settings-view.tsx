"use client";

import { useEffect, useMemo, useState } from "react";
import { Archive, Bot, Info, Network, Palette, Sparkles, TerminalSquare, Volume2 } from "lucide-react";
import { PageHeader } from "@/components/layout";
import { useAppConfig } from "@/hooks/use-app-config";
import { useConnectionStatus } from "@/hooks/global-event-stream";
import { api, getPersistedConfig } from "@/lib/api";
import { AboutSettings } from "./about-settings";
import { AppearanceSettings } from "./appearance-settings";
import { ChatProviderSettings } from "./chat-provider-settings";
import { TtsSettings } from "./tts-settings";
import { ProxySettings } from "./proxy-settings";
import { TerminalSettingsSection } from "./terminal-settings";
import { AgentProcessSettingsSection } from "./agent-process-settings";
import { AgentDefaultsSettingsSection } from "./agent-defaults-settings";
import { SessionRetentionSettingsSection } from "./session-retention-settings";
import {
  SettingsLayout,
  SettingsSection,
  type SettingsNavItem,
} from "./settings-shell";

const NAV: SettingsNavItem[] = [
  { id: "appearance", label: "Appearance", Icon: Palette, group: "Workspace" },
  { id: "terminal", label: "Terminal", Icon: TerminalSquare, group: "Workspace" },
  { id: "ai-chat", label: "AI Chat", Icon: Sparkles, group: "AI" },
  { id: "speech", label: "Speech", Icon: Volume2, group: "AI" },
  { id: "agents", label: "Agents", Icon: Bot, group: "AI" },
  { id: "retention", label: "History", Icon: Archive, group: "Data & network" },
  { id: "proxy", label: "Proxy", Icon: Network, group: "Data & network" },
  { id: "about", label: "About", Icon: Info },
];

const ICONS = Object.fromEntries(NAV.map((item) => [item.id, item.Icon]));

export function SettingsView() {
  // In hosted/SaaS mode (--auth) the outbound proxy knob is inert: sessions run
  // on reverse-connected workers, so this front server never dials out through
  // it. Hide the whole Proxy surface there so tenants aren't offered a setting
  // that does nothing — and never even briefly mount ProxySettings (which would
  // fire its own config request) on a null first frame.
  //
  // useAppConfig() starts every fresh hook instance at `config: null` (it reads
  // the cache in an effect, not the initializer). SettingsView only ever mounts
  // after AuthWrapper has already resolved AND persisted the config, so seed the
  // first frame synchronously from that shared, already-resolved value instead
  // of trusting this component's own null first frame. Default to hidden until
  // we positively know auth is OFF, so SaaS is never revealed for a frame; local
  // mode resolves to `authEnabled === false` and shows Proxy without a flash.
  const { config } = useAppConfig();
  const [seededConfig] = useState(getPersistedConfig);
  const authEnabled = (config ?? seededConfig)?.authEnabled;
  const proxyHidden = authEnabled !== false;
  // Hosted mode runs every user on one admin-chosen AI Chat model, so the
  // section is shown only to admins (the server decides). Hidden until known.
  const [chatEditable, setChatEditable] = useState(false);
  useEffect(() => {
    if (authEnabled !== true) return;
    let cancelled = false;
    api
      .getChatProviderAccess()
      .then((access) => {
        if (!cancelled) setChatEditable(access.editable);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [authEnabled]);
  const aiChatHidden = authEnabled === false ? false : !chatEditable;
  const { updateAvailable } = useConnectionStatus();
  const nav = useMemo(
    () =>
      NAV.filter(
        (item) => !(proxyHidden && item.id === "proxy") && !(aiChatHidden && item.id === "ai-chat"),
      ).map((item) => (item.id === "about" && updateAvailable ? { ...item, badge: "Update" } : item)),
    [proxyHidden, aiChatHidden, updateAvailable],
  );

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <PageHeader
        title="Settings"
        description="Theme, intelligence, terminal, and network preferences."
      />

      <SettingsLayout nav={nav}>
        <SettingsSection
          id="appearance"
          Icon={ICONS["appearance"]}
          label="Appearance"
          description="Visual surface for the workspace. Affects every view."
        >
          <AppearanceSettings />
        </SettingsSection>

        <SettingsSection
          id="terminal"
          Icon={ICONS["terminal"]}
          label="Terminal"
          description="Buffer size and typography for the executor terminal."
        >
          <TerminalSettingsSection />
        </SettingsSection>

        {!aiChatHidden && (
          <SettingsSection
            id="ai-chat"
            Icon={ICONS["ai-chat"]}
            label="AI Chat"
            description={
              authEnabled
                ? "Model every user's orchestrator chat runs on. Only administrators see this."
                : "Provider, credentials, and default model used for the orchestrator chat."
            }
          >
            <ChatProviderSettings />
          </SettingsSection>
        )}

        <SettingsSection
          id="speech"
          Icon={ICONS["speech"]}
          label="Speech"
          description="Text-to-speech provider and voice used to read agent replies aloud."
        >
          <TtsSettings />
        </SettingsSection>

        <SettingsSection
          id="agents"
          Icon={ICONS["agents"]}
          label="Agents"
          description="Default agent for new sessions, and resident process limits per workspace branch."
        >
          <div className="flex flex-col gap-4">
            <AgentDefaultsSettingsSection />
            <AgentProcessSettingsSection />
          </div>
        </SettingsSection>

        <SettingsSection
          id="retention"
          Icon={ICONS["retention"]}
          label="History"
          description="How long finished sessions are kept before they are deleted."
        >
          <SessionRetentionSettingsSection />
        </SettingsSection>

        {!proxyHidden && (
          <SettingsSection
            id="proxy"
          Icon={ICONS["proxy"]}
            label="Proxy"
            description="Outbound network routing for AI providers and remote servers."
          >
            <ProxySettings />
          </SettingsSection>
        )}

        <SettingsSection
          id="about"
          Icon={ICONS["about"]}
          label="About"
          description="Build fingerprints of this tab and the server, for update checks and bug reports."
        >
          <AboutSettings />
        </SettingsSection>
      </SettingsLayout>
    </div>
  );
}
