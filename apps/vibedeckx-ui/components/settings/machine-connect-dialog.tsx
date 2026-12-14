"use client";

import { useEffect, useState } from "react";
import { Check, Copy, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { api, type ConnectTokenResult, type RemoteServer } from "@/lib/api";

interface MachineConnectPanelProps {
  server: RemoteServer;
  onClose: () => void;
  initialCommands?: ConnectTokenResult | null;
  statusError?: boolean;
  management?: {
    busy: boolean;
    setBusy: (busy: boolean) => void;
    onTokenChanged: () => void;
  };
}

// Settings owns a standalone dialog and token management. Onboarding uses
// the same panel inside its existing dialog.
export function MachineConnectDialog({ server, onClose, onTokenChanged }: {
  server: RemoteServer;
  onClose: () => void;
  onTokenChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg" showCloseButton={!busy}>
        <MachineConnectPanel server={server} onClose={onClose} management={{ busy, setBusy, onTokenChanged }} />
      </DialogContent>
    </Dialog>
  );
}

export function MachineConnectPanel({ server, onClose, initialCommands, management, statusError }: MachineConnectPanelProps) {
  const [commands, setCommands] = useState<ConnectTokenResult | null>(initialCommands ?? null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [rotateConfirm, setRotateConfirm] = useState(false);
  const busy = management?.busy ?? false;

  useEffect(() => {
    if (initialCommands) return;
    let cancelled = false;
    api.getRemoteServerConnectToken(server.id).then(
      (result) => { if (!cancelled) setCommands(result); },
      (e) => { if (!cancelled) setError(e instanceof Error ? e.message : "Could not load commands"); },
    );
    return () => { cancelled = true; };
  }, [server.id, attempt, initialCommands]);

  const changeToken = async (action: "rotate" | "revoke") => {
    if (!management) return;
    management.setBusy(true);
    setError("");
    try {
      if (action === "rotate") {
        setCommands(await api.rotateRemoteServerConnectToken(server.id));
        setRotateConfirm(false);
      } else {
        await api.revokeRemoteServerConnectToken(server.id);
        onClose();
      }
      management.onTokenChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not update token");
    } finally {
      management.setBusy(false);
    }
  };

  return (
    <>
      <DialogHeader className="min-w-0">
        <DialogTitle>{management ? "Connect Token" : "Connect a machine"}</DialogTitle>
        <DialogDescription className="wrap-anywhere">
          {management ? (
            <>Use this token to connect a remote node to <strong>{server.name}</strong>.
              The token stays the same until you rotate or revoke it.</>
          ) : (
            <>Run one command in a terminal on <strong>{server.name}</strong>.
              Use Node.js 22 or later with npx. Keep the command private because it contains your token.</>
          )}
        </DialogDescription>
      </DialogHeader>
      {commands ? (
        <div className="min-w-0 space-y-4">
          {commands.installCommand && (
            <CommandBox
              label="Install as a service (Linux, macOS)"
              value={commands.installCommand}
              hint="Recommended for regular use. Runs in the background and restarts automatically."
            />
          )}
          <CommandBox
            label={commands.installCommand ? "Run in this terminal only" : "Connect Command"}
            value={commands.connectCommand}
            hint="Works on any OS. Keep the terminal open while you work."
          />
          {rotateConfirm && (
            <p className="text-xs text-destructive">
              Rotating invalidates the current token immediately. Run <code>vibedeckx connect setup</code> for
              an installed service or run the new command to reconnect.
            </p>
          )}
        </div>
      ) : !error && (
        <Loader2 aria-label="Loading commands" className="mx-auto size-5 animate-spin text-muted-foreground" />
      )}
      {error && (
        <div role="alert" className="flex items-center justify-between gap-2 text-sm text-destructive">
          {error}
          {!commands && (
            <Button variant="outline" onClick={() => { setError(""); setAttempt(attempt + 1); }}>Retry</Button>
          )}
        </div>
      )}
      <DialogFooter className="items-center">
        {management ? commands && (
          <div className="mr-auto flex items-center gap-2">
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => rotateConfirm ? void changeToken("rotate") : setRotateConfirm(true)}
            >
              <RefreshCw className="size-4" />
              {rotateConfirm ? "Confirm rotate" : "Rotate Token"}
            </Button>
            <Button
              variant="outline"
              className="text-destructive hover:text-destructive"
              disabled={busy}
              onClick={() => void changeToken("revoke")}
            >
              Revoke Token
            </Button>
          </div>
        ) : (
          <p role="status" className="mr-auto flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 shrink-0 animate-spin" />
            {statusError ? "Couldn’t check the connection. Retrying…" : "Waiting for your machine…"}
          </p>
        )}
        <Button variant="outline" disabled={busy} onClick={onClose}>Close</Button>
      </DialogFooter>
    </>
  );
}

function CommandBox({ label, value, hint }: { label: string; value: string; hint: string }) {
  const [copied, setCopied] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setFailed(false);
      setCopied(value);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      setFailed(true);
    }
  };

  return (
    <div className="space-y-2">
      <p className="text-sm font-medium">{label}</p>
      <div className="flex gap-2">
        <Input readOnly value={value} onClick={(e) => e.currentTarget.select()} aria-label={label} className="font-mono text-xs" />
        <Button variant="outline" size="icon" onClick={copy} title="Copy command" aria-label={`Copy command: ${label}`}>
          {copied === value ? <Check className="size-4 text-green-500" /> : <Copy className="size-4" />}
        </Button>
      </div>
      {failed && <p role="alert" className="text-xs text-destructive">Select the command and copy it manually.</p>}
      <p className="text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}
