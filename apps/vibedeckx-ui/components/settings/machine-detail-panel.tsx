'use client';

import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import { ChevronLeft, Folder, Loader2, Pencil, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { api, type ConnectTokenResult, type CrossRemoteAccess, type RemoteServer, type WorkerUpgradeAction } from '@/lib/api';
import { cn } from '@/lib/utils';
import { CopyField } from './copy-field';
import { TONE_TEXT, WorkerUpdateDetails } from './worker-update-status';

export const ACCESS_LEVELS: ReadonlyArray<{ value: CrossRemoteAccess; label: string; hint: string }> = [
  { value: 'off', label: 'Off', hint: 'Agents on your other machines can’t reach this one.' },
  {
    value: 'read',
    label: 'Diagnostic read',
    hint: 'They can see files, directories and the process list, including any secrets in logs and config files.',
  },
  {
    value: 'exec',
    label: 'Command execution',
    hint: 'Everything in Diagnostic read, and they can run any shell command here.',
  },
];

/** The API's timestamps are SQLite's UTC "YYYY-MM-DD HH:MM:SS", which Date would read as local time. */
function parseTimestamp(value: string): number {
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(' ', 'T')}Z`);
}

function ago(value: string): string {
  const minutes = Math.floor((Date.now() - parseTimestamp(value)) / 60_000);
  if (Number.isNaN(minutes)) return '';
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / (60 * 24))}d ago`;
}

export const neverConnected = (server: RemoteServer) => server.status !== 'online' && !server.last_connected_at;

export function connectionText(server: RemoteServer): string {
  if (server.status === 'online') return 'Connected';
  if (!server.last_connected_at) return 'Not connected yet';
  // The hub records when a machine connects, not when it was last there.
  const when = ago(server.last_connected_at);
  return when ? `Offline, last connected ${when}` : 'Offline';
}

export function StatusDot({ online, className }: { online: boolean; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        'block size-[8px] shrink-0 rounded-full',
        online ? 'bg-[color:var(--chart-2)]' : 'border-[1.5px] border-muted-foreground bg-background',
        className,
      )}
    />
  );
}

const NOTE = 'text-[12.5px] leading-normal text-muted-foreground text-pretty';
const ERROR = cn('text-[12.5px] leading-normal', TONE_TEXT.bad);
const DANGER = cn(
  'text-[12px] border-current bg-transparent dark:bg-transparent hover:bg-destructive hover:border-destructive hover:text-white dark:hover:bg-destructive dark:hover:text-white',
  TONE_TEXT.bad,
);

const message = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

/**
 * Everything about one machine, beside the Machines list. Mount it with the
 * machine's id as key: drafts, confirmations and commands belong to one machine.
 */
