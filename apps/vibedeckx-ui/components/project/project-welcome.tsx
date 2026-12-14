"use client";

import { useEffect, useState } from "react";
import { Check, Loader2, Monitor, Plus } from "lucide-react";
import { Logo } from "@/components/brand/logo";
import { WelcomeMachineDialog } from "./welcome-machine-dialog";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/hint";
import { cn } from "@/lib/utils";
import { api, type RemoteServer } from "@/lib/api";

export function ProjectWelcome({ onCreateProject }: { onCreateProject: (serverId?: string) => void }) {
  const [servers, setServers] = useState<RemoteServer[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [connecting, setConnecting] = useState<RemoteServer | "new" | null>(null);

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
      timer = setTimeout(refresh, connecting && connecting !== "new" ? 2500 : 15000);
    };
    void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [connecting, attempt]);

  const onlineServers = servers?.filter((s) => s.status === "online") ?? [];
  const online = onlineServers.length > 0;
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
              {online && (
                <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                  {onlineServers.map((server) => (
                    <li key={server.id} className="flex min-w-0 items-center gap-2">
                      <span className="size-2 shrink-0 rounded-full bg-emerald-500" />
                      <span className="wrap-anywhere">{server.name}</span>
                    </li>
                  ))}
                </ul>
              )}
              {!online && (servers.length === 0 ? (
                <>
                  <p className="text-sm text-muted-foreground">Run one command on your computer or server.</p>
                  <Button variant="accent" onClick={() => setConnecting("new")}><Monitor /> Connect a machine</Button>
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
                    <Button variant="outline" className="bg-muted hover:bg-muted/70" onClick={() => setConnecting("new")}>
                      <Plus /> Add machine
                    </Button>
                  </div>
                </>
              ))}
            </div>
          </li>
          <li className="flex items-start gap-3 p-5">
            <StepNumber step={2} connected={online} />
            <div className="min-w-0 flex-1 space-y-3">
              <h2 className={cn("text-sm leading-6 font-semibold", !online && "text-muted-foreground")}>Create your first project</h2>
              <p className="text-sm text-muted-foreground">
                {online ? "Pick a folder on your machine to start a project." : "Available once a machine is connected."}
              </p>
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
      {connecting && (
        <WelcomeMachineDialog
          server={connecting === "new" ? null : servers?.find((server) => server.id === connecting.id) ?? connecting}
          statusError={failed}
          onClose={() => setConnecting(null)}
          onAdded={(server) => {
            setServers((prev) => [server, ...(prev ?? []).filter((s) => s.id !== server.id)]);
            setConnecting(server);
          }}
          onCreateProject={(serverId) => {
            setConnecting(null);
            onCreateProject(serverId);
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
