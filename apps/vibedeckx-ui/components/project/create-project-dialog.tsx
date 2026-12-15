"use client";

import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { ArrowRight, Check, ChevronDown, ChevronRight, FolderPlus, Info, Loader2, Plus, TriangleAlert, X } from "lucide-react";
import { api, type RemoteServer, type Project } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Hint } from "@/components/ui/hint";
import { isMacPlatform } from "@/lib/tab-shortcuts";
import { RemoteDirectoryBrowser } from "./remote-directory-browser";

interface CreateProjectDialogProps {
  open: boolean;
  preferredServerId?: string;
  /** The previous dialog already dimmed the page. */
  continueBackdrop?: boolean;
  onOpenChange: (open: boolean) => void;
  onProjectCreated: (project: Project) => void;
  /** Navigate to the Remote Servers page; shown as a button when no machine can be used. */
  onOpenRemoteServers?: () => void;
}

/** One place the project lives: a folder on a machine. */
interface Location {
  serverId: string;
  path: string;
}

const LAST_MACHINE_KEY = "vibedeckx:create-project:last-machine";
const noopSubscribe = () => () => {};

function readLastMachine(): string | null {
  try {
    return localStorage.getItem(LAST_MACHINE_KEY);
  } catch {
    return null;
  }
}

function writeLastMachine(serverId: string) {
  try {
    localStorage.setItem(LAST_MACHINE_KEY, serverId);
  } catch {
    // Storage unavailable (private mode etc.): the default just falls back.
  }
}

/** Prefer a just-connected machine, then the last used, then the first online one. */
function pickDefaultMachine(servers: RemoteServer[], exclude: Set<string>, preferredServerId?: string): string {
  const online = servers.filter((s) => s.status === "online" && !exclude.has(s.id));
  if (preferredServerId && online.some((s) => s.id === preferredServerId)) return preferredServerId;
  const last = readLastMachine();
  return online.find((s) => s.id === last)?.id ?? online[0]?.id ?? "";
}

/**
 * The built-in worker is named "This machine", which is ambiguous next to
 * other remotes; show the hub's hostname instead when the server reports it.
 */
function machineLabel(server: RemoteServer): string {
  return server.builtin && server.hostname ? server.hostname : server.name;
}

/** Parent directory of a selected folder, so a re-expanded browser opens where it was. */
function parentDir(path: string): string {
  if (!path) return "/";
  return path.split("/").slice(0, -1).join("/") || "/";
}

function folderName(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? "";
}

