'use client';

import type { ReactNode } from 'react';
import { ArrowUp, Check, Clock, History, Loader2, Plug, RotateCw, TriangleAlert, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { RemoteServer, WorkerUpgradeAction } from '@/lib/api';
import { Hint } from '@/components/ui/hint';
import { cn } from '@/lib/utils';
import { CopyField } from './copy-field';
import { SettingsToggle } from './settings-shell';

/**
 * A machine's worker updates (.dev/worker-auto-upgrade-design.md §7): one line
 * in the Machines list, and the Updates section of its details panel.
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

/** Pure: everything the page shows follows from the list row. */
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

export type UpdateTone = 'muted' | 'busy' | 'bad';

/** Text colours for a state worth noticing; dark enough to read at 12px. */
export const TONE_TEXT = {
  ok: 'text-[oklch(0.47_0.12_152)] dark:text-[oklch(0.78_0.14_152)]',
  warn: 'text-[oklch(0.49_0.11_65)] dark:text-[oklch(0.82_0.13_75)]',
  bad: 'text-[oklch(0.51_0.19_22)] dark:text-[oklch(0.76_0.14_22)]',
} as const;

export interface WorkerUpdateText {
  /** Undefined for a worker that never reported one. */
  version?: string;
  tone: UpdateTone;
  /** The list, under the version. Says what a click does when there is an action or a command. */
  line: string;
  icon: LucideIcon;
  /** The details panel: the same state as a sentence. */
  note: string;
  action?: { label: string; action: WorkerUpgradeAction };
  /** Something to copy under the note. A command means the user updates it on the machine. */
  copy?: { value: string; kind: 'command' | 'log' };
}

const RUN_ON_MACHINE = 'Run this on the machine to install it:';
const sentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

/** Pure: what the list and the panel say about a machine's updates. Null = never connected. */
export function workerUpdateText(server: RemoteServer): WorkerUpdateText | null {
  const view = workerUpdateView(server);
  switch (view.kind) {
    case 'none':
      return null;
    case 'unknown-version':
      return {
        tone: 'muted',
        icon: ArrowUp,
        line: 'How to update',
        note: 'This worker is too old to report its version. Run this on the machine to update it:',
        copy: { value: view.command, kind: 'command' },
      };
    case 'up-to-date':
      return { version: view.version, tone: 'muted', icon: Check, line: 'Up to date', note: 'This is the latest version.' };
    case 'version-only':
      return {
        version: view.version,
        tone: 'muted',
        icon: Check,
        line: server.builtin ? 'Updates with the server' : 'No update to install',
        note: server.builtin ? 'Updates together with the Vibedeckx server.' : 'No update to install right now.',
      };
    case 'update-available':
      return {
        version: view.version,
        tone: 'muted',
        icon: Clock,
        line: `v${view.target} installs when idle`,
        note: `v${view.target} installs by itself when the machine is idle.`,
      };
    case 'can-update':
      return {
        version: view.version,
        tone: 'muted',
        icon: ArrowUp,
        line: `Update to v${view.target}`,
        note: `v${view.target} is available. Automatic updates are off, so it waits for you.`,
        action: { label: 'Update', action: 'update' },
      };
    case 'staging':
      return {
        version: view.version,
        tone: 'busy',
        icon: Loader2,
        line: `Downloading v${view.target}`,
        note: `Downloading v${view.target}. Work on this machine carries on meanwhile.`,
      };
    case 'ready':
      return view.waiting
        ? {
            version: view.version,
            tone: 'muted',
            icon: RotateCw,
            line: `Restart to install v${view.target}`,
            note: `v${view.target} is downloaded and installs when running work finishes.`,
            action: { label: 'Restart now', action: 'restart-now' },
          }
        : {
            version: view.version,
            tone: 'muted',
            icon: Clock,
            line: `v${view.target} installs when idle`,
            note: `v${view.target} is downloaded and installs when the machine is idle.`,
          };
    case 'restarting':
      return {
        version: view.version,
        tone: 'busy',
        icon: Loader2,
        line: view.target ? `Restarting into v${view.target}` : 'Restarting',
        note: `${view.target ? `Restarting into v${view.target}` : 'Restarting'}. The machine reconnects in a moment.`,
      };
    case 'rolled-back': {
      const failed = view.failed ? `v${view.failed}` : 'The update';
      const newer = view.newer
        ? view.canUpdate ? ` v${view.newer} is available.` : ` v${view.newer} installs by itself when the machine is idle.`
        : '';
      return {
        version: view.version,
        tone: 'bad',
        icon: TriangleAlert,
        line: view.canRetry
          ? `${failed} failed, retry`
          : view.canUpdate ? `Update to v${view.newer}` : `${failed} failed to start`,
        note: `${failed} failed to start, so the worker went back to v${view.version}.${newer} The log on that machine says why:`,
        copy: { value: server.worker_upgrade_state?.logPath ?? WORKER_LOG_PATH, kind: 'log' },
        ...(view.canRetry
          ? { action: { label: 'Retry', action: 'retry' as const } }
          : view.canUpdate ? { action: { label: 'Update', action: 'update' as const } } : {}),
      };
    }
    case 'failed': {
      const what = view.target ? `Couldn’t update to v${view.target}.` : 'The update failed.';
      const why = view.error ? ` ${sentence(view.error)}` : '';
      return {
        version: view.version,
        tone: 'bad',
        icon: TriangleAlert,
        line: view.canUpdate ? 'Update failed, try again' : 'Update failed, see how',
        note: `${what}${why}${view.canUpdate ? '' : ` ${RUN_ON_MACHINE}`}`,
        ...(view.canUpdate
          ? { action: { label: 'Update', action: 'update' as const } }
          : { copy: { value: view.command, kind: 'command' as const } }),
      };
    }
    case 'manual': {
      const what = view.required
        ? 'This version is too old for the server.'
        : view.latest ? `v${view.latest} is available.` : 'An update is available.';
      return {
        version: view.version,
        tone: view.required ? 'bad' : 'muted',
        icon: view.required ? TriangleAlert : ArrowUp,
        line: view.required
          ? 'Update required, see how'
          : view.latest ? `How to update to v${view.latest}` : 'How to update',
        note: `${what} ${view.commandLabel ?? RUN_ON_MACHINE}`,
        copy: { value: view.command, kind: 'command' },
      };
    }
    case 'offline':
      return {
        version: view.version,
        tone: view.required ? 'bad' : 'muted',
        icon: view.required ? TriangleAlert : History,
        line: view.required ? 'Update required' : 'Last known version',
        note: view.required
          ? 'This version is too old for the server. Update it once the machine is back online.'
          : view.behind
            ? `v${view.behind} is available. It can be installed once the machine is back online.`
            : 'Updates can be installed once the machine is back online.',
      };
  }
}

/** Why a worker can't update itself. */
function noAutoUpdateReason(server: RemoteServer): string {
  switch (server.worker_install_mode) {
    case 'docker':
      return 'This machine runs the worker in Docker, so it can’t update itself. Pull the new image, then recreate the container.';
    case 'manual':
      return 'The worker was started by hand, so it can’t update itself. Install it as a service to get automatic updates.';
    // Predates self-upgrade, and usually the install-mode report too.
    default:
      return 'This version is too old to update itself. Update it once on the machine to get automatic updates.';
  }
}

/**
 * The Version column of the list: the version, then one line that is either
 * the state or, when the machine needs something, the thing to click. The icon
 * always sits in the same place, so every row lines up.
 */
export function WorkerVersionSummary({ server, busy, onAction, onOpen }: {
  server: RemoteServer;
  busy?: boolean;
  /** Restart now is confirmed by the caller before it calls the API. */
  onAction: (action: WorkerUpgradeAction) => void;
  /** Opens the details, where the command to run on the machine is. */
  onOpen: () => void;
}) {
  const text = workerUpdateText(server);
  if (!text) {
    // Never connected: that is what this machine needs.
    return server.builtin ? null : (
      <StatusLine server={server} icon={Plug} onClick={onOpen}>Connect this machine</StatusLine>
    );
  }
  const { action } = text;
  const onClick = action
    ? () => onAction(action.action)
    : text.copy?.kind === 'command' ? onOpen : undefined;
  return (
    <>
      {text.version && <div className="truncate font-mono text-[12px] text-foreground/80">v{text.version}</div>}
      <StatusLine server={server} icon={text.icon} bad={text.tone === 'bad'} busy={busy} onClick={onClick}>
        {text.line}
      </StatusLine>
    </>
  );
}

function StatusLine({ server, icon: Icon, bad, busy, onClick, children }: {
  server: RemoteServer;
  icon: LucideIcon;
  bad?: boolean;
  busy?: boolean;
  onClick?: () => void;
  children: ReactNode;
}) {
  const Shown = busy && onClick ? Loader2 : Icon;
  const content = (
    <>
      <Shown
        aria-hidden
        className={cn('size-[13px] shrink-0', Shown === Loader2 && 'animate-spin motion-reduce:animate-none', bad && TONE_TEXT.bad)}
      />
      <span className="truncate">{children}</span>
    </>
  );
  const line = 'flex max-w-full items-center gap-1.5 text-[12px]';
  if (!onClick) return <div className={cn(line, bad ? TONE_TEXT.bad : 'text-muted-foreground')}>{content}</div>;
  return (
    <button
      type="button"
      disabled={busy}
      onClick={onClick}
      className={cn(
        line,
        'pointer-events-auto relative rounded-sm font-medium text-primary underline-offset-2 hover:underline',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-60',
        // A larger target than the text itself.
        'after:absolute after:-inset-x-1 after:-inset-y-1.5',
      )}
    >
      {content}
      <span className="sr-only"> {server.name}</span>
    </button>
  );
}

/**
 * The Auto-update column of the list: the switch, off and locked with the
 * reason on hover for a worker that can't update itself.
 */
export function WorkerAutoUpdateSwitch({ server, busy, onChange }: {
  server: RemoteServer;
  /** An upgrade request or switch change for this machine is in flight. */
  busy?: boolean;
  onChange: (on: boolean) => void;
}) {
  if (server.builtin || workerUpdateView(server).kind === 'none') return null;
  const label = `Auto-update ${server.name}`;
  const online = server.status === 'online';
  const locked = !server.self_upgrade_supported
    ? noAutoUpdateReason(server)
    : online ? null : 'You can change this once the machine is back online.';
  if (locked) {
    return (
      <Hint label={locked}>
        {/* A disabled button takes no focus or hover, so the wrapper does. */}
        <span className="inline-flex rounded-full" tabIndex={0} role="group" aria-label={`${label}: ${locked}`}>
          {/* The stored setting defaults to on, but has no effect on a worker that can't update itself. */}
          <SettingsToggle
            label={label}
            checked={!!server.self_upgrade_supported && server.auto_upgrade !== false}
            disabled
            onCheckedChange={() => {}}
          />
        </span>
      </Hint>
    );
  }
  return (
    <Hint label="Installs new versions and restarts the worker when the machine is idle.">
      <span className="inline-flex">
        <SettingsToggle label={label} checked={server.auto_upgrade !== false} disabled={busy} onCheckedChange={onChange} />
      </span>
    </Hint>
  );
}

/** The Updates section of the details panel, without its heading. */
export function WorkerUpdateDetails({
  server,
  busy,
  error,
  onAction,
  onAutoUpgradeChange,
}: {
  server: RemoteServer;
  /** An upgrade request or switch change for this machine is in flight. */
  busy?: boolean;
  error?: string;
  onAction: (action: WorkerUpgradeAction) => void;
  onAutoUpgradeChange: (on: boolean) => void;
}) {
  const text = workerUpdateText(server);
  if (!text) return null;
  const { action, copy } = text;
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-5">
        <div className="min-w-0">
          {text.version && <div className="font-mono text-[13px]">v{text.version}</div>}
          <p
            role="status"
            className={cn(
              'text-[12.5px] leading-normal text-pretty',
              text.tone === 'bad' ? TONE_TEXT.bad : 'text-muted-foreground',
            )}
          >
            {text.tone === 'busy' && <Spinner />}
            {text.note}
          </p>
        </div>
        {action && (
          <Button variant="accent" size="sm" className="text-[12px]" disabled={busy} onClick={() => onAction(action.action)}>
            {busy && <Loader2 className="animate-spin" />}
            {action.label}
          </Button>
        )}
      </div>
      {copy && <CopyField value={copy.value} label={copy.kind === 'command' ? 'update command' : 'log path'} />}
      {error && <p role="alert" className={cn('text-[12.5px]', TONE_TEXT.bad)}>{error}</p>}
      {!server.builtin && (server.self_upgrade_supported ? (
        <div className="flex items-center justify-between gap-5">
          <div className="min-w-0">
            <div className="text-[12.5px] font-medium">Update automatically</div>
            <p className="text-[12.5px] leading-normal text-muted-foreground text-pretty">
              Installs new versions and restarts the worker when the machine is idle.
            </p>
          </div>
          <SettingsToggle
            label="Update automatically"
            checked={server.auto_upgrade !== false}
            disabled={server.status !== 'online' || busy}
            onCheckedChange={onAutoUpgradeChange}
          />
        </div>
      ) : (
        <p className="text-[12.5px] leading-normal text-muted-foreground text-pretty">{noAutoUpdateReason(server)}</p>
      ))}
    </div>
  );
}

function Spinner() {
  return <Loader2 aria-hidden className="mr-1.5 inline-block size-3 animate-spin align-[-2px] motion-reduce:animate-none" />;
}
