'use client';

import { useState, type ReactNode } from 'react';
import { Check, Copy, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/ui/hint';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import type { RemoteServer, WorkerUpgradeAction } from '@/lib/api';
import { SettingsToggle } from './settings-shell';

/**
 * The worker version cell of a Remote Servers row
 * (.dev/worker-auto-upgrade-design.md §7).
 *
 * A worker that updates itself (native service with `self-upgrade:v1`) gets a
 * per-machine Auto-update switch. While it is on there is no Update button —
 * the hub pushes the update by itself — only the progress, plus Restart now
 * when an update is ready but the machine stays busy and Retry after a
 * rollback. With it off, a machine behind its rollout shows `vA → vB` and
 * Update; everything after the click looks the same as automatic.
 * Workers that can't update themselves get the command to run on the machine.
 */

export const DOCKER_UPGRADE_COMMAND = 'docker pull ghcr.io/vibedeckx/worker';
export const CONNECT_UPGRADE_COMMAND = 'vibedeckx connect upgrade';
export const REINSTALL_COMMAND = 'npx vibedeckx@latest connect install';
/** A worker run by hand: `connect upgrade` needs an installed service, so it is restarted on the latest release. */
export const MANUAL_RESTART_COMMAND = 'npx vibedeckx@latest connect';
/** The worker's default data dir; Windows resolves `~` to %USERPROFILE%. */
export const WORKER_LOG_PATH = '~/.vibedeckx/logs/vibedeckx.log';

export const OFFLINE_ACTION_HINT = 'Can be updated once the machine is back online.';

export type WorkerUpdateView =
  /** Never connected: nothing to report yet. */
  | { kind: 'none' }
  /** Connected before, but never reported a version (a very old worker). */
  | { kind: 'unknown-version'; command: string }
  | { kind: 'up-to-date'; version: string }
  /** Nothing to install, but not provably current either (npm newer, not yet rolled out). */
  | { kind: 'version-only'; version: string }
  /** Auto-update on: the hub pushes it on its next check. */
  | { kind: 'update-available'; version: string; target: string }
  /** Auto-update off: the user starts it. */
  | { kind: 'can-update'; version: string; target: string }
  | { kind: 'staging'; version: string; target: string }
  /** Staged; `waiting` = the worker is busy and waits for idle (Restart now). */
  | { kind: 'ready'; version: string; target: string; waiting: boolean }
  | { kind: 'restarting'; version: string; target?: string }
  /**
   * `canRetry`: the rollout still targets the version that failed. `newer`: it
   * moved on to another version — offered as that version, never as a "Retry"
   * (the hub always installs its current target).
   */
  | { kind: 'rolled-back'; version: string; failed?: string; canRetry: boolean; newer?: string; canUpdate: boolean; logPath?: string }
  | { kind: 'failed'; version: string; target?: string; error?: string; canUpdate: boolean; command: string }
  /** Can't update itself: the command to run on the machine. */
  | { kind: 'manual'; version: string; latest?: string; required: boolean; command: string; commandLabel?: string }
  /** Last known state of an offline machine; actions wait for it to come back. */
  | { kind: 'offline'; version: string; behind?: string; required: boolean; canUpdate: boolean };

function manualCommand(server: RemoteServer): string {
  switch (server.worker_install_mode) {
    case 'docker': return DOCKER_UPGRADE_COMMAND;
    case 'manual': return MANUAL_RESTART_COMMAND;
    case 'native-service': return CONNECT_UPGRADE_COMMAND;
    // Predates the install-mode report, and so `connect upgrade` too.
    default: return REINSTALL_COMMAND;
  }
}

/** Pure: everything the cell shows follows from the list row. */
export function workerUpdateView(server: RemoteServer): WorkerUpdateView {
  const version = server.worker_version;
  if (!version) {
    if (!server.last_connected_at) return { kind: 'none' };
    return { kind: 'unknown-version', command: REINSTALL_COMMAND };
  }
  const online = server.status === 'online';
  const selfUpgrade = server.self_upgrade_supported === true;
  const autoOn = server.auto_upgrade !== false;
  const target = server.upgrade_target_version;
  const report = selfUpgrade ? server.worker_upgrade_state : undefined;
  const required = server.worker_update_status === 'behind-min';
  const behindLatest = server.worker_update_status === 'behind-latest' || required;
  // The hub reports "current" also when it can't judge (npm unreachable,
  // unparseable version): only a known latest makes it "Up to date".
  const knownCurrent = server.worker_update_status === 'current' && !!server.latest_worker_version;

  if (!online) {
    // The tunnel drops while an upgrade restarts the worker.
    if (report?.state === 'activating') return { kind: 'restarting', version, target: report.targetVersion };
    const behind = selfUpgrade ? target : behindLatest ? server.latest_worker_version : undefined;
    return { kind: 'offline', version, behind, required, canUpdate: selfUpgrade && !autoOn && !!target };
  }

  if (!selfUpgrade) {
    if (server.builtin || !behindLatest) return knownCurrent ? { kind: 'up-to-date', version } : { kind: 'version-only', version };
    const command = manualCommand(server);
    return {
      kind: 'manual',
      version,
      latest: server.latest_worker_version,
      required,
      command,
      ...(command === MANUAL_RESTART_COMMAND
        ? { commandLabel: 'Stop it, then start it again with the same flags:' }
        : {}),
    };
  }

  switch (report?.state) {
    case 'staging':
      if (report.targetVersion) return { kind: 'staging', version, target: report.targetVersion };
      break;
    case 'staged':
    case 'waiting-idle':
      if (report.targetVersion) {
        return { kind: 'ready', version, target: report.targetVersion, waiting: report.state === 'waiting-idle' };
      }
      break;
    case 'activating':
      return { kind: 'restarting', version, target: report.targetVersion };
    case 'rolled-back': {
      // Retry needs that same version to retry: a halted one has no target,
      // and a moved-on target is a different install.
      const sameTarget = !!target && target === report.targetVersion;
      const newer = target && !sameTarget ? target : undefined;
      return {
        kind: 'rolled-back',
        version,
        failed: report.targetVersion,
        canRetry: sameTarget,
        ...(newer ? { newer } : {}),
        canUpdate: !!newer && !autoOn,
        ...(report.logPath ? { logPath: report.logPath } : {}),
      };
    }
    case 'failed':
      return {
        kind: 'failed',
        version,
        target: report.targetVersion,
        error: report.error,
        canUpdate: !autoOn && !!target,
        command: CONNECT_UPGRADE_COMMAND,
      };
  }

  if (target) return autoOn ? { kind: 'update-available', version, target } : { kind: 'can-update', version, target };
  if (required) return { kind: 'manual', version, required, command: CONNECT_UPGRADE_COMMAND };
  if (knownCurrent) return { kind: 'up-to-date', version };
  return { kind: 'version-only', version };
}

type Tone = 'muted' | 'amber' | 'red' | 'primary';

const BADGE_TONE: Record<Tone, string> = {
  muted: 'text-muted-foreground',
  amber: 'border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400',
  red: 'border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400',
  primary: 'border-primary/30 bg-primary/10 text-primary',
};

interface CellParts {
  /** The version on line one; undefined for a worker that never reported one. */
  version?: string;
  badge?: { label: string; tone: Tone; spinning?: boolean; hint?: string };
  /** Line two, left: one short sentence. Anything long goes into a hint. */
  detail?: ReactNode;
}

/** What the two lines of the cell say, for each view. */
function cellParts(view: Exclude<WorkerUpdateView, { kind: 'none' }>, logPath: string): CellParts {
  switch (view.kind) {
    case 'unknown-version':
      return { badge: { label: 'Update recommended', tone: 'amber' }, detail: 'Version unknown' };
    case 'up-to-date':
      return { version: view.version, badge: { label: 'Up to date', tone: 'muted' } };
    case 'version-only':
      return { version: view.version };
    case 'update-available':
      return { version: view.version, badge: { label: 'Update available', tone: 'amber' }, detail: `v${view.target} installs when idle` };
    case 'can-update':
      return { version: view.version, badge: { label: 'Update available', tone: 'amber' }, detail: `→ v${view.target}` };
    case 'staging':
      return { version: view.version, badge: { label: 'Updating', tone: 'primary', spinning: true }, detail: `Downloading v${view.target}…` };
    case 'ready':
      return {
        version: view.version,
        badge: { label: 'Ready', tone: 'primary' },
        detail: view.waiting ? `v${view.target} waits for running work` : `v${view.target} installs when idle`,
      };
    case 'restarting':
      return {
        version: view.version,
        badge: { label: 'Restarting', tone: 'primary', spinning: true },
        detail: view.target ? `Into v${view.target}…` : undefined,
      };
    case 'rolled-back':
      return {
        version: view.version,
        badge: { label: 'Rolled back', tone: 'red' },
        detail: (
          <span className="inline-flex min-w-0 items-center gap-1">
            <span className="truncate">
              {view.failed ? `v${view.failed} failed to start` : 'The update failed to start'}
              {view.newer ? ` · v${view.newer} available` : ''}
            </span>
            <CopyButton value={logPath} what="log path" hint={`Logs on that machine: ${logPath}`} />
          </span>
        ),
      };
    case 'failed':
      return {
        version: view.version,
        badge: { label: 'Update failed', tone: 'red', hint: view.error },
        detail: view.target ? `To v${view.target}` : undefined,
      };
    case 'manual':
      return view.required
        ? { version: view.version, badge: { label: 'Upgrade required', tone: 'red' } }
        : { version: view.version, badge: { label: 'Update available', tone: 'amber' }, detail: view.latest ? `→ v${view.latest}` : undefined };
    case 'offline':
      return {
        version: view.version,
        badge: view.required
          ? { label: 'Upgrade required', tone: 'red' }
          : view.behind
            ? { label: 'Update available', tone: 'amber' }
            : undefined,
        detail: !view.required && view.behind ? `→ v${view.behind}` : undefined,
      };
  }
}

/** Why a worker's Auto-update switch can't be turned on. */
function noAutoUpdateReason(server: RemoteServer): string {
  switch (server.worker_install_mode) {
    case 'docker':
      return "Runs in Docker, so it can't update itself. Pull the new image and recreate the container.";
    case 'manual':
      return "Started by hand, so it can't update itself. Install it as a service to get automatic updates.";
    // Predates self-upgrade, and usually the install-mode report too.
    default:
      return 'This version is too old to update itself. Update it once on the machine to get automatic updates.';
  }
}

/**
 * The Version cell of a Remote Servers row: the version and a status badge,
 * with one short detail under them when there is one. Vertically centred in a
 * fixed minimum height, so rows with and without a detail are as tall.
 */
export function WorkerVersionCell({ server }: { server: RemoteServer }) {
  const view = workerUpdateView(server);
  if (view.kind === 'none') return null;
  const parts = cellParts(view, server.worker_upgrade_state?.logPath ?? WORKER_LOG_PATH);
  return (
    <div
      className="flex min-h-10 flex-col justify-center gap-0.5 text-[11px]"
      data-testid="worker-update-status"
      data-state={view.kind}
    >
      <div className="flex items-center gap-1.5">
        {parts.version && <span className="font-mono text-xs text-foreground/80">v{parts.version}</span>}
        {parts.badge && <StatusBadge {...parts.badge} />}
      </div>
      {parts.detail && <div className="truncate font-sans text-muted-foreground">{parts.detail}</div>}
    </div>
  );
}

/**
 * The Auto-update cell: the switch, off and locked with the reason on hover
 * for a worker that can't update itself.
 */
export function WorkerAutoUpdateCell({
  server,
  busy,
  onAutoUpgradeChange,
}: {
  server: RemoteServer;
  /** An upgrade request or switch change for this machine is in flight. */
  busy?: boolean;
  onAutoUpgradeChange: (on: boolean) => void;
}) {
  if (server.builtin || workerUpdateView(server).kind === 'none') return null;
  if (!server.self_upgrade_supported) {
    const reason = noAutoUpdateReason(server);
    return (
      <Hint label={reason}>
        {/* A disabled button takes no focus, so the wrapper does: the reason is reachable by keyboard. */}
        <span className="inline-flex rounded-full" tabIndex={0} role="group" aria-label={reason}>
          {/* The stored setting defaults to on, but has no effect here. */}
          <SettingsToggle label="Auto-update" checked={false} disabled onCheckedChange={() => {}} />
        </span>
      </Hint>
    );
  }
  const online = server.status === 'online';
  return (
    <Hint label={online ? 'Install updates on this machine automatically, restarting it when it is idle.' : OFFLINE_ACTION_HINT}>
      <span className="inline-flex">
        <SettingsToggle
          label="Auto-update"
          checked={server.auto_upgrade !== false}
          disabled={!online || busy}
          onCheckedChange={onAutoUpgradeChange}
        />
      </span>
    </Hint>
  );
}

function StatusBadge({ label, tone, spinning, hint }: { label: string; tone: Tone; spinning?: boolean; hint?: string }) {
  const badge = (
    <span
      className={`inline-flex items-center gap-1 whitespace-nowrap font-sans ${
        tone === 'muted' ? BADGE_TONE.muted : `rounded-full border px-1.5 py-px text-[10.5px] font-medium ${BADGE_TONE[tone]}`
      }`}
      tabIndex={hint ? 0 : undefined}
    >
      {spinning && <Loader2 className="h-2.5 w-2.5 animate-spin" />}
      {label}
    </span>
  );
  return hint ? <Hint label={hint}>{badge}</Hint> : badge;
}

/**
 * The update action of a Remote Servers row, for the Actions column: Update,
 * Restart now or Retry for a worker that updates itself, How to update (the
 * command to run on the machine) for one that can't. Null when there is
 * nothing to do.
 */
export function WorkerUpdateAction({
  server,
  busy,
  onAction,
}: {
  server: RemoteServer;
  busy?: boolean;
  /** Restart now is confirmed by the caller before it calls the API. */
  onAction: (action: WorkerUpgradeAction) => void;
}) {
  const view = workerUpdateView(server);
  switch (view.kind) {
    case 'can-update':
      return <ActionButton label="Update" busy={busy} onClick={() => onAction('update')} />;
    case 'ready':
      return view.waiting ? <ActionButton label="Restart now" busy={busy} onClick={() => onAction('restart-now')} /> : null;
    case 'rolled-back':
      if (view.canRetry) return <ActionButton label="Retry" busy={busy} onClick={() => onAction('retry')} />;
      return view.canUpdate ? <ActionButton label="Update" busy={busy} onClick={() => onAction('update')} /> : null;
    case 'failed':
      return view.canUpdate
        ? <ActionButton label="Update" busy={busy} onClick={() => onAction('update')} />
        : <HowToUpdate command={view.command} label="On that machine, run:" />;
    case 'manual':
      return <HowToUpdate command={view.command} label={view.commandLabel ?? 'On that machine, run:'} />;
    case 'unknown-version':
      return <HowToUpdate command={view.command} label="On that machine, run:" />;
    case 'offline':
      return view.canUpdate ? <ActionButton label="Update" disabledHint={OFFLINE_ACTION_HINT} onClick={() => {}} /> : null;
    default:
      return null;
  }
}

function HowToUpdate({ command, label }: { command: string; label: string }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="h-7 px-2.5 text-[12px]">
          How to update
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-auto max-w-[360px] space-y-1.5 p-3 text-[12px]">
        <div className="text-muted-foreground">{label}</div>
        <CommandChip command={command} />
      </PopoverContent>
    </Popover>
  );
}

