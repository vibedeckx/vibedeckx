"use client";

import { useState } from "react";
import { ArrowRight, Check, Loader2 } from "lucide-react";
import { MachineConnectDialog } from "@/components/settings/machine-connect-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import type { RemoteServer } from "@/lib/api";

interface WelcomeMachineDialogProps {
  server: RemoteServer;
  statusError: boolean;
  onClose: () => void;
  onCreateProject: () => void;
}

export function WelcomeMachineDialog({ server, statusError, onClose, onCreateProject }: WelcomeMachineDialogProps) {
  if (server.status === "online") {
    return (
      <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-md">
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
            <Button variant="accent" disabled={statusError} onClick={onCreateProject}>Create Project <ArrowRight /></Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  const props = { server, statusError, onClose };
  return server.last_connected_at ? <TroubleshootDialog {...props} /> : <MachineConnectDialog {...props} />;
}

// Only an explicit request for commands reads the token. Reconnecting unmounts
// this view, so a later disconnect always starts with troubleshooting again.
function TroubleshootDialog({ server, statusError, onClose }: Omit<WelcomeMachineDialogProps, "onCreateProject">) {
  const [showCommands, setShowCommands] = useState(false);
  if (showCommands) {
    return <MachineConnectDialog server={server} statusError={statusError} onClose={onClose} />;
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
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
      </DialogContent>
    </Dialog>
  );
}
