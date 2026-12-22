'use client';

import { useState } from 'react';
import { Check, Copy, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/ui/hint';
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

export function WorkerUpdateStatus({
  server,
  busy,
  onAction,
  onAutoUpgradeChange,
}: {
  server: RemoteServer;
  /** An upgrade request or switch change for this machine is in flight. */
  busy?: boolean;
  /** Restart now is confirmed by the caller before it calls the API. */
  onAction: (action: WorkerUpgradeAction) => void;
  onAutoUpgradeChange: (on: boolean) => void;
}) {
  const view = workerUpdateView(server);
  if (view.kind === 'none') return null;
  const online = server.status === 'online';

  return (
    <div className="mt-0.5 space-y-1 text-[11px]" data-testid="worker-update-status" data-state={view.kind}>
      <StatusLine view={view} busy={busy} onAction={onAction} />
      {server.self_upgrade_supported && (
        <div className="flex items-center gap-1.5 font-sans">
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
          <span className="text-muted-foreground">Auto-update</span>
        </div>
      )}
    </div>
  );
}

function StatusLine({
  view,
  busy,
  onAction,
}: {
  view: Exclude<WorkerUpdateView, { kind: 'none' }>;
  busy?: boolean;
  onAction: (action: WorkerUpgradeAction) => void;
}) {
  const muted = 'text-muted-foreground';
  switch (view.kind) {
    case 'unknown-version':
      return (
        <>
          <div className={muted}>version unknown · update recommended</div>
          <CommandChip command={view.command} />
        </>
      );
    case 'up-to-date':
      return <div><span className={muted}>v{view.version}</span> <span className={muted}>· Up to date</span></div>;
    case 'version-only':
      return <div className={muted}>v{view.version}</div>;
    case 'update-available':
      return (
        <div>
          <span className={muted}>v{view.version}</span>{' '}
          <span className="text-amber-500">· Update available → v{view.target}</span>
        </div>
      );
    case 'can-update':
      return (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-amber-500">v{view.version} → v{view.target}</span>
          <ActionButton label="Update" busy={busy} onClick={() => onAction('update')} />
        </div>
      );
    case 'staging':
      return (
        <div className="flex items-center gap-1 text-primary">
          <Loader2 className="h-3 w-3 animate-spin" />
          Updating to v{view.target}…
        </div>
      );
    case 'ready':
      return (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-primary">Update ready · restarts when idle</span>
          {view.waiting && <ActionButton label="Restart now" busy={busy} onClick={() => onAction('restart-now')} />}
        </div>
      );
    case 'restarting':
      return (
        <div className="flex items-center gap-1 text-primary">
          <Loader2 className="h-3 w-3 animate-spin" />
          Restarting{view.target ? ` into v${view.target}` : ''}…
        </div>
      );
    case 'rolled-back':
      return (
        <>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-red-500">
              {view.failed ? `v${view.failed}` : 'The update'} failed to start, rolled back to v{view.version}
            </span>
            {view.canRetry && <ActionButton label="Retry" busy={busy} onClick={() => onAction('retry')} />}
          </div>
          <div className={muted}>
            Logs on that machine: <code className="break-all font-mono">{view.logPath ?? WORKER_LOG_PATH}</code>
          </div>
          {view.newer && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-amber-500">Update available → v{view.newer}</span>
              {view.canUpdate && <ActionButton label="Update" busy={busy} onClick={() => onAction('update')} />}
            </div>
          )}
        </>
      );
    case 'failed':
      return (
        <>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-red-500">
              v{view.version} · {view.target ? `Update to v${view.target} failed` : 'Update failed'}
              {view.error ? `: ${view.error}` : ''}
            </span>
            {view.canUpdate && <ActionButton label="Update" busy={busy} onClick={() => onAction('update')} />}
          </div>
          <CommandChip command={view.command} label="Or on that machine:" />
        </>
      );
    case 'manual':
      return (
        <>
          <div>
            {view.required ? (
              <><span className={muted}>v{view.version}</span> <span className="text-red-500">· upgrade required</span></>
            ) : (
              <span className="text-amber-500">v{view.version} → v{view.latest}</span>
            )}
          </div>
          <CommandChip command={view.command} label={view.commandLabel} />
        </>
      );
    case 'offline':
      return (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className={muted}>v{view.version}</span>
          {view.required ? (
            <span className="text-red-500">· upgrade required</span>
          ) : view.behind ? (
            <span className="text-amber-500">· update available → v{view.behind}</span>
          ) : null}
          {view.canUpdate && <ActionButton label="Update" disabledHint={OFFLINE_ACTION_HINT} onClick={() => {}} />}
        </div>
      );
  }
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
      className="h-6 px-2 font-sans text-[11px]"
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
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      // Only a write that went through says "Copied".
      await navigator.clipboard.writeText(command);
    } catch {
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return (
    <div className="flex flex-wrap items-center gap-1">
      {label && <span className="font-sans text-muted-foreground">{label}</span>}
      <code className="rounded border border-border/60 bg-muted/60 px-1 py-px font-mono text-[10.5px] text-foreground/80">
        {command}
      </code>
      <Hint label={copied ? 'Copied' : 'Copy command'}>
        <button
          type="button"
          aria-label={`Copy ${command}`}
          onClick={() => void copy()}
          className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {copied ? <Check className="h-3 w-3 text-green-500" /> : <Copy className="h-3 w-3" />}
        </button>
      </Hint>
    </div>
  );
}
