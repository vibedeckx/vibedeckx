"use client";

import { useEffect, useState } from "react";
import { Check, Loader2, Monitor, Plus } from "lucide-react";
import { Logo } from "@/components/brand/logo";
import { WelcomeMachineDialog } from "./welcome-machine-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Hint } from "@/components/ui/hint";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { api, type RemoteServer } from "@/lib/api";

export function ProjectWelcome({ onCreateProject }: { onCreateProject: (serverId?: string) => void }) {
  const [servers, setServers] = useState<RemoteServer[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [adding, setAdding] = useState(false);
  const [connecting, setConnecting] = useState<RemoteServer | null>(null);

  // Unlinked machines don't emit project events. Refresh immediately on
  // returning from the terminal. Keep polling through the success screen
  // in case the user closes a foreground worker before creating the project.
  useEffect(() => {
    let cancelled = false;
    let pending = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      clearTimeout(timer);
      try {
        const list = await api.getRemoteServers();
        if (cancelled) return;
        setServers(list);
        setFailed(false);
      } catch {
        if (cancelled) return;
        setFailed(true);
      }
      pending = false;
      timer = setTimeout(refresh, connecting ? 2500 : 15000);
    };
    void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [connecting, attempt]);

  const online = servers?.some((s) => s.status === "online") ?? false;
  const remotes = servers?.filter((s) => !s.builtin) ?? [];

  return (
    <div className="m-auto w-full max-w-md space-y-6 py-8">
      <div className="space-y-3 text-center">
        <Logo size={56} live={online} className="mx-auto" />
        <h1 className="text-3xl font-bold tracking-tight">Welcome to VibeDeckX</h1>
        <p className="text-sm text-muted-foreground">
          Your coding agents run where your code lives.
        </p>
      </div>

      {failed && (
        <div role="alert" className="flex items-center justify-between gap-2 rounded-lg border p-3 text-sm">
          Couldn’t check your machines.
          <Button size="sm" variant="outline" onClick={() => setAttempt(attempt + 1)}>Retry</Button>
        </div>
      )}
      {!servers && !failed && (
        <p role="status" className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> Checking machines…
        </p>
      )}
      {servers && (
        <ol className="divide-y rounded-xl border bg-card shadow-sm">
          <li className="flex items-start gap-3 p-5">
            <StepNumber step={1} connected={online} />
            <div className="min-w-0 flex-1 space-y-3">
              <h2 className="text-sm leading-6 font-semibold" aria-live="polite">
                {online ? "Machine connected" : "Connect a machine"}
              </h2>
              {!online && (servers.length === 0 ? (
                <>
                  <p className="text-sm text-muted-foreground">Run one command on your computer or server.</p>
                  <Button variant="accent" onClick={() => setAdding(true)}><Monitor /> Connect a machine</Button>
                </>
              ) : (
                <>
                  {remotes.length === 0 && (
                    <p className="text-sm text-muted-foreground">Waiting for the built-in worker to reconnect.</p>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    {remotes.map((server) => (
                      <MachineAction
                        key={server.id}
                        server={server}
                        multiple={remotes.length > 1}
                        onSelect={() => setConnecting(server)}
                      />
                    ))}
                    <Button variant="outline" className="bg-muted hover:bg-muted/70" onClick={() => setAdding(true)}>
                      <Plus /> Add machine
                    </Button>
                  </div>
                </>
              ))}
            </div>
          </li>
          <li className="flex items-start gap-3 p-5">
            <StepNumber step={2} connected={online} />
            <div className="space-y-3">
              <h2 className={cn("text-sm leading-6 font-semibold", !online && "text-muted-foreground")}>Create your first project</h2>
              <Hint label={online ? null : "Connect a machine first"}>
                <span className="inline-flex">
                  <Button variant={online ? "accent" : "outline"} disabled={!online} onClick={() => onCreateProject()}>
                    <Plus /> Create Project
                  </Button>
                </span>
              </Hint>
            </div>
          </li>
        </ol>
      )}
      {adding && (
        <AddMachineDialog
          onClose={() => setAdding(false)}
          onAdded={(server) => {
            setAdding(false);
            setServers((prev) => [server, ...(prev ?? []).filter((s) => s.id !== server.id)]);
            setConnecting(server);
          }}
        />
      )}
      {connecting && (
        <WelcomeMachineDialog
          key={connecting.id}
          server={servers?.find((server) => server.id === connecting.id) ?? connecting}
          statusError={failed}
          onClose={() => setConnecting(null)}
          onCreateProject={() => {
            setConnecting(null);
            onCreateProject(connecting.id);
          }}
        />
      )}
    </div>
  );
}

function MachineAction({ server, multiple, onSelect }: { server: RemoteServer; multiple: boolean; onSelect: () => void }) {
  const variant = multiple ? "outline" : "accent";
  if (!server.last_connected_at) {
    return (
      <Button variant={variant} className="max-w-full" onClick={onSelect}>
        <Monitor /><span className="truncate">Connect {server.name}</span>
      </Button>
    );
  }

  return (
    <div className={multiple ? "flex w-full flex-wrap items-center justify-between gap-2" : "contents"}>
      <div className={cn("min-w-0 space-y-1", !multiple && "mb-1 w-full")}>
        <p className="flex items-center gap-2 text-sm font-medium">
          <span className="size-2 shrink-0 rounded-full bg-amber-500" />
          <span className="wrap-anywhere">{server.name} is offline</span>
        </p>
        <p className="pl-4 text-xs text-muted-foreground">Last connected {lastConnected(server.last_connected_at)}</p>
        {!multiple && (
          <p className="pt-1 text-sm text-muted-foreground">
            If the worker is running, it will reconnect automatically when the network is back.
          </p>
        )}
      </div>
      <Button variant={variant} aria-label={multiple ? `Troubleshoot ${server.name}` : undefined} onClick={onSelect}>
        Troubleshoot
      </Button>
    </div>
  );
}

function lastConnected(timestamp: string) {
  // SQLite returns UTC without a timezone suffix.
  const date = new Date(timestamp.includes("T") ? timestamp : timestamp.replace(" ", "T") + "Z");
  if (Number.isNaN(date.getTime())) return timestamp;
  const minutes = Math.floor((Date.now() - date.getTime()) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  return date.toLocaleString();
}

function StepNumber({ step, connected }: { step: 1 | 2; connected: boolean }) {
  const done = step === 1 && connected;
  return (
    <span aria-hidden className={cn(
      "grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold",
      done ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
        : step === 1 || connected ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground",
    )}>
      {done ? <Check className="size-4" /> : step}
    </span>
  );
}

function AddMachineDialog({ onClose, onAdded }: { onClose: () => void; onAdded: (server: RemoteServer) => void }) {
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const addMachine = async () => {
    if (!name.trim() || saving) return;
    setSaving(true);
    try {
      onAdded(await api.createRemoteServer({ name: name.trim() }));
    } catch (e) {
      setSaving(false);
      setError(e instanceof Error ? e.message : "Could not add machine");
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent className="sm:max-w-md" showCloseButton={!saving}>
        <DialogHeader>
          <DialogTitle>Connect a machine</DialogTitle>
          <DialogDescription>Give your machine a name. Next, you’ll get a command to run on it.</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void addMachine(); }}>
          <label className="flex flex-col gap-2.5 text-sm font-medium">
            <span>Machine name</span>
            <Input value={name} disabled={saving} onChange={(event) => { setName(event.target.value); setError(""); }} placeholder="My laptop" />
          </label>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={saving} onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="accent" disabled={saving || !name.trim()}>
              {saving && <Loader2 className="animate-spin" />} Get command
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
