"use client";

import { useState } from "react";
import { ArrowRight, Check, Loader2 } from "lucide-react";
import { MachineConnectPanel } from "@/components/settings/machine-connect-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api, type ConnectTokenResult, type RemoteServer } from "@/lib/api";

interface WelcomeMachineDialogProps {
  server: RemoteServer | null;
  statusError: boolean;
  onClose: () => void;
  onAdded: (server: RemoteServer) => void;
  onCreateProject: (serverId: string) => void;
}

export function WelcomeMachineDialog({ server, statusError, onClose, onAdded, onCreateProject }: WelcomeMachineDialogProps) {
  const [name, setName] = useState("");
  const [initialCommands, setInitialCommands] = useState<ConnectTokenResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const addMachine = async () => {
    if (!name.trim() || saving) return;
    setSaving(true);
    setError("");
    try {
      // Keep the form visible through both requests. If the second fails,
      // retry against the machine we already created.
      const machine = server ?? await api.createRemoteServer({ name: name.trim() });
      if (!server) onAdded(machine);
      setInitialCommands(await api.getRemoteServerConnectToken(machine.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not prepare connection commands");
    } finally {
      setSaving(false);
    }
  };

  // Keep the portal and backdrop mounted across steps. Only their contents change.
  const creating = saving && !server;
  const showForm = !server || (server.status !== "online" && (saving || !!error));
  const compact = showForm || server.status === "online";
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !creating) onClose(); }}>
      <DialogContent
        className={compact ? "max-h-[90vh] overflow-y-auto sm:max-w-md" : "max-h-[90vh] overflow-y-auto sm:max-w-lg"}
        showCloseButton={!creating}
      >
        {showForm ? (
          <>
            <DialogHeader>
              <DialogTitle>Connect a machine</DialogTitle>
              <DialogDescription>Give your machine a name. Next, you’ll get a command to run on it.</DialogDescription>
            </DialogHeader>
            <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void addMachine(); }}>
              <label className="flex flex-col gap-2.5 text-sm font-medium">
                <span>Machine name</span>
                <Input value={name} disabled={saving || !!server} onChange={(event) => { setName(event.target.value); setError(""); }} placeholder="My laptop" />
              </label>
              {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
              <DialogFooter>
                <Button type="button" variant="outline" disabled={creating} onClick={onClose}>{server ? "Close" : "Cancel"}</Button>
                <Button type="submit" variant="accent" disabled={saving || !name.trim()}>
                  {saving && <Loader2 className="animate-spin" />} {server && error ? "Retry" : "Get command"}
                </Button>
              </DialogFooter>
            </form>
          </>
        ) : server.status === "online" ? (
          <ConnectedStep server={server} statusError={statusError} onClose={onClose} onCreateProject={onCreateProject} />
        ) : server.last_connected_at ? (
          <TroubleshootStep server={server} statusError={statusError} onClose={onClose} />
        ) : (
          <MachineConnectPanel server={server} initialCommands={initialCommands} statusError={statusError} onClose={onClose} />
        )}
      </DialogContent>
    </Dialog>
  );
}

interface MachineStepProps {
  server: RemoteServer;
  statusError: boolean;
  onClose: () => void;
}

function ConnectedStep({ server, statusError, onClose, onCreateProject }: MachineStepProps & Pick<WelcomeMachineDialogProps, "onCreateProject">) {
  return (
    <>
      <DialogHeader className="min-w-0" aria-live="polite">
        <DialogTitle className="flex items-center gap-2">
          <span className="grid size-7 shrink-0 place-items-center rounded-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
            {statusError ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />}
          </span>
          {statusError ? "Checking connection…" : "Machine connected"}
        </DialogTitle>
        <DialogDescription className="wrap-anywhere">
          {statusError ? "Couldn’t verify the connection. Retrying…" : (
            <><strong className="text-foreground">{server.name}</strong> is online.
              You’re ready to create your first project.</>
          )}
        </DialogDescription>
      </DialogHeader>
      <p className="rounded-md bg-muted px-3 py-2 text-xs leading-relaxed text-muted-foreground">
        If you chose <strong>Run in this terminal only</strong>, keep that terminal open to stay connected.
      </p>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>Close</Button>
        <Button variant="accent" disabled={statusError} onClick={() => onCreateProject(server.id)}>Create Project <ArrowRight /></Button>
      </DialogFooter>
    </>
  );
}

// Only an explicit request for commands reads the token. Reconnecting unmounts
// this step, so a later disconnect always starts with troubleshooting again.
function TroubleshootStep({ server, statusError, onClose }: MachineStepProps) {
  const [showCommands, setShowCommands] = useState(false);
  if (showCommands) {
    return <MachineConnectPanel server={server} statusError={statusError} onClose={onClose} />;
  }

  return (
    <>
      <DialogHeader className="min-w-0">
        <DialogTitle className="pr-6 wrap-anywhere">{server.name} is offline</DialogTitle>
        <DialogDescription role="status">
          {statusError ? "Couldn’t check the connection. Retrying…" : "We’ll keep checking for a connection while you troubleshoot."}
        </DialogDescription>
      </DialogHeader>
      <ol className="list-decimal space-y-3 pl-5 text-sm leading-relaxed marker:text-muted-foreground">
        <li>Check that the machine is awake and has network access. A running worker will retry automatically.</li>
        <li>
          If you installed the service, check its status on that machine.
          <code className="mt-2 block select-all rounded-md bg-muted px-3 py-2 text-xs">vibedeckx connect status</code>
          <p className="mt-2 text-muted-foreground">
            If the service stopped, run <code className="text-xs">vibedeckx connect start</code>.
            If the token is invalid, update it with <code className="text-xs">vibedeckx connect setup</code>.
          </p>
        </li>
        <li>If you ran the worker in a terminal, check that it’s still running. If you closed the terminal, run the terminal command again.</li>
      </ol>
      <DialogFooter>
        <Button className="sm:mr-auto" variant="ghost" onClick={() => setShowCommands(true)}>Show connection commands</Button>
        <Button variant="outline" onClick={onClose}>Close</Button>
      </DialogFooter>
    </>
  );
}