export function MachineDetailPanel({
  server,
  updateBusy,
  updateError,
  onUpgradeAction,
  onAutoUpgradeChange,
  onSave,
  onReload,
  onDeleted,
  onClose,
}: {
  server: RemoteServer;
  updateBusy: boolean;
  updateError?: string;
  onUpgradeAction: (action: WorkerUpgradeAction) => void;
  onAutoUpgradeChange: (on: boolean) => void;
  /** Saves and refreshes the list; rejects with the reason. */
  onSave: (changes: { name?: string; crossRemoteAccess?: CrossRemoteAccess }) => Promise<void>;
  onReload: () => Promise<void>;
  onDeleted: () => void;
  onClose: () => void;
}) {
  const never = neverConnected(server);
  // Bumped when the token is revoked elsewhere on the panel, so commands shown
  // under Connection never outlive their token.
  const [tokenEpoch, setTokenEpoch] = useState(0);
  return (
    <section
      aria-label={server.name}
      data-testid="machine-detail"
      className="relative overflow-y-auto border-l border-border bg-card px-6 pt-5 pb-12 @max-[840px]/machines:border-l-0 @max-[840px]/machines:px-7"
    >
      <Button variant="outline" size="xs" className="mb-3.5 hidden h-[26px] text-[12px] @max-[840px]/machines:inline-flex" onClick={onClose}>
        <ChevronLeft />
        All machines
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Close details"
        className="absolute top-4 right-4 text-muted-foreground @max-[840px]/machines:hidden"
        onClick={onClose}
      >
        <X />
      </Button>

      <PanelHeader server={server} never={never} onSave={onSave} />

      {never && !server.builtin && <ConnectionSection never server={server} onReload={onReload} />}

      {(server.worker_version || server.last_connected_at) && (
        <Section title="Updates">
          <WorkerUpdateDetails
            server={server}
            busy={updateBusy}
            error={updateError}
            onAction={onUpgradeAction}
            onAutoUpgradeChange={onAutoUpgradeChange}
          />
        </Section>
      )}

      <AccessSection server={server} onSave={onSave} />

      {!!server.projects?.length && (
        <Section title="Projects on this machine">
          <ul>
            {server.projects.map((project) => (
              <li key={`${project.id}:${project.path}`} className="flex min-h-7 items-center gap-2 text-[12.5px]">
                <Folder aria-hidden className="size-[13px] shrink-0 text-muted-foreground" />
                <span className="shrink-0">{project.name}</span>
                <span className="ml-auto min-w-0 truncate font-mono text-[11.5px] text-muted-foreground" title={project.path}>
                  {project.path}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {/* The built-in worker's token and lifetime belong to the server process that starts it. */}
      {!server.builtin && !never && <ConnectionSection key={tokenEpoch} server={server} onReload={onReload} />}
      {!server.builtin && (
        <DeleteSection
          server={server}
          onRevoked={() => {
            setTokenEpoch((epoch) => epoch + 1);
            void onReload();
          }}
          onDeleted={onDeleted}
        />
      )}
    </section>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="mt-5 space-y-3 border-t border-border/60 pt-5">
      <h3 id={id} className="text-[13px] font-semibold">{title}</h3>
      {children}
    </section>
  );
}

function PanelHeader({ server, never, onSave }: {
  server: RemoteServer;
  never: boolean;
  onSave: (changes: { name: string }) => Promise<void>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [test, setTest] = useState<'idle' | 'testing' | 'ok' | 'bad'>('idle');
  const [testError, setTestError] = useState('');
  // A result says nothing once the machine has connected or disconnected since.
  const [testedStatus, setTestedStatus] = useState(server.status);
  if (testedStatus !== server.status) {
    setTestedStatus(server.status);
    setTest('idle');
  }

  const save = async (e: FormEvent) => {
    e.preventDefault();
    const name = draft?.trim();
    if (!name || saving) return;
    if (name === server.name) {
      setDraft(null);
      return;
    }
    setSaving(true);
    setError('');
    try {
      await onSave({ name });
      setDraft(null);
    } catch (err) {
      setError(message(err, 'Failed to rename machine'));
    } finally {
      setSaving(false);
    }
  };

  const runTest = async () => {
    setTest('testing');
    setTestError('');
    try {
      const result = (await api.testRemoteServer(server.id)).success ? 'ok' : 'bad';
      // Not 'testing' any more: the machine's status changed meanwhile.
      setTest((prev) => (prev === 'testing' ? result : prev));
    } catch (err) {
      setTest((prev) => (prev === 'testing' ? 'bad' : prev));
      setTestError(message(err, 'Test failed'));
    }
  };

  return (
    <header className="pr-8">
      {draft !== null ? (
        <form className="flex items-center gap-2" onSubmit={(e) => void save(e)}>
          <input
            autoFocus
            aria-label="Machine name"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              // Escape cancels the rename, not the panel; an IME uses it too.
              if (e.key !== 'Escape' || e.nativeEvent.isComposing) return;
              e.stopPropagation();
              setDraft(null);
              setError('');
            }}
            className="min-w-0 flex-1 rounded-[7px] border border-primary bg-card px-2 py-[3px] text-[14px] font-medium outline-none ring-[3px] ring-primary/15"
          />
          <Button type="submit" variant="outline" size="xs" className="h-[26px] text-[12px]" disabled={saving || !draft.trim()}>
            {saving && <Loader2 className="animate-spin" />}
            Save
          </Button>
        </form>
      ) : (
        <h2 className="flex items-center gap-1 text-[17px] font-semibold tracking-[-0.018em] wrap-anywhere">
          {server.name}
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={`Rename ${server.name}`}
            className="text-muted-foreground"
            onClick={() => setDraft(server.name)}
          >
            <Pencil />
          </Button>
        </h2>
      )}
      {error && <p role="alert" className={cn('mt-1', ERROR)}>{error}</p>}
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px] text-foreground/80">
        <StatusDot online={server.status === 'online'} />
        <span>{connectionText(server)}</span>
        {server.hostname && <span className="font-mono text-[12px] text-muted-foreground">{server.hostname}</span>}
        {!never && (
          <button
            type="button"
            disabled={test === 'testing'}
            onClick={() => void runTest()}
            className="rounded-sm font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-60"
          >
            {test === 'testing' ? 'Testing…' : 'Test connection'}
          </button>
        )}
        <span role="status" className={test === 'bad' ? TONE_TEXT.bad : TONE_TEXT.ok}>
          {test === 'ok' && 'Reachable'}
          {test === 'bad' && (testError || 'No answer')}
        </span>
      </div>
    </header>
  );
}

function AccessSection({ server, onSave }: {
  server: RemoteServer;
  onSave: (changes: { crossRemoteAccess: CrossRemoteAccess }) => Promise<void>;
}) {
  const name = useId();
  const [pending, setPending] = useState<CrossRemoteAccess | null>(null);
  const [error, setError] = useState('');
  const current = pending ?? server.cross_remote_access;

  const change = async (access: CrossRemoteAccess) => {
    // One save at a time, so a slow reply can't land on top of a later choice.
    if (pending) return;
    setPending(access);
    setError('');
    try {
      await onSave({ crossRemoteAccess: access });
    } catch (err) {
      setError(message(err, 'Failed to update access'));
    } finally {
      setPending(null);
    }
  };

  return (
    <fieldset className="mt-5 border-t border-border/60 pt-5">
      <legend className="sr-only">Access from other machines</legend>
      <h3 aria-hidden className="text-[13px] font-semibold">Access from other machines</h3>
      <p className={cn('mt-0.5', NOTE)}>What agents on your other machines can do here.</p>
      <div className="mt-2.5 overflow-hidden rounded-[9px] border border-border">
        {ACCESS_LEVELS.map((level) => {
          const on = level.value === current;
          return (
            <label
              key={level.value}
              className={cn(
                'flex cursor-pointer gap-2.5 border-t border-border/60 px-3 py-2.5 first:border-t-0',
                'has-focus-visible:inset-ring-2 has-focus-visible:inset-ring-ring',
                !on && 'hover:bg-muted/60',
                on && (level.value === 'exec' ? 'bg-amber-500/15' : 'bg-accent'),
              )}
            >
              <input
                type="radio"
                name={name}
                value={level.value}
                checked={on}
                onChange={() => void change(level.value)}
                className="mt-0.5 size-[14px] shrink-0 accent-primary dark:[color-scheme:dark] outline-none"
              />
              <span>
                <span className="block text-[12.5px] font-medium">{level.label}</span>
                <span className={cn('mt-px block text-[12px] leading-[1.45] text-pretty', on ? 'text-foreground/80' : 'text-muted-foreground')}>
                  {level.hint}
                </span>
              </span>
            </label>
          );
        })}
      </div>
      {error && <p role="alert" className={cn('mt-2', ERROR)}>{error}</p>}
    </fieldset>
  );
}

/** The two connect commands. `initial` skips the fetch (a token that was just rotated). */
function ConnectCommands({ serverId, initial }: { serverId: string; initial?: ConnectTokenResult | null }) {
  const [fetched, setFetched] = useState<ConnectTokenResult | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const commands = initial ?? fetched;
  const needsFetch = !initial;

  useEffect(() => {
    if (!needsFetch) return;
    let cancelled = false;
    api.getRemoteServerConnectToken(serverId).then(
      (result) => { if (!cancelled) setFetched(result); },
      (e) => { if (!cancelled) setError(message(e, 'Could not load commands')); },
    );
    return () => { cancelled = true; };
  }, [serverId, attempt, needsFetch]);

  if (!commands) {
    return error ? (
      <div role="alert" className={cn('flex items-center justify-between gap-2', ERROR)}>
        {error}
        <Button variant="outline" size="xs" className="h-[26px] text-[12px]" onClick={() => { setError(''); setAttempt(attempt + 1); }}>Retry</Button>
      </div>
    ) : (
      <Loader2 aria-label="Loading commands" className="size-4 animate-spin text-muted-foreground" />
    );
  }

  const masked = (command: string) => command.replace(commands.token, `••••${commands.token.slice(-4)}`);
  return (
    // Keyed by token: revealing one token doesn't reveal the next.
    <div key={commands.token} className="space-y-3.5">
      {commands.installCommand && (
        <div className="space-y-1">
          <CommandLabel hint="Recommended">Install as a service</CommandLabel>
          <CopyField label="service command" value={commands.installCommand} shown={masked(commands.installCommand)} />
          <p className={NOTE}>Runs in the background and restarts by itself.</p>
        </div>
      )}
      <div className="space-y-1">
        <CommandLabel>Run in one terminal</CommandLabel>
        <CopyField label="terminal command" value={commands.connectCommand} shown={masked(commands.connectCommand)} />
        <p className={NOTE}>Keep that terminal open while you work.</p>
      </div>
      <p className={NOTE}>Needs Node.js 22 or later. The copied command includes the machine’s private token.</p>
    </div>
  );
}

function CommandLabel({ hint, children }: { hint?: string; children: ReactNode }) {
  return (
    <div className="text-[12.5px] font-medium">
      {children}
      {hint && <span className="ml-1.5 font-normal text-muted-foreground">{hint}</span>}
    </div>
  );
}

/** An irreversible step, asked where it was clicked. */
function Confirm({ text, label, busy, error, onConfirm, onCancel }: {
  text: ReactNode;
  label: string;
  busy: boolean;
  error?: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="rounded-[9px] border border-border bg-destructive/8 p-3">
      <p className="mb-2.5 text-[12.5px] leading-normal text-pretty">{text}</p>
      {error && <p role="alert" className={cn('mb-2.5', ERROR)}>{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" className={DANGER} disabled={busy} onClick={onConfirm}>
          {busy && <Loader2 className="animate-spin" />}
          {label}
        </Button>
        <Button autoFocus variant="outline" size="sm" className="text-[12px]" disabled={busy} onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}

const REVOKE_TEXT = 'The machine disconnects now and can’t come back until you connect it with a new token.';

/** One confirmed request at a time, with its error shown in the confirmation. */
function useConfirm<T extends string>() {
  const [asking, setAsking] = useState<T | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ask = (what: T | null) => {
    setAsking(what);
    setError('');
  };
  const run = async (work: () => Promise<void>, fallback: string) => {
    setBusy(true);
    setError('');
    try {
      await work();
      setAsking(null);
    } catch (e) {
      setError(message(e, fallback));
    } finally {
      setBusy(false);
    }
  };
  return { asking, ask, busy, error, run };
}

function installModeLabel(server: RemoteServer): string {
  switch (server.worker_install_mode) {
    case 'native-service': return 'Installed as a service';
    case 'docker': return 'Docker container';
    case 'manual': return 'Started by hand';
    default: return 'Worker';
  }
}

/** The connect commands and their token. A machine that never connected shows them right away. */
function ConnectionSection({ server, never = false, onReload }: {
  server: RemoteServer;
  never?: boolean;
  onReload: () => Promise<void>;
}) {
  const [shown, setShown] = useState(never);
  const [rotated, setRotated] = useState<ConnectTokenResult | null>(null);
  const confirm = useConfirm<'rotate' | 'revoke'>();

  const rotate = () => confirm.run(async () => {
    setRotated(await api.rotateRemoteServerConnectToken(server.id));
    void onReload();
  }, 'Could not update token');
  const revoke = () => confirm.run(async () => {
    await api.revokeRemoteServerConnectToken(server.id);
    // These commands died with the token; showing them again makes a new one.
    setRotated(null);
    setShown(false);
    void onReload();
  }, 'Could not update token');

  return (
    <Section title={never ? 'Connect this machine' : 'Connection'}>
      {never && shown ? (
        <p className={NOTE}>Run one of these on {server.name}. This page updates when it connects.</p>
      ) : (
        <div className="flex items-center justify-between gap-5">
          <div className="min-w-0">
            {!never && <div className="text-[12.5px] font-medium">{installModeLabel(server)}</div>}
            <p className={NOTE}>
              {never
                ? 'The token is revoked. Showing the command again creates a new one.'
                : 'Use the connect command to set the worker up again on this machine.'}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="text-[12px]"
            aria-expanded={shown}
            disabled={confirm.busy}
            onClick={() => { setShown(!shown); confirm.ask(null); }}
          >
            {shown ? 'Hide command' : 'Show command'}
          </Button>
        </div>
      )}
      {shown && <ConnectCommands serverId={server.id} initial={rotated} />}
      {shown && (confirm.asking ? (
        <Confirm
          text={never ? (
            confirm.asking === 'rotate'
              ? 'Commands you already copied stop working. You get new ones to run instead.'
              : 'Commands you already copied stop working, and nothing can connect as this machine until you get a new one.'
          ) : confirm.asking === 'rotate' ? (
            <>
              The current token stops working straight away. Run the new command on the machine to reconnect it, or{' '}
              <code className="font-mono text-[11.5px]">vibedeckx connect setup</code> if it’s installed as a service.
            </>
          ) : REVOKE_TEXT}
          label={confirm.asking === 'rotate' ? 'Rotate token' : 'Revoke token'}
          busy={confirm.busy}
          error={confirm.error}
          onConfirm={() => void (confirm.asking === 'rotate' ? rotate() : revoke())}
          onCancel={() => confirm.ask(null)}
        />
      ) : (
        <div className="flex gap-2">
          <Button variant="outline" size="xs" className="h-[26px] text-[12px]" onClick={() => confirm.ask('rotate')}>Rotate token…</Button>
          <Button variant="outline" size="xs" className="h-[26px] text-[12px]" onClick={() => confirm.ask('revoke')}>Revoke token…</Button>
        </div>
      ))}
    </Section>
  );
}

/** How to stop the worker, by how it says it was installed. */
function StopWorker({ server }: { server: RemoteServer }) {
  switch (server.worker_install_mode) {
    case 'native-service':
      return (
        <>
          <p className={NOTE}>Stop the worker first. Run this on the machine:</p>
          <CopyField value="vibedeckx connect disable" label="stop command" />
        </>
      );
    case 'docker':
      return <p className={NOTE}>Stop the worker first: stop its container on the machine.</p>;
    case 'manual':
      return (
        <>
          <p className={NOTE}>Stop the worker first. Press Ctrl+C in its terminal, or run this if it runs in the background:</p>
          <CopyField value="vibedeckx connect stop" label="stop command" />
        </>
      );
    default:
      return (
        <>
          <p className={NOTE}>Stop the worker first. If it’s installed as a service, run this on the machine:</p>
          <CopyField value="vibedeckx connect disable" label="service stop command" />
          <p className={NOTE}>If it runs in the background, run this. In a terminal, press Ctrl+C there.</p>
          <CopyField value="vibedeckx connect stop" label="background stop command" />
        </>
      );
  }
}

function DeleteSection({ server, onRevoked, onDeleted }: {
  server: RemoteServer;
  onRevoked: () => void;
  onDeleted: () => void;
}) {
  const confirm = useConfirm<'delete' | 'revoke'>();
  const projects = server.projects ?? [];
  const online = server.status === 'online';
  // An open question stops applying when the machine connects or disconnects.
  const asking = confirm.asking === (online ? 'revoke' : 'delete');

  const remove = () => confirm.run(async () => {
    await api.deleteRemoteServer(server.id);
    onDeleted();
  }, 'Failed to delete machine');
  const revoke = () => confirm.run(async () => {
    await api.revokeRemoteServerConnectToken(server.id);
    onRevoked();
  }, 'Failed to revoke token');

  let body: ReactNode;
  if (projects.length > 0) {
    const names = [...new Set(projects.map((project) => project.name))];
    body = (
      <p className={NOTE}>
        {names.length === 1 ? 'A project still uses' : 'Projects still use'} this machine. Unlink{' '}
        {new Intl.ListFormat('en').format(names)} in project settings first.
      </p>
    );
  } else if (online) {
    body = (
      <>
        <StopWorker server={server} />
        {asking ? (
          <Confirm
            text={REVOKE_TEXT}
            label="Revoke token"
            busy={confirm.busy}
            error={confirm.error}
            onConfirm={() => void revoke()}
            onCancel={() => confirm.ask(null)}
          />
        ) : (
          <div className="flex items-center justify-between gap-5">
            <p className={NOTE}>Can’t reach the machine? Revoking its token disconnects it now.</p>
            <Button variant="outline" size="xs" className="h-[26px] text-[12px]" onClick={() => confirm.ask('revoke')}>Revoke token…</Button>
          </div>
        )}
      </>
    );
  } else if (asking) {
    body = (
      <Confirm
        text={`Its token stops working. To use ${server.name} again, you’d add it as a new machine.`}
        label={`Delete ${server.name}`}
        busy={confirm.busy}
        error={confirm.error}
        onConfirm={() => void remove()}
        onCancel={() => confirm.ask(null)}
      />
    );
  } else {
    body = (
      <div className="flex items-center justify-between gap-5">
        <p className={NOTE}>Removes it from this list. Files on the machine stay where they are.</p>
        <Button variant="outline" size="sm" className={DANGER} onClick={() => confirm.ask('delete')}>Delete…</Button>
      </div>
    );
  }
  return <Section title="Delete machine">{body}</Section>;
}
