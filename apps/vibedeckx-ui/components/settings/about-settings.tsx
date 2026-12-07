'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Check, Copy, RefreshCw } from 'lucide-react';
import { UI_BUILD_ID, useConnectionStatus } from '@/hooks/global-event-stream';
import { SettingsCard, SettingsCardBlock, SettingsRow } from './settings-shell';

// Diagnostic surface for version skew: shows the build this tab was born from
// next to the build the server currently serves (from the SSE hello frame).
// When they diverge the mismatch is visible right here — a bug-report
// screenshot answers "which build are you on?" without asking.
function BuildRow({ label, value }: { label: string; value: string | null }) {
  const [copied, setCopied] = useState(false);
  return (
    <SettingsRow label={label}>
      <span className="flex min-w-0 items-center gap-1">
        <code className="truncate font-mono text-[11.5px] text-foreground/85">{value ?? '—'}</code>
        {value && (
          <button
            type="button"
            aria-label={`复制 ${label}`}
            title="复制"
            className="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            onClick={() => {
              void navigator.clipboard.writeText(value).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              });
            }}
          >
            {copied ? <Check className="h-3 w-3 text-green-600" /> : <Copy className="h-3 w-3" />}
          </button>
        )}
      </span>
    </SettingsRow>
  );
}

export function AboutSettings() {
  const { serverBuildId, updateAvailable } = useConnectionStatus();
  const inSync = UI_BUILD_ID !== null && serverBuildId !== null && UI_BUILD_ID === serverBuildId;

  return (
    <SettingsCard
      title="Build"
      aside={
        inSync ? (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[color-mix(in_oklch,var(--chart-2)_14%,transparent)] px-2 py-px text-[10.5px] font-medium text-[color:var(--chart-2)]">
            <span className="h-1.5 w-1.5 rounded-full bg-[color:var(--chart-2)]" />
            当前已是最新版本
          </span>
        ) : null
      }
    >
      <BuildRow label="UI build" value={UI_BUILD_ID} />
      <BuildRow label="Server build" value={serverBuildId} />

      {updateAvailable && (
        <SettingsCardBlock className="flex items-center justify-between gap-3 bg-[color-mix(in_oklch,var(--chart-3)_8%,var(--card))] py-3">
          <span className="text-[12.5px] text-[color:var(--chart-3)]">
            服务器已更新到新版本，刷新页面即可加载。
          </span>
          <Button size="sm" onClick={() => window.location.reload()}>
            <RefreshCw className="h-3.5 w-3.5 mr-1.5" />
            刷新
          </Button>
        </SettingsCardBlock>
      )}

      <SettingsCardBlock className="py-3">
        <p className="text-[11.5px] leading-relaxed text-muted-foreground">
          构建指纹在构建时取自 git 提交号，用于检测浏览器中的 UI 与服务器提供的 UI 是否为同一次构建。报告问题时请附上以上信息。
        </p>
      </SettingsCardBlock>
    </SettingsCard>
  );
}
