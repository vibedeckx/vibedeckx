"use client";

import { Check, RotateCcw } from "lucide-react";
import { useTheme, type Theme } from "@/hooks/use-theme";
import { useConversationSettings } from "@/hooks/use-conversation-settings";
import { CONVERSATION_SETTINGS_LIMITS, DEFAULT_CONVERSATION_SETTINGS } from "@/lib/api";
import { Slider } from "@/components/ui/slider";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  SettingsActions,
  SettingsCard,
  SettingsCardBlock,
  SettingsRow,
} from "./settings-shell";

const THEME_OPTIONS: ReadonlyArray<{ value: Theme; label: string }> = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System (follow OS)" },
];

const { fontSizeMin, fontSizeMax } = CONVERSATION_SETTINGS_LIMITS;

export function AppearanceSettings() {
  const { theme, setTheme } = useTheme();
  const {
    settings,
    setAgentFontSize,
    setChatFontSize,
    setFilesTreeFontSize,
    setFilesContentFontSize,
    setTasksFontSize,
  } = useConversationSettings();

  const handleReset = () => {
    setAgentFontSize(DEFAULT_CONVERSATION_SETTINGS.agentFontSize);
    setChatFontSize(DEFAULT_CONVERSATION_SETTINGS.chatFontSize);
    setFilesTreeFontSize(DEFAULT_CONVERSATION_SETTINGS.filesTreeFontSize);
    setFilesContentFontSize(DEFAULT_CONVERSATION_SETTINGS.filesContentFontSize);
    setTasksFontSize(DEFAULT_CONVERSATION_SETTINGS.tasksFontSize);
  };

  return (
    <>
      <SettingsCard title="Theme">
        <SettingsCardBlock>
          <div
            role="radiogroup"
            aria-label="Theme"
            className="grid grid-cols-1 gap-3 @min-[560px]/settings:grid-cols-3"
          >
            {THEME_OPTIONS.map((opt) => {
              const selected = theme === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => setTheme(opt.value)}
                  className={cn(
                    "flex flex-col gap-2 rounded-[10px] border bg-card p-1.5 text-left transition-[border-color,box-shadow] duration-150",
                    "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                    selected
                      ? "border-primary shadow-[0_0_0_3px_color-mix(in_oklch,var(--primary)_18%,transparent)]"
                      : "border-border hover:border-foreground/25",
                  )}
                >
                  <ThemePreview theme={opt.value} />
                  <span className="flex items-center justify-between px-1 pb-0.5 text-[12px] font-medium text-foreground">
                    {opt.label}
                    {selected && <Check className="h-3 w-3 text-primary" />}
                  </span>
                </button>
              );
            })}
          </div>
        </SettingsCardBlock>
      </SettingsCard>

      <SettingsCard title="Font sizes">
        <FontSizeRow
          label="Agent session, Project Chat"
          hint="Message body and tool output; chrome stays fixed."
          value={settings.agentFontSize}
          onChange={setAgentFontSize}
        />
        <FontSizeRow
          label="Chat session"
          hint="The orchestrator chat conversation."
          value={settings.chatFontSize}
          onChange={setChatFontSize}
        />
        <FontSizeRow
          label="File tree, File search"
          hint="The file list and search results in the Files tab."
          value={settings.filesTreeFontSize}
          onChange={setFilesTreeFontSize}
        />
        <FontSizeRow
          label="File content"
          hint="File preview and code in the Files tab."
          value={settings.filesContentFontSize}
          onChange={setFilesContentFontSize}
        />
        <FontSizeRow
          label="Task description"
          hint="Body text in the Tasks side panel — an open task or a new draft."
          value={settings.tasksFontSize}
          onChange={setTasksFontSize}
        />
        <SettingsActions>
          <Button variant="ghost" size="sm" onClick={handleReset}>
            <RotateCcw className="h-3.5 w-3.5 mr-1.5" />
            Reset to defaults
          </Button>
        </SettingsActions>
      </SettingsCard>
    </>
  );
}

// Miniature app chrome (rail + content) painted in fixed light/dark colors so
// each tile previews its theme regardless of the one currently applied.
const PREVIEW_PALETTE = {
  light: {
    bg: "oklch(0.99 0.003 250)",
    side: "oklch(0.965 0.004 250)",
    bar: "oklch(0.88 0.006 260)",
    card: "white",
    cardBorder: "oklch(0.92 0.005 260)",
  },
  dark: {
    bg: "oklch(0.2 0 0)",
    side: "oklch(0.231 0 0)",
    bar: "oklch(0.36 0 0)",
    card: "oklch(0.25 0 0)",
    cardBorder: "oklch(0.3 0 0)",
  },
} as const;

function PreviewPane({ mode }: { mode: "light" | "dark" }) {
  const p = PREVIEW_PALETTE[mode];
  return (
    <div className="grid h-full grid-cols-[28%_1fr]" style={{ background: p.bg }}>
      <div className="flex flex-col gap-[5px] px-1.5 py-2" style={{ background: p.side }}>
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-[5px] rounded-[3px]" style={{ background: p.bar }} />
        ))}
      </div>
      <div className="flex flex-col gap-1.5 p-2">
        <div className="h-[5px] w-3/5 rounded-[3px] bg-primary" />
        <div
          className="flex-1 rounded-[4px] border"
          style={{ background: p.card, borderColor: p.cardBorder }}
        />
      </div>
    </div>
  );
}

function ThemePreview({ theme }: { theme: Theme }) {
  return (
    <div aria-hidden className="h-[78px] overflow-hidden rounded-[7px] border border-border">
      {theme === "system" ? (
        <div className="grid h-full grid-cols-2">
          <PreviewPane mode="light" />
          <PreviewPane mode="dark" />
        </div>
      ) : (
        <PreviewPane mode={theme} />
      )}
    </div>
  );
}

function FontSizeRow({
  label,
  hint,
  value,
  onChange,
}: {
  label: string;
  hint: string;
  value: number;
  onChange: (px: number) => void;
}) {
  return (
    <SettingsRow label={label} hint={hint}>
      <div className="flex w-full items-center gap-3">
        <span className="font-mono text-[10.5px] text-muted-foreground/80 tabular-nums">
          {fontSizeMin}
        </span>
        <Slider
          aria-label={label}
          min={fontSizeMin}
          max={fontSizeMax}
          step={1}
          value={[value]}
          onValueChange={(v) => onChange(v[0])}
          className="flex-1"
        />
        <span className="font-mono text-[10.5px] text-muted-foreground/80 tabular-nums">
          {fontSizeMax}
        </span>
        <span className="w-[42px] shrink-0 text-right font-mono text-[11.5px] text-foreground/85 tabular-nums">
          {value} px
        </span>
      </div>
    </SettingsRow>
  );
}