export function CreateProjectDialog({
  open,
  preferredServerId,
  continueBackdrop,
  onOpenChange,
  onProjectCreated,
  onOpenRemoteServers,
}: CreateProjectDialogProps) {
  const [name, setName] = useState("");
  // Once the user types a name, picking another folder no longer overwrites it.
  const [nameEdited, setNameEdited] = useState(false);

  const [servers, setServers] = useState<RemoteServer[]>([]);
  const [serversLoading, setServersLoading] = useState(false);

  const [locations, setLocations] = useState<Location[]>([{ serverId: "", path: "" }]);
  // Which location's folder browser is open: at most one, null = all collapsed.
  // Starts expanded on the first row so the common one-machine case needs no click.
  const [activeIndex, setActiveIndex] = useState<number | null>(0);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const isMac = useSyncExternalStore(noopSubscribe, isMacPlatform, () => false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setServersLoading(true);
    api.getRemoteServers()
      .then((list) => {
        if (cancelled) return;
        // "This machine" (the hub's built-in worker) first: it is the usual pick.
        const sorted = [...list].sort((a, b) => Number(!!b.builtin) - Number(!!a.builtin));
        setServers(sorted);
        setLocations((prev) =>
          prev.length === 1 && !prev[0].serverId
            ? [{ serverId: pickDefaultMachine(sorted, new Set(), preferredServerId), path: "" }]
            : prev,
        );
      })
      .catch(() => {
        if (!cancelled) setServers([]);
      })
      .finally(() => {
        if (!cancelled) setServersLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, preferredServerId]);

  const resetForm = () => {
    setName("");
    setNameEdited(false);
    setLocations([{ serverId: "", path: "" }]);
    setActiveIndex(0);
    setError("");
  };

  const handleOpenChange = (newOpen: boolean) => {
    if (!newOpen) resetForm();
    onOpenChange(newOpen);
  };

  const updateLocation = (index: number, patch: Partial<Location>) => {
    setLocations((prev) => prev.map((l, i) => (i === index ? { ...l, ...patch } : l)));
    setError("");
  };

  const handleMachineChange = (index: number, serverId: string) => {
    updateLocation(index, { serverId, path: "" });
    setActiveIndex(index);
  };

  const handleFolderSelect = (index: number, path: string) => {
    updateLocation(index, { path });
    if (index === 0 && !nameEdited) setName(folderName(path));
  };

  const handleAddLocation = () => {
    const used = new Set(locations.map((l) => l.serverId));
    setLocations((prev) => [...prev, { serverId: pickDefaultMachine(servers, used), path: "" }]);
    setActiveIndex(locations.length);
  };

  const handleRemoveLocation = (index: number) => {
    setLocations((prev) => prev.filter((_, i) => i !== index));
    setActiveIndex(0);
  };

  const serverName = (id: string) => {
    const server = servers.find((s) => s.id === id);
    return server ? machineLabel(server) : "machine";
  };
  const complete = locations.every((l) => l.serverId && l.path);
  const canSubmit = !loading && name.trim().length > 0 && complete;
  const multi = locations.length > 1;
  const anyOnline = servers.some((s) => s.status === "online");
  const canAddLocation = !serversLoading && servers.some(
    (s) => s.status === "online" && !locations.some((l) => l.serverId === s.id),
  );

  const remoteServersAction = (label: string) =>
    onOpenRemoteServers && (
      <Button
        size="sm"
        variant="outline"
        className="h-7 shrink-0 gap-1 border-amber-500/40 bg-card px-2.5 text-xs"
        onClick={() => {
          handleOpenChange(false);
          onOpenRemoteServers();
        }}
      >
        {label}
        <ArrowRight className="size-3" />
      </Button>
    );

  const handleSubmit = async () => {
    if (loading) return;
    if (!name.trim()) {
      setError("Project name is required");
      return;
    }
    const missing = locations.find((l) => !l.serverId || !l.path);
    if (missing) {
      setError(missing.serverId ? `Choose a folder on ${serverName(missing.serverId)}` : "Choose a machine");
      return;
    }

    setLoading(true);
    setError("");
    try {
      // Create the project with its machine modes set upfront, then attach
      // every folder, and only then notify the parent (which auto-starts).
      const primary = locations[0].serverId;
      const project = await api.createProject({
        name: name.trim(),
        agentMode: primary,
        executorMode: primary,
      });
      for (const location of locations) {
        await api.addProjectRemote(project.id, {
          remoteServerId: location.serverId,
          remotePath: location.path,
        });
      }
      writeLastMachine(primary);
      onProjectCreated(project);
      resetForm();
      onOpenChange(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to create project");
    } finally {
      setLoading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        showCloseButton={false}
        overlayClassName={continueBackdrop ? "data-[state=open]:animate-none!" : undefined}
        className="bg-card flex h-[640px] max-h-[calc(100vh-4rem)] w-[calc(100%-2rem)] min-w-0 flex-col gap-0 overflow-hidden p-0 sm:w-full sm:max-w-lg"
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && canSubmit) {
            e.preventDefault();
            void handleSubmit();
          }
        }}
      >
        <div className="flex shrink-0 items-start gap-3 border-b bg-secondary px-4 py-3.5">
          <span className="grid size-7 shrink-0 place-items-center rounded-lg border border-primary/20 bg-accent text-accent-foreground">
            <FolderPlus className="size-[15px]" />
          </span>
          <div className="min-w-0">
            <DialogTitle className="text-[14.5px] font-semibold tracking-tight">Create New Project</DialogTitle>
            <DialogDescription className="mt-0.5 max-w-[44ch] text-[11.5px] leading-snug">
              Pick the folder your code lives in. Agents and executors run there.
            </DialogDescription>
          </div>
          <DialogClose className="ml-auto grid size-6 shrink-0 place-items-center rounded-md border border-transparent text-muted-foreground/70 transition-colors hover:border-border hover:bg-muted hover:text-foreground">
            <X className="size-3.5" />
            <span className="sr-only">Close</span>
          </DialogClose>
        </div>

        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
          <div className="flex min-w-0 flex-col gap-4 px-4 py-3.5">
            {/* Project name */}
            <div className="flex flex-col gap-1.5">
              <FieldLabel note={!nameEdited ? "Defaults to the folder name" : undefined}>
                Project name
              </FieldLabel>
              <div className="focus-within:border-ring focus-within:ring-ring/40 flex h-[34px] items-center overflow-hidden rounded-lg border bg-card px-3 transition-[color,box-shadow] focus-within:ring-[3px]">
                <input
                  aria-label="Project name"
                  className="min-w-0 flex-1 bg-transparent text-[12.5px] outline-none placeholder:text-muted-foreground/70"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    setNameEdited(e.target.value.length > 0);
                  }}
                  placeholder="my-project"
                />
              </div>
            </div>

            {/* Project folder(s) */}
            <div className="flex min-w-0 flex-col gap-1.5">
              <FieldLabel note={multi ? `${locations.length} machines` : undefined}>
                {multi ? "Project folders" : "Project folder"}
              </FieldLabel>

              {locations.map((location, index) => {
                const active = index === activeIndex;
                const toggle = () => setActiveIndex(active ? null : index);
                const usedElsewhere = new Set(
                  locations.filter((_, i) => i !== index).map((l) => l.serverId),
                );
                return (
                  <div key={index} className="flex min-w-0 flex-col gap-1.5">
                    <div
                      className={cn(
                        "flex h-[34px] min-w-0 items-stretch overflow-hidden rounded-lg border bg-card transition-[color,box-shadow]",
                        active && multi && "border-ring ring-[3px] ring-ring/40",
                      )}
                    >
                      <Select
                        value={location.serverId}
                        onValueChange={(v) => handleMachineChange(index, v)}
                        disabled={serversLoading || !anyOnline}
                      >
                        <SelectTrigger
                          aria-label="Machine"
                          className="h-full! w-[150px] shrink-0 rounded-none border-0 border-r bg-secondary text-xs shadow-none focus-visible:ring-0"
                        >
                          {serversLoading ? (
                            <span className="flex items-center gap-1.5 text-muted-foreground">
                              <Loader2 className="size-3 animate-spin" />
                              Loading…
                            </span>
                          ) : (
                            <SelectValue placeholder="Machine" />
                          )}
                        </SelectTrigger>
                        <SelectContent>
                          {servers.map((server) => {
                            const online = server.status === "online";
                            return (
                              <SelectItem
                                key={server.id}
                                value={server.id}
                                disabled={!online || usedElsewhere.has(server.id)}
                                // Offline rows can never be selected, so the check-mark
                                // column is free: let "offline" sit flush where the check
                                // would be instead of reserving that space.
                                className={cn(
                                  "*:[span]:last:min-w-0 *:[span]:last:flex-1",
                                  !online && "pr-2",
                                )}
                              >
                                <span className="flex w-full min-w-0 items-center gap-2">
                                  <span
                                    className={cn(
                                      "size-1.5 shrink-0 rounded-full",
                                      online ? "bg-emerald-500" : "bg-muted-foreground/40",
                                    )}
                                  />
                                  <span className="truncate">{machineLabel(server)}</span>
                                  {server.builtin && server.hostname && (
                                    <span className="font-mono text-[10px] text-muted-foreground">hub</span>
                                  )}
                                  {!online && (
                                    <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground">offline</span>
                                  )}
                                </span>
                              </SelectItem>
                            );
                          })}
                        </SelectContent>
                      </Select>
                      <button
                        type="button"
                        onClick={toggle}
                        aria-expanded={active}
                        className="flex min-w-0 flex-1 items-center gap-1.5 px-3 text-left"
                        aria-label={`Folder on ${serverName(location.serverId)}`}
                      >
                        {location.path && <Check className="size-3 shrink-0 text-emerald-600" />}
                        <span
                          className={cn(
                            "truncate font-mono text-[11.5px]",
                            location.path ? "text-foreground" : "text-muted-foreground/70",
                          )}
                        >
                          {location.path ||
                            (location.serverId
                              ? active
                                ? "Choose a folder below"
                                : "Choose a folder"
                              : !serversLoading && !anyOnline
                                ? "No machine available"
                                : "Choose a machine first")}
                        </span>
                        {index === 0 && multi && (
                          <span className="ml-auto flex shrink-0 items-center pl-2">
                            <Tag>Primary</Tag>
                          </span>
                        )}
                      </button>
                      {index > 0 && (
                        <Hint label="Remove this machine" side="left">
                          <button
                            type="button"
                            aria-label={`Remove ${serverName(location.serverId)}`}
                            onClick={() => handleRemoveLocation(index)}
                            className="grid w-8 shrink-0 place-items-center text-muted-foreground/70 transition-colors hover:bg-destructive/10 hover:text-destructive"
                          >
                            <X className="size-3.5" />
                          </button>
                        </Hint>
                      )}
                      {/* Always the rightmost column so the arrows line up across rows. */}
                      <button
                        type="button"
                        onClick={toggle}
                        aria-label={active ? "Collapse folder browser" : "Expand folder browser"}
                        aria-expanded={active}
                        className="grid w-8 shrink-0 place-items-center text-muted-foreground/70 transition-colors hover:bg-muted hover:text-foreground"
                      >
                        {active ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                      </button>
                    </div>

                    {active && location.serverId && (
                      <RemoteDirectoryBrowser
                        key={location.serverId}
                        serverId={location.serverId}
                        onSelect={(path) => handleFolderSelect(index, path)}
                        selectedPath={location.path}
                        initialPath={parentDir(location.path)}
                      />
                    )}
                  </div>
                );
              })}

              {!serversLoading && servers.length > 0 && !servers.some((s) => s.status === "online") && (
                <Notice action={remoteServersAction("Connect")}>No machine is connected.</Notice>
              )}
              {!serversLoading && servers.length === 0 && (
                <Notice action={remoteServersAction("Add machine")}>No machines yet.</Notice>
              )}
            </div>

            {/* Shown whenever there are machines at all; disabled (with the
                reason) rather than hidden once no other one can be added. */}
            {!serversLoading && servers.some((s) => s.status === "online") && (
              <button
                type="button"
                onClick={handleAddLocation}
                disabled={!canAddLocation}
                className="flex h-[34px] items-center justify-center gap-1.5 rounded-lg border border-dashed text-[12px] text-muted-foreground transition-colors enabled:hover:border-solid enabled:hover:bg-muted enabled:hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
              >
                <Plus className="size-3.5" />
                Add a folder on another machine
                {!canAddLocation && (
                  <span className="font-mono text-[10.5px] text-muted-foreground/80">· no other connected machine</span>
                )}
              </button>
            )}

            {error && (
              <div className="border-destructive/30 bg-destructive/10 text-destructive flex items-start gap-2 rounded-lg border px-2.5 py-2 text-[11.5px]">
                <TriangleAlert className="mt-px size-3.5 shrink-0" />
                <span className="min-w-0">{error}</span>
              </div>
            )}
          </div>
        </div>

        <div className="flex w-full min-w-0 shrink-0 items-center gap-2.5 overflow-hidden border-t bg-secondary px-4 py-2.5">
          <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-[11px] text-muted-foreground">
            <Info className="size-3 shrink-0 text-muted-foreground/70" />
            <span className="truncate">
              {multi
                ? "Agents use the primary by default"
                : "Agents run in this folder"}
            </span>
          </span>
          <DialogClose asChild>
            <Button variant="outline" size="sm" className="h-7 text-xs">Cancel</Button>
          </DialogClose>
          <Button
            size="sm"
            className="h-7 gap-1.5 text-xs"
            onClick={handleSubmit}
            disabled={!canSubmit}
          >
            {loading ? (
              <>
                <Loader2 className="size-3 animate-spin" />
                Creating…
              </>
            ) : (
              <>
                Create project
                <kbd
                  className="rounded border border-background/30 bg-background/15 px-1 font-mono text-[10px] leading-[1.4] text-background/90"
                  title={isMac ? "Command+Enter" : "Ctrl+Enter"}
                >
                  {isMac ? "⌘⏎" : "Ctrl⏎"}
                </kbd>
              </>
            )}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Label row above a field: uppercase name on the left, status/optional note on the right. */
function FieldLabel({ children, note }: { children: ReactNode; note?: ReactNode }) {
  return (
    <div className="flex items-center gap-2">
      <span className="text-[10px] font-semibold tracking-[0.07em] text-muted-foreground/80 uppercase">
        {children}
      </span>
      <span className="flex-1" />
      {note && <span className="text-[10.5px] text-muted-foreground/80">{note}</span>}
    </div>
  );
}

function Tag({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 rounded-full border border-primary/25 bg-accent px-1.5 py-px font-mono text-[9.5px] leading-[1.5] font-medium text-accent-foreground">
      {children}
    </span>
  );
}

function Notice({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex h-[38px] items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 pr-1 pl-2.5 text-[11.5px] text-amber-700 dark:text-amber-300">
      <TriangleAlert className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {action}
    </div>
  );
}
