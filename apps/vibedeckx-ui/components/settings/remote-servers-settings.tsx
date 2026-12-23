'use client';

import { useState, useEffect, useCallback, useRef, type FormEvent } from 'react';
import { Loader2, Monitor, Plus, Server } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/components/layout/page-header';
import { useGlobalEventStream } from '@/hooks/global-event-stream';
import { publishRemoteServerNames } from '@/hooks/use-remote-server-names';
import { cn } from '@/lib/utils';
import { api, type RemoteServer, type CrossRemoteAccess, type WorkerUpgradeAction } from '@/lib/api';
import { onRemoteServerFocusRequest, takePendingRemoteServerFocus } from '@/lib/remote-server-focus';
import { ACCESS_LEVELS, MachineDetailPanel, StatusDot, connectionText, neverConnected } from './machine-detail-panel';
import { TONE_TEXT, WorkerAutoUpdateSwitch, WorkerUpdateAction, WorkerVersionSummary, workerUpdateView } from './worker-update-status';

const AWAIT_REPORT_POLL_MS = 2000;
const AWAIT_REPORT_MAX_MS = 60_000;
// Status events only reach projects linked to the machine; one that no project
// links is polled while its details are open.
const UNLINKED_POLL_MS = 3000;

// The Project page's column (1200px, centred), for the title and the list
// alike. Measured from the whole page, so the left edge stays put when the
// details open beside the list.
const GUTTER_LEFT = 'pl-[calc(max(0px,(100cqw-1200px)/2)+1.75rem)]';
const GUTTER_RIGHT = 'pr-[calc(max(0px,(100cqw-1200px)/2)+1.75rem)]';

/**
 * The Machines page: every machine in a full-width list, and the details of
 * the one that was clicked beside it (in place of it when there is no room).
 */
