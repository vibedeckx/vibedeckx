'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { MachineConnectDialog } from './machine-connect-dialog';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { api, type RemoteServer, type CrossRemoteAccess, type WorkerUpgradeAction } from '@/lib/api';
import { onRemoteServerFocusRequest, takePendingRemoteServerFocus } from '@/lib/remote-server-focus';
import { WorkerAutoUpdateCell, WorkerUpdateAction, WorkerVersionCell, workerUpdateView } from './worker-update-status';

const AWAIT_REPORT_POLL_MS = 2000;
const AWAIT_REPORT_MAX_MS = 60_000;
import { useGlobalEventStream } from '@/hooks/global-event-stream';
import { publishRemoteServerNames } from '@/hooks/use-remote-server-names';
import {
  Globe,
  Plus,
  Pencil,
  Trash2,
  PlugZap,
  Check,
  X,
  Loader2,
  KeyRound,
  Copy,
} from 'lucide-react';

type TestStatus = 'idle' | 'testing' | 'success' | 'error';

interface ServerFormState {
  name: string;
}

const emptyForm: ServerFormState = { name: '' };

export function RemoteServersSettings() {
  const [servers, setServers] = useState<RemoteServer[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Add/Edit dialog
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editingServer, setEditingServer] = useState<RemoteServer | null>(null);
  const [form, setForm] = useState<ServerFormState>(emptyForm);
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState(false);

  // Delete confirmation
  const [deleteTarget, setDeleteTarget] = useState<RemoteServer | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [revokingForDelete, setRevokingForDelete] = useState(false);
  const [copiedStopCommand, setCopiedStopCommand] = useState<string | null>(null);

  // Test connection status per server
  const [testStatuses, setTestStatuses] = useState<Record<string, TestStatus>>({});
  const [testErrors, setTestErrors] = useState<Record<string, string>>({});

  // Token dialog
  const [tokenDialogServer, setTokenDialogServer] = useState<RemoteServer | null>(null);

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

  // The row another screen sent the user to ("update this worker").
  const [focusedServerId, setFocusedServerId] = useState<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLTableRowElement>());

  const loadServers = useCallback(async () => {
    try {
      const data = await api.getRemoteServers();
      setServers(data);
      // A rename here has to reach the cross-remote cards of any conversation
      // still mounted behind this screen.
      publishRemoteServerNames(data);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load servers');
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
      if (id) setFocusedServerId(id);
    };
    take();
    return onRemoteServerFocusRequest(take);
  }, []);

  // Scroll once the row exists (the list may still be loading), then let the
  // highlight fade.
  const focusedRowReady = focusedServerId !== null && servers.some((server) => server.id === focusedServerId);
  useEffect(() => {
    if (!focusedServerId || !focusedRowReady) return;
    rowRefs.current.get(focusedServerId)?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    const timer = setTimeout(() => setFocusedServerId(null), 4000);
    return () => clearTimeout(timer);
  }, [focusedServerId, focusedRowReady]);

  // --- Add / Edit ---

  const openAddDialog = () => {
    setEditingServer(null);
    setForm(emptyForm);
    setFormError('');
    setIsFormOpen(true);
  };

  const openEditDialog = (server: RemoteServer) => {
    setEditingServer(server);
    setForm({ name: server.name });
    setFormError('');
    setIsFormOpen(true);
  };

  const handleFormSubmit = async () => {
    if (!form.name.trim()) {
      setFormError('Name is required');
      return;
    }

    setSaving(true);
    setFormError('');
    try {
      if (editingServer) {
        if (form.name.trim() !== editingServer.name) {
          await api.updateRemoteServer(editingServer.id, { name: form.name.trim() });
        }
      } else {
        await api.createRemoteServer({ name: form.name.trim() });
      }
      setIsFormOpen(false);
      await loadServers();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : 'Failed to save server');
    } finally {
      setSaving(false);
    }
  };

  // --- Delete ---

  // The list is the source of truth for the target's live status; the dialog's
  // snapshot would never see the worker go offline.
  const deleteTargetLive = deleteTarget
    ? servers.find((server) => server.id === deleteTarget.id) ?? deleteTarget
    : null;
  const deleteTargetOnline = deleteTargetLive?.status === 'online';

  // A connected worker blocks the delete until it goes offline. Status events
  // only fan out to projects linking the server — and a deletable server links
  // none — so poll while the dialog waits.
  useEffect(() => {
    if (!deleteTarget || !deleteTargetOnline) return;
    const interval = setInterval(loadServers, 3000);
    return () => clearInterval(interval);
  }, [deleteTarget, deleteTargetOnline, loadServers]);

  const handleRevokeForDelete = async () => {
    if (!deleteTarget) return;
    setRevokingForDelete(true);
    setDeleteError('');
    try {
      await api.revokeRemoteServerConnectToken(deleteTarget.id);
      await loadServers();
    } catch (e) {
      setDeleteError(e instanceof Error ? e.message : 'Failed to revoke token');
    } finally {
      setRevokingForDelete(false);
    }
  };

  const copyStopCommand = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedStopCommand(text);
    setTimeout(() => setCopiedStopCommand((current) => (current === text ? null : current)), 2000);
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    setDeleteError('');
    try {
      await api.deleteRemoteServer(deleteTarget.id);
      setDeleteTarget(null);
      await loadServers();
    } catch (e) {
      // The refusal names the projects that still link the server.
      setDeleteError(e instanceof Error ? e.message : 'Failed to delete server');
    } finally {
      setDeleting(false);
    }
  };

  // --- Test Connection ---

  const handleTestConnection = async (server: RemoteServer) => {
    setTestStatuses((prev) => ({ ...prev, [server.id]: 'testing' }));
    setTestErrors((prev) => {
      const next = { ...prev };
      delete next[server.id];
      return next;
    });
    try {
      const result = await api.testRemoteServer(server.id);
      setTestStatuses((prev) => ({
        ...prev,
        [server.id]: result.success ? 'success' : 'error',
      }));
      if (!result.success) {
        setTestErrors((prev) => ({ ...prev, [server.id]: 'Connection failed' }));
      }
    } catch (e) {
      setTestStatuses((prev) => ({ ...prev, [server.id]: 'error' }));
      setTestErrors((prev) => ({
        ...prev,
        [server.id]: e instanceof Error ? e.message : 'Test failed',
      }));
    }
  };

  // --- Cross-remote access ---

  const handleAccessChange = async (server: RemoteServer, access: CrossRemoteAccess) => {
    try {
      const updated = await api.updateRemoteServer(server.id, { crossRemoteAccess: access });
      // Merge: the PUT reply carries only the row, not list-time fields
      // (builtin, worker update status).
      setServers((prev) => prev.map((s) => (s.id === updated.id ? { ...s, ...updated } : s)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update access');
    }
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

  const renderStatusDot = (server: RemoteServer) => {
    const isOnline = server.status === 'online';
    return (
      <span
        className={`inline-block h-2.5 w-2.5 rounded-full mr-2 ${
          isOnline ? 'bg-green-500' : 'bg-gray-400'
        }`}
        title={isOnline ? 'Online' : 'Offline'}
      />
    );
  };

  const renderTestButton = (server: RemoteServer) => {
    const status = testStatuses[server.id] || 'idle';
    return (
      <Button
        variant="ghost"
        size="icon"
        onClick={() => handleTestConnection(server)}
        disabled={status === 'testing'}
        title="Test connection"
        className="h-8 w-8"
      >
        {status === 'testing' ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : status === 'success' ? (
          <Check className="h-4 w-4 text-green-500" />
        ) : status === 'error' ? (
          <X className="h-4 w-4 text-red-500" />
        ) : (
          <PlugZap className="h-4 w-4" />
        )}
      </Button>
    );
  };

  // --- Render ---

  if (loading) {
    return (
      <div className="flex items-center justify-center py-8">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-sm font-medium">Remote Servers</h3>
          <p className="text-xs text-muted-foreground">
            Manage globally available remote servers
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={openAddDialog}>
          <Plus className="h-4 w-4 mr-1.5" />
          Add Server
        </Button>
      </div>

      {error && (
        <p className="text-sm text-red-500">{error}</p>
      )}

      {servers.length === 0 ? (
        <div className="text-center py-8 text-sm text-muted-foreground border rounded-md">
          <Globe className="h-8 w-8 mx-auto mb-2 opacity-40" />
          No remote servers configured
        </div>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Version</TableHead>
              <TableHead>Auto-update</TableHead>
              <TableHead>Cross-remote access</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {servers.map((server) => (
              <TableRow
                key={server.id}
                ref={(el) => {
                  if (el) rowRefs.current.set(server.id, el);
                  else rowRefs.current.delete(server.id);
                }}
                data-server-id={server.id}
                data-focused={focusedServerId === server.id || undefined}
                className={focusedServerId === server.id ? 'bg-primary/10 transition-colors duration-700' : 'transition-colors duration-700'}
              >
                <TableCell className="font-medium">
                  <div className="flex items-center">
                    {renderStatusDot(server)}
                    {server.name}
                    {server.builtin && (
                      <span className="ml-2 text-[11px] font-normal text-muted-foreground">Built-in</span>
                    )}
                  </div>
                </TableCell>
                <TableCell className="font-mono text-xs text-muted-foreground">
                  {server.status === 'online' ? 'Connected' : 'Waiting for connection...'}
                </TableCell>
                <TableCell className="min-w-[200px] max-w-[300px] whitespace-normal">
                  <WorkerVersionCell server={server} />
                  {upgradeErrors[server.id] && (
                    <p className="mb-1 text-[11px] text-red-500">{upgradeErrors[server.id]}</p>
                  )}
                </TableCell>
                <TableCell>
                  <WorkerAutoUpdateCell
                    server={server}
                    busy={upgradeBusy[server.id] || !!awaitingReport[server.id]}
                    onAutoUpgradeChange={(on) => void handleAutoUpgradeChange(server, on)}
                  />
                </TableCell>
                <TableCell>
                  <Select
                    value={server.cross_remote_access}
                    onValueChange={(value) => handleAccessChange(server, value as CrossRemoteAccess)}
                  >
                    <SelectTrigger className="w-[190px] text-[12.5px]">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="off" className="text-[12.5px]">Off</SelectItem>
                      <SelectItem value="read" className="text-[12.5px]">Diagnostic read</SelectItem>
                      <SelectItem value="exec" className="text-[12.5px]">Command execution</SelectItem>
                    </SelectContent>
                  </Select>
                </TableCell>
                <TableCell className="text-right">
                  <div className="flex items-center justify-end gap-1">
                    <span className="mr-1 inline-flex">
                      <WorkerUpdateAction
                        server={server}
                        busy={upgradeBusy[server.id] || !!awaitingReport[server.id]}
                        onAction={(action) => handleUpgradeAction(server, action)}
                      />
                    </span>
                    {/* The built-in worker's token and lifetime belong to the
                        server process that starts it. */}
                    {!server.builtin && (
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => setTokenDialogServer(server)}
                        title="Connect token"
                        className="h-8 w-8"
                      >
                        <KeyRound className="h-4 w-4" />
                      </Button>
                    )}
                    {renderTestButton(server)}
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => openEditDialog(server)}
                      title="Edit server"
                      className="h-8 w-8"
                    >
                      <Pencil className="h-4 w-4" />
                    </Button>
                    {!server.builtin && (
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => {
                          setDeleteError('');
                          setDeleteTarget(server);
                        }}
                        title="Delete server"
                        className="h-8 w-8 text-destructive hover:text-destructive"
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    )}
                  </div>
                  {testErrors[server.id] && (
                    <p className="text-xs text-red-500 mt-1 text-right">
                      {testErrors[server.id]}
                    </p>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      <p className="text-xs text-muted-foreground">
        When enabled, agents running on your other machines can reach this one.
        <strong> Diagnostic read</strong> exposes files, directories and the process list —
        including any secrets in logs and config files.
        <strong> Command execution</strong> additionally allows arbitrary shell commands.
        Off by default.
      </p>

      {/* Add/Edit Server Dialog */}
      <Dialog open={isFormOpen} onOpenChange={setIsFormOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {editingServer ? 'Edit Server' : 'Add Remote Server'}
            </DialogTitle>
            <DialogDescription>
              {editingServer
                ? 'Update the server name.'
                : 'Add a new remote server, then generate a connect token and run the connect command on the remote machine.'}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <div className="space-y-2">
              <label className="text-sm font-medium">Name</label>
              <Input
                value={form.name}
                onChange={(e) => {
                  setForm((f) => ({ ...f, name: e.target.value }));
                  setFormError('');
                }}
                placeholder="My Remote Server"
              />
            </div>

            {formError && (
              <p className="text-sm text-red-500">{formError}</p>
            )}
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setIsFormOpen(false)}>
              Cancel
            </Button>
            <Button onClick={handleFormSubmit} disabled={saving}>
              {saving && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />}
              {editingServer ? 'Save Changes' : 'Add Server'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Restart now confirmation */}
      <Dialog
        open={restartTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRestartTarget(null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Restart {restartTarget?.name} now?</DialogTitle>
            <DialogDescription>
              The update is ready, but the machine is busy. Restarting now stops
              any agent in the middle of a turn and any executor or terminal
              running there. Idle agents pick up where they left off on your
              next message.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRestartTarget(null)}>
              Cancel
            </Button>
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

      {tokenDialogServer && (
        <MachineConnectDialog
          key={tokenDialogServer.id}
          server={tokenDialogServer}
          onClose={() => setTokenDialogServer(null)}
          onTokenChanged={loadServers}
        />
      )}

      {/* Delete Confirmation Dialog */}
      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Delete Server</DialogTitle>
            {deleteTargetOnline ? (
              <DialogDescription>
                <span className="font-semibold">{deleteTargetLive?.name}</span> is
                still connected. Stop the worker on that machine first, then
                delete it.
              </DialogDescription>
            ) : (
              <DialogDescription>
                Delete <span className="font-semibold">{deleteTargetLive?.name}</span>?
                Its connect token stops working, so the worker can&apos;t reconnect;
                to use the machine again, add it as a new server. A server that
                projects still link cannot be deleted: unlink it in each
                project&apos;s settings first.
              </DialogDescription>
            )}
          </DialogHeader>
          {deleteTargetOnline ? (
            <div className="space-y-3">
              <StopCommand
                command="vibedeckx connect disable"
                label="If it's installed as a service:"
                copied={copiedStopCommand === 'vibedeckx connect disable'}
                onCopy={copyStopCommand}
              />
              <StopCommand
                command="vibedeckx connect stop"
                label="If it runs in the background:"
                copied={copiedStopCommand === 'vibedeckx connect stop'}
                onCopy={copyStopCommand}
              />
              <p className="text-xs text-muted-foreground">
                If it runs in a terminal, press Ctrl+C there.
              </p>
              <div className="flex items-center justify-between gap-3 rounded-md border px-3 py-2">
                <p className="text-xs text-muted-foreground">
                  Can&apos;t reach the machine? Revoking its token disconnects it now.
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  className="shrink-0 text-destructive hover:text-destructive"
                  onClick={handleRevokeForDelete}
                  disabled={revokingForDelete}
                >
                  {revokingForDelete && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />}
                  Revoke token
                </Button>
              </div>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              If the worker is still installed on that machine, run{' '}
              <code className="font-mono">vibedeckx connect disable</code> there.
            </p>
          )}
          {deleteError && (
            <p className="text-sm text-red-500">{deleteError}</p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteTarget(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={handleDelete}
              disabled={deleting || deleteTargetOnline}
            >
              {deleting && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />}
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function StopCommand({
  command,
  label,
  copied,
  onCopy,
}: {
  command: string;
  label: string;
  copied: boolean;
  onCopy: (command: string) => void;
}) {
  return (
    <div className="space-y-1">
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className="flex gap-2">
        <Input readOnly value={command} aria-label={command} className="font-mono text-xs" />
        <Button variant="outline" size="icon" className="shrink-0" onClick={() => onCopy(command)} title="Copy command">
          {copied ? <Check className="h-4 w-4 text-green-500" /> : <Copy className="h-4 w-4" />}
        </Button>
      </div>
    </div>
  );
}
