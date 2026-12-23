"use client";

import { useEffect, useState } from "react";
import { Check, Copy, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { api, type ConnectTokenResult, type RemoteServer } from "@/lib/api";

interface MachineConnectPanelProps {
  server: RemoteServer;
  onClose: () => void;
  initialCommands?: ConnectTokenResult | null;
  statusError?: boolean;
}

// The connect step of onboarding, inside its dialog. The Machines page shows
// the same commands in its details panel (machine-detail-panel.tsx).
export function MachineConnectPanel({ server, onClose, initialCommands, statusError }: MachineConnectPanelProps) {
  const [commands, setCommands] = useState<ConnectTokenResult | null>(initialCommands ?? null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (initialCommands) return;
    let cancelled = false;
    api.getRemoteServerConnectToken(server.id).then(
      (result) => { if (!cancelled) setCommands(result); },
      (e) => { if (!cancelled) setError(e instanceof Error ? e.message : "Could not load commands"); },
    );
    return () => { cancelled = true; };
  }, [server.id, attempt, initialCommands]);

  return (
    <>
      <DialogHeader className="min-w-0">
        <DialogTitle>Connect a machine</DialogTitle>
        <DialogDescription className="wrap-anywhere">
          Run one command in a terminal on <strong>{server.name}</strong>.
          Use Node.js 22 or later with npx. Keep the command private because it contains your token.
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
        <p role="status" className="mr-auto flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 shrink-0 animate-spin" />
          {statusError ? "Couldn’t check the connection. Retrying…" : "Waiting for your machine…"}
        </p>
        <Button variant="outline" onClick={onClose}>Close</Button>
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