export function RemoteServersSettings() {
  const [servers, setServers] = useState<RemoteServer[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // The machine whose details are open; null = just the list.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // Add dialog
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState('');
  const [addError, setAddError] = useState('');
  const [saving, setSaving] = useState(false);

  // Worker updates: the request in flight per machine, and Restart now's confirmation.
  const [upgradeBusy, setUpgradeBusy] = useState<Record<string, boolean>>({});
  const [upgradeErrors, setUpgradeErrors] = useState<Record<string, string>>({});
  const [restartTarget, setRestartTarget] = useState<RemoteServer | null>(null);
  // Accepted clicks the worker has not reported on yet, with the row's view
  // kind at click time. The hub answers before the worker's next status frame
  // reaches it, so the reload right after a click still shows the old row
  // (e.g. the Update button again); keep the button busy and poll until the
  // row moves on.
  const [awaitingReport, setAwaitingReport] = useState<Record<string, { kind: string; since: number }>>({});

  // A machine another screen sent the user to: scrolled to once its row exists.
  const [scrollToId, setScrollToId] = useState<string | null>(null);

  const loadServers = useCallback(async () => {
    try {
      const data = await api.getRemoteServers();
      setServers(data);
      // A rename here has to reach the cross-remote cards of any conversation
      // still mounted behind this screen.
      publishRemoteServerNames(data);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load machines');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadServers();
  }, [loadServers]);

  // Live status: the hub emits `remote-server:status` when a worker connects or
  // disconnects. The list here is global (not per project), so accept the event
  // from any project. Servers linked to no project emit nothing — the focus
  // handler and backstop below cover those.
  useGlobalEventStream((evt) => {
    if (evt.type === 'remote-server:status') void loadServers();
  });

  // Backstop refresh for missed events / unlinked servers.
  useEffect(() => {
    const interval = setInterval(loadServers, 60000);
    const onFocus = () => loadServers();
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, [loadServers]);

  // An upgrade in progress changes state within seconds and its status frames
  // raise no list event: follow it closely until it settles.
  const upgradeInFlight = servers.some((server) => {
    const kind = workerUpdateView(server).kind;
    return kind === 'staging' || kind === 'ready' || kind === 'restarting' || kind === 'update-available';
  });
  const awaitingAny = Object.keys(awaitingReport).length > 0;
  useEffect(() => {
    if (!upgradeInFlight && !awaitingAny) return;
    const interval = setInterval(loadServers, awaitingAny ? AWAIT_REPORT_POLL_MS : 5000);
    return () => clearInterval(interval);
  }, [upgradeInFlight, awaitingAny, loadServers]);
  // A click is settled once its row shows something else, or after a while
  // (an offline worker, a request the hub dropped): then the row is the truth.
  useEffect(() => {
    if (!awaitingAny) return;
    const settle = () =>
      setAwaitingReport((prev) => {
        const now = Date.now();
        let changed = false;
        const next = { ...prev };
        for (const [id, pending] of Object.entries(prev)) {
          const server = servers.find((s) => s.id === id);
          if (!server || workerUpdateView(server).kind !== pending.kind || now - pending.since > AWAIT_REPORT_MAX_MS) {
            delete next[id];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    settle();
    const timer = setInterval(settle, AWAIT_REPORT_POLL_MS);
    return () => clearInterval(timer);
  }, [servers, awaitingAny]);

  useEffect(() => {
    const take = () => {
      const id = takePendingRemoteServerFocus();
      if (!id) return;
      setSelectedId(id);
      setScrollToId(id);
    };
    take();
    return onRemoteServerFocusRequest(take);
  }, []);

  const scrollReady = scrollToId !== null && servers.some((server) => server.id === scrollToId);
  useEffect(() => {
    if (!scrollToId || !scrollReady) return;
    findRow(listRef.current, scrollToId)?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    setScrollToId(null);
  }, [scrollToId, scrollReady]);

  const selected = servers.find((server) => server.id === selectedId) ?? null;

  const pollSelected = !!selected && !selected.builtin && !selected.projects?.length;
  useEffect(() => {
    if (!pollSelected) return;
    const interval = setInterval(loadServers, UNLINKED_POLL_MS);
    return () => clearInterval(interval);
  }, [pollSelected, loadServers]);

  const closeDetails = () => {
    const id = selectedId;
    setSelectedId(null);
    // Hand keyboard focus back to the row the details were opened from.
    requestAnimationFrame(() => {
      if (id) findRow(listRef.current, id)?.querySelector<HTMLElement>('[data-machine-name]')?.focus();
    });
  };

  const handleAdd = async (e: FormEvent) => {
    e.preventDefault();
    const name = newName.trim();
    if (!name || saving) return;
    setSaving(true);
    setAddError('');
    try {
      const created = await api.createRemoteServer({ name });
      setAdding(false);
      await loadServers();
      // Its details open on the commands to run there.
      setSelectedId(created.id);
    } catch (err) {
      setAddError(err instanceof Error ? err.message : 'Failed to add machine');
    } finally {
      setSaving(false);
    }
  };

  const saveServer = async (
    server: RemoteServer,
    changes: { name?: string; crossRemoteAccess?: CrossRemoteAccess },
  ) => {
    const updated = await api.updateRemoteServer(server.id, changes);
    // Merge: the PUT reply carries only the row, not list-time fields
    // (builtin, projects, worker update status).
    setServers((prev) => prev.map((s) => (s.id === updated.id ? { ...s, ...updated } : s)));
    if (changes.name !== undefined) publishRemoteServerNames([updated]);
  };

  // --- Worker updates ---

  const withUpgradeBusy = async (server: RemoteServer, work: () => Promise<void>) => {
    setUpgradeBusy((prev) => ({ ...prev, [server.id]: true }));
    setUpgradeErrors((prev) => {
      const next = { ...prev };
      delete next[server.id];
      return next;
    });
    try {
      await work();
    } catch (err) {
      setUpgradeErrors((prev) => ({
        ...prev,
        [server.id]: err instanceof Error ? err.message : 'Failed to update the worker',
      }));
    } finally {
      setUpgradeBusy((prev) => ({ ...prev, [server.id]: false }));
    }
  };

  const runUpgradeAction = (server: RemoteServer, action: WorkerUpgradeAction) =>
    withUpgradeBusy(server, async () => {
      await api.upgradeRemoteServer(server.id, action);
      setAwaitingReport((prev) => ({ ...prev, [server.id]: { kind: workerUpdateView(server).kind, since: Date.now() } }));
      await loadServers();
    });

  const handleUpgradeAction = (server: RemoteServer, action: WorkerUpgradeAction) => {
    // Restarting interrupts work on that machine: ask first.
    if (action === 'restart-now') setRestartTarget(server);
    else void runUpgradeAction(server, action);
  };

  const handleAutoUpgradeChange = (server: RemoteServer, on: boolean) =>
    withUpgradeBusy(server, async () => {
      const updated = await api.updateRemoteServer(server.id, { autoUpgrade: on });
      setServers((prev) => prev.map((s) => (s.id === updated.id ? { ...s, ...updated } : s)));
      // The upgrade target and state are list-time fields.
      await loadServers();
    });

  const updateBusy = (server: RemoteServer) => !!upgradeBusy[server.id] || !!awaitingReport[server.id];
  const online = servers.filter((server) => server.status === 'online').length;

  return (
    <div className="@container/machines flex h-full flex-col">
      <PageHeader
        className={cn(GUTTER_LEFT, GUTTER_RIGHT)}
        title="Machines"
        count={servers.length > 0 ? `${online} of ${servers.length} connected` : undefined}
        actions={
          <Button
            variant="accent"
            size="sm"
            className="text-[12px]"
            onClick={() => {
              setNewName('');
              setAddError('');
              setAdding(true);
            }}
          >
            <Plus />
            Add machine
          </Button>
        }
      />

      {error && (
        <p role="alert" className={cn('border-b border-border py-2 text-[12.5px]', GUTTER_LEFT, GUTTER_RIGHT, TONE_TEXT.bad)}>{error}</p>
      )}

      {loading ? (
        <div className="flex justify-center py-8">
          <Loader2 aria-label="Loading machines" className="size-5 animate-spin text-muted-foreground" />
        </div>
      ) : servers.length === 0 ? (
        !error && (
          <div className="flex flex-col items-center px-6 py-16 text-center">
            <Monitor aria-hidden className="mb-3 size-8 text-muted-foreground/50" />
            <p className="text-[13px] font-medium">No machines yet</p>
            <p className="mt-1 text-[12.5px] text-muted-foreground">
              Add a computer or server to run projects and agents on it from here.
            </p>
          </div>
        )
      ) : (
        <div className="min-h-0 flex-1">
          <div
            className={cn(
              'grid h-full grid-rows-[minmax(0,1fr)]',
              selected
                ? 'grid-cols-[minmax(0,1fr)_clamp(360px,38%,520px)] @max-[840px]/machines:grid-cols-[minmax(0,1fr)]'
                : 'grid-cols-[minmax(0,1fr)]',
            )}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !e.defaultPrevented && !e.nativeEvent.isComposing && selected) closeDetails();
            }}
          >
            <div
              ref={listRef}
              className={cn(
                '@container/mlist overflow-y-auto pt-1.5 pb-8',
                GUTTER_LEFT,
                selected ? 'pr-7 @max-[840px]/machines:hidden' : GUTTER_RIGHT,
              )}
            >
              <div
                aria-hidden
                className={cn(
                  GRID,
                  'mb-1 h-8 border-b border-border/60 px-0 text-[11.5px] font-medium text-muted-foreground @max-[480px]/mlist:hidden',
                )}
              >
                <span className="col-span-2">Machine</span>
                <span>Version</span>
                <span className="@max-[800px]/mlist:hidden">Auto-update</span>
                <span className="@max-[660px]/mlist:hidden">Access from others</span>
              </div>
              {/* Rows bleed out by their own padding, so their content lines up with the title. */}
              <ul className="-mx-2.5 space-y-px">
                {servers.map((server) => (
                  <MachineRow
                    key={server.id}
                    server={server}
                    selected={server.id === selected?.id}
                    busy={updateBusy(server)}
                    error={server.id === selected?.id ? undefined : upgradeErrors[server.id]}
                    onOpen={() => setSelectedId(server.id)}
                    onToggle={() => setSelectedId(server.id === selected?.id ? null : server.id)}
                    onUpgradeAction={(action) => handleUpgradeAction(server, action)}
                    onAutoUpgradeChange={(on) => void handleAutoUpgradeChange(server, on)}
                  />
                ))}
              </ul>
              {servers.length === 1 && (
                <p className="py-3.5 text-[12.5px] text-muted-foreground">
                  Add another computer or server to run projects and agents on it from here.
                </p>
              )}
            </div>
            {selected && (
              <MachineDetailPanel
                key={selected.id}
                server={selected}
                updateBusy={updateBusy(selected)}
                updateError={upgradeErrors[selected.id]}
                onUpgradeAction={(action) => handleUpgradeAction(selected, action)}
                onAutoUpgradeChange={(on) => void handleAutoUpgradeChange(selected, on)}
                onSave={(changes) => saveServer(selected, changes)}
                onReload={loadServers}
                onDeleted={() => {
                  setSelectedId(null);
                  void loadServers();
                }}
                onClose={closeDetails}
              />
            )}
          </div>
        </div>
      )}

      {/* Add machine */}
      <Dialog open={adding} onOpenChange={(open) => { if (!saving) setAdding(open); }}>
        <DialogContent className="sm:max-w-md">
          <form onSubmit={(e) => void handleAdd(e)} className="grid gap-4">
            <DialogHeader>
              <DialogTitle>Add machine</DialogTitle>
              <DialogDescription>Name it, then run the command you get on that machine.</DialogDescription>
            </DialogHeader>
            <div className="space-y-2">
              <label htmlFor="new-machine-name" className="text-sm font-medium">Machine name</label>
              <Input
                id="new-machine-name"
                autoFocus
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="My laptop"
              />
              {addError && <p role="alert" className={cn('text-[12.5px]', TONE_TEXT.bad)}>{addError}</p>}
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={saving} onClick={() => setAdding(false)}>Cancel</Button>
              <Button type="submit" variant="accent" disabled={saving || !newName.trim()}>
                {saving && <Loader2 className="animate-spin" />}
                Get command
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Restart now confirmation */}
      <Dialog open={restartTarget !== null} onOpenChange={(open) => { if (!open) setRestartTarget(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Restart {restartTarget?.name} now?</DialogTitle>
            <DialogDescription>
              This stops any agent in the middle of a turn, and any executor or
              terminal running there. Idle agents pick up where they left off on
              your next message.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRestartTarget(null)}>Wait until idle</Button>
            <Button
              variant="destructive"
              onClick={() => {
                const server = restartTarget;
                setRestartTarget(null);
                if (server) void runUpgradeAction(server, 'restart-now');
              }}
            >
              Restart now
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function findRow(list: HTMLElement | null, id: string): HTMLElement | null {
  const rows = list?.querySelectorAll<HTMLElement>('[data-server-id]') ?? [];
  return Array.from(rows).find((row) => row.dataset.serverId === id) ?? null;
}

// Glyph, name, version, auto-update, access, action. A wide list spreads its
// columns out; a tight one drops auto-update, then access (the details still
// have both), then stacks the version under the name.
const GRID = cn(
  'grid items-center gap-x-3 px-2.5 grid-cols-[32px_minmax(0,1fr)_172px_84px_136px_104px]',
  '@min-[900px]/mlist:gap-x-4 @min-[900px]/mlist:grid-cols-[32px_minmax(0,1.5fr)_minmax(172px,1fr)_minmax(84px,0.6fr)_minmax(136px,0.8fr)_112px]',
  '@max-[800px]/mlist:grid-cols-[32px_minmax(0,1fr)_172px_136px_104px]',
  '@max-[660px]/mlist:grid-cols-[32px_minmax(0,1fr)_160px_100px]',
  '@max-[480px]/mlist:grid-cols-[32px_minmax(0,1fr)_auto]',
);

function MachineRow({ server, selected, busy, error, onOpen, onToggle, onUpgradeAction, onAutoUpgradeChange }: {
  server: RemoteServer;
  selected: boolean;
  busy: boolean;
  /** A refused update; shown in the details instead while they are open. */
  error?: string;
  onOpen: () => void;
  onToggle: () => void;
  onUpgradeAction: (action: WorkerUpgradeAction) => void;
  onAutoUpgradeChange: (on: boolean) => void;
}) {
  const online = server.status === 'online';
  const access = server.cross_remote_access;
  return (
    <li
      data-server-id={server.id}
      data-selected={selected || undefined}
      className={cn(
        GRID,
        'relative min-h-[58px] rounded-[8px] py-2',
        selected ? 'bg-accent inset-ring inset-ring-primary/15' : 'hover:bg-muted/60',
      )}
    >
      <span
        aria-hidden
        className={cn(
          'relative grid size-[32px] place-items-center rounded-[8px] border border-border',
          online ? 'bg-card text-foreground/80' : 'text-muted-foreground',
        )}
      >
        <Server className="size-[15px]" />
        <StatusDot online={online} className="absolute -right-[3px] -bottom-[3px] size-[10px] ring-2 ring-background" />
      </span>
      <div className="min-w-0">
        {/* The whole row opens the details: the button's ::after covers it. */}
        <button
          type="button"
          data-machine-name
          aria-expanded={selected}
          onClick={onToggle}
          className={cn(
            'block max-w-full truncate text-left text-[13px] font-medium outline-none',
            'after:absolute after:inset-0 after:rounded-[8px] focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring',
            !online && 'text-foreground/80',
          )}
        >
          {server.name}
        </button>
        <div className="truncate text-[12px] text-muted-foreground">
          {connectionText(server)}
          {server.builtin && ' · built in'}
        </div>
      </div>
      <div className="min-w-0 @max-[480px]/mlist:col-start-2 @max-[480px]/mlist:row-start-2 @max-[480px]/mlist:flex @max-[480px]/mlist:gap-2">
        <WorkerVersionSummary server={server} />
      </div>
      <div className="pointer-events-none relative z-10 flex *:pointer-events-auto @max-[800px]/mlist:hidden">
        <WorkerAutoUpdateSwitch server={server} busy={busy} onChange={onAutoUpgradeChange} />
      </div>
      <div
        className={cn(
          'text-[12px] @max-[660px]/mlist:hidden',
          access === 'off' && 'text-muted-foreground',
          access === 'read' && 'text-foreground/80',
          access === 'exec' && cn('font-medium', TONE_TEXT.warn),
        )}
      >
        <span className="sr-only">Access from other machines: </span>
        {ACCESS_LEVELS.find((level) => level.value === access)?.label}
      </div>
      {/* Above the row's click target, but only where there is a button. */}
      <div className="pointer-events-none relative z-10 flex justify-end *:pointer-events-auto @max-[480px]/mlist:col-start-3 @max-[480px]/mlist:row-start-1">
        {neverConnected(server) && !server.builtin ? (
          <Button variant="outline" size="xs" className="h-[26px] text-[12px]" onClick={onOpen}>
            Connect
            <span className="sr-only"> {server.name}</span>
          </Button>
        ) : (
          <WorkerUpdateAction server={server} busy={busy} onAction={onUpgradeAction} onHowTo={onOpen} />
        )}
      </div>
      {error && <p role="alert" className={cn('col-start-2 -col-end-1 text-[12px]', TONE_TEXT.bad)}>{error}</p>}
    </li>
  );
}