function ActionButton({
  label,
  busy,
  disabledHint,
  onClick,
}: {
  label: string;
  busy?: boolean;
  /** Disabled, with the reason as a tooltip. */
  disabledHint?: string;
  onClick: () => void;
}) {
  const button = (
    <Button
      variant="outline"
      size="sm"
      className="h-7 px-2.5 font-sans text-[12px]"
      disabled={busy || !!disabledHint}
      onClick={onClick}
    >
      {busy && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
      {label}
    </Button>
  );
  if (!disabledHint) return button;
  // A disabled button gets no hover events: the tooltip hangs on a span.
  return (
    <Hint label={disabledHint}>
      <span className="inline-flex" tabIndex={0}>{button}</span>
    </Hint>
  );
}

function CommandChip({ command, label }: { command: string; label?: string }) {
  return (
    <div className="flex flex-wrap items-center gap-1">
      {label && <span className="font-sans text-muted-foreground">{label}</span>}
      <code className="rounded border border-border/60 bg-muted/60 px-1 py-px font-mono text-[10.5px] text-foreground/80">
        {command}
      </code>
      <CopyButton value={command} what={command} hint="Copy command" />
    </div>
  );
}

/** A copy icon; says Copied only after a write that went through. */
function CopyButton({ value, what, hint }: { value: string; what: string; hint: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return (
    <Hint label={copied ? 'Copied' : hint} identifier={hint.length > 60}>
      <button
        type="button"
        aria-label={`Copy ${what}`}
        onClick={() => void copy()}
        className="shrink-0 rounded-sm p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        {copied ? <Check className="h-3 w-3 text-green-500" /> : <Copy className="h-3 w-3" />}
      </button>
    </Hint>
  );
}
