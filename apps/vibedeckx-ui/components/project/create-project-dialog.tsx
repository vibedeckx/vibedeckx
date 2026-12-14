"use client";

import { useState, useSyncExternalStore, type ReactNode } from "react";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  Check, ChevronLeft, ChevronRight, FolderPlus, Info, Loader2, Plus, Server, Trash2, TriangleAlert, X,
} from "lucide-react";
import { api, type RemoteServer, type Project } from "@/lib/api";
import { cn } from "@/lib/utils";
import { isMacPlatform } from "@/lib/tab-shortcuts";
import { RemoteDirectoryBrowser } from "./remote-directory-browser";

interface CreateProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onProjectCreated: (project: Project) => void;
}

interface PendingRemote {
  serverId: string;
  serverName: string;
  remotePath: string;
}

type AddRemoteStep = "closed" | "pick-server" | "pick-path";

const noopSubscribe = () => () => {};

export function CreateProjectDialog({
  open,
  onOpenChange,
  onProjectCreated,
}: CreateProjectDialogProps) {
  // Project name
  const [name, setName] = useState("");

  // Multi-remote state
  const [pendingRemotes, setPendingRemotes] = useState<PendingRemote[]>([]);

  // "Add Remote" flow state
  const [addRemoteStep, setAddRemoteStep] = useState<AddRemoteStep>("closed");
  const [existingServers, setExistingServers] = useState<RemoteServer[]>([]);
  const [serversLoading, setServersLoading] = useState(false);
  const [selectedServer, setSelectedServer] = useState<RemoteServer | null>(null);
  const [selectedRemotePath, setSelectedRemotePath] = useState("");

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const isMac = useSyncExternalStore(noopSubscribe, isMacPlatform, () => false);

  const resetForm = () => {
    setName("");
    setPendingRemotes([]);
    resetAddRemoteFlow();
    setError("");
  };

  const resetAddRemoteFlow = () => {
    setAddRemoteStep("closed");
    setSelectedServer(null);
    setSelectedRemotePath("");
  };

  const handleOpenChange = (newOpen: boolean) => {
    if (!newOpen) {
      resetForm();
    }
    onOpenChange(newOpen);
  };

  // Fetch existing servers when opening the picker
  const handleOpenAddRemote = async () => {
    setAddRemoteStep("pick-server");
    setServersLoading(true);
    try {
      const servers = await api.getRemoteServers();
      // "This machine" (the hub's built-in worker) first: it is the usual pick.
      setExistingServers([...servers].sort((a, b) => Number(!!b.builtin) - Number(!!a.builtin)));
    } catch {
      setExistingServers([]);
    } finally {
      setServersLoading(false);
    }
  };

  const handleSelectExistingServer = (server: RemoteServer) => {
    setSelectedServer(server);
    setSelectedRemotePath("");
    setAddRemoteStep("pick-path");
  };

  const handleRemotePathSelect = (remPath: string) => {
    setSelectedRemotePath(remPath);
  };

  const handleConfirmAddRemote = () => {
    if (!selectedServer || !selectedRemotePath) return;
    // Don't add duplicates
    const alreadyAdded = pendingRemotes.some(
      r => r.serverId === selectedServer.id && r.remotePath === selectedRemotePath
    );
    if (alreadyAdded) {
      resetAddRemoteFlow();
      return;
    }
    setPendingRemotes(prev => [
      ...prev,
      {
        serverId: selectedServer.id,
        serverName: selectedServer.name,
        remotePath: selectedRemotePath,
      },
    ]);
    if (!name) {
      const folderName = selectedRemotePath.split("/").pop() || "";
      setName(folderName);
    }
    resetAddRemoteFlow();
  };

  const handleRemoveRemote = (index: number) => {
    setPendingRemotes(prev => prev.filter((_, i) => i !== index));
  };

  const hasRemotes = pendingRemotes.length > 0;

  const handleSubmit = async () => {
    if (loading) return;
    if (!name.trim()) {
      setError("Project name is required");
      return;
    }

    if (!hasRemotes) {
      setError("Please add a remote server");
      return;
    }

    setLoading(true);
    setError("");
    try {
      // Step 1: Create project in DB with its machine modes set upfront
      const primary = pendingRemotes[0].serverId;
      const project = await api.createProject({
        name: name.trim(),
        agentMode: primary,
        executorMode: primary,
      });

      // Step 2: Add all pending remotes to DB
      for (const remote of pendingRemotes) {
        await api.addProjectRemote(project.id, {
          remoteServerId: remote.serverId,
          remotePath: remote.remotePath,
        });
      }

      // Step 3: NOW notify parent — DB is fully configured
      // This triggers setCurrentProject → re-render → auto-start
      onProjectCreated(project);

      resetForm();
      onOpenChange(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to create project");
    } finally {
      setLoading(false);
    }
  };

  const canSubmit = !loading && name.trim().length > 0 && hasRemotes;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="bg-card flex h-[600px] max-h-[calc(100vh-4rem)] w-[calc(100%-2rem)] min-w-0 flex-col gap-0 overflow-hidden p-0 sm:w-full sm:max-w-lg"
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
              Point the project at a folder on one or more of your machines. Agents and executors run there.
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
              <FieldLabel note={!name && !hasRemotes ? "Defaults to the folder name" : undefined}>
                Project name
              </FieldLabel>
              <div className="focus-within:border-ring focus-within:ring-ring/40 flex h-[34px] items-center overflow-hidden rounded-lg border bg-card px-3 transition-[color,box-shadow] focus-within:ring-[3px]">
                <input
                  aria-label="Project name"
                  className="min-w-0 flex-1 bg-transparent text-[12.5px] outline-none placeholder:text-muted-foreground/70"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="my-project"
                />
              </div>
            </div>

            {/* Machines */}
            <div className="flex min-w-0 flex-col gap-1.5">
              <FieldLabel
                note={
                  hasRemotes
                    ? `${pendingRemotes.length} added`
                    : "At least one required"
                }
              >
                Machines
              </FieldLabel>

              {hasRemotes && (
                <div className="grid gap-2">
                  {pendingRemotes.map((remote, index) => (
                    <div
                      key={`${remote.serverId}-${remote.remotePath}`}
                      className="flex min-w-0 items-center gap-2.5 rounded-lg border bg-card px-2.5 py-2"
                    >
                      <span className="grid size-6 shrink-0 place-items-center rounded-md border bg-secondary text-muted-foreground">
                        <Server className="size-3.5" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex min-w-0 items-center gap-2 text-[12.5px] font-medium">
                          <span className="truncate">{remote.serverName}</span>
                          {index === 0 && pendingRemotes.length > 1 && <Tag>Primary</Tag>}
                        </span>
                        <span className="mt-0.5 block truncate font-mono text-[10.5px] text-muted-foreground">
                          {remote.remotePath}
                        </span>
                      </span>
                      <button
                        type="button"
                        aria-label={`Remove ${remote.serverName}`}
                        onClick={() => handleRemoveRemote(index)}
                        className="grid size-6 shrink-0 place-items-center rounded-md border border-transparent text-muted-foreground/70 transition-colors hover:border-border hover:bg-muted hover:text-destructive"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {addRemoteStep === "closed" && (
                <button
                  type="button"
                  onClick={handleOpenAddRemote}
                  className="flex h-[34px] items-center justify-center gap-1.5 rounded-lg border border-dashed text-[12px] text-muted-foreground transition-colors hover:border-solid hover:bg-muted hover:text-foreground"
                >
                  <Plus className="size-3.5" />
                  {hasRemotes ? "Add another machine" : "Add machine"}
                </button>
              )}

              {addRemoteStep === "pick-server" && (
                <div className="overflow-hidden rounded-lg border bg-card">
                  <PanelHeader title="Choose a machine" onClose={resetAddRemoteFlow} />
                  <div className="grid gap-1 p-1.5" role="list">
                    {serversLoading ? (
                      <p role="status" className="flex items-center gap-2 px-2 py-2 text-[11.5px] text-muted-foreground">
                        <Loader2 className="size-3 animate-spin" />
                        Loading machines…
                      </p>
                    ) : existingServers.length === 0 ? (
                      <p className="px-2 py-2 text-[11.5px] text-muted-foreground">No machines yet.</p>
                    ) : (
                      existingServers.map((server) => {
                        const online = server.status === "online";
                        return (
                          <button
                            key={server.id}
                            type="button"
                            role="listitem"
                            onClick={() => handleSelectExistingServer(server)}
                            className="group flex min-w-0 items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-muted"
                          >
                            <span className="grid size-6 shrink-0 place-items-center rounded-md border bg-secondary text-muted-foreground">
                              <Server className="size-3.5" />
                            </span>
                            <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium">{server.name}</span>
                            <span className="flex shrink-0 items-center gap-1.5 font-mono text-[10.5px] text-muted-foreground">
                              <span
                                className={cn(
                                  "size-1.5 rounded-full",
                                  online ? "bg-emerald-500" : "bg-muted-foreground/40",
                                )}
                              />
                              {online ? "Connected" : "Offline"}
                            </span>
                            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/50 group-hover:text-foreground" />
                          </button>
                        );
                      })
                    )}
                  </div>
                  <p className="flex items-start gap-1.5 border-t bg-secondary px-2.5 py-2 text-[11px] text-muted-foreground">
                    <Info className="mt-px size-3 shrink-0 text-muted-foreground/70" />
                    <span>
                      Add new machines in Settings → Remote Servers, then connect them with a connect token.
                    </span>
                  </p>
                </div>
              )}

              {addRemoteStep === "pick-path" && selectedServer && (
                <div className="overflow-hidden rounded-lg border bg-card">
                  <PanelHeader
                    title={
                      <>
                        Choose a folder on <span className="text-foreground">{selectedServer.name}</span>
                      </>
                    }
                    onBack={() => setAddRemoteStep("pick-server")}
                    onClose={resetAddRemoteFlow}
                  />
                  <div className="p-1.5">
                    <RemoteDirectoryBrowser
                      serverId={selectedServer.id}
                      onSelect={handleRemotePathSelect}
                      selectedPath={selectedRemotePath}
                    />
                  </div>
                  <div className="flex min-w-0 items-center gap-2 border-t bg-secondary px-2.5 py-2">
                    <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-muted-foreground">
                      {selectedRemotePath || "Select a folder"}
                    </span>
                    <Button
                      size="sm"
                      className="h-7 gap-1 text-xs"
                      onClick={handleConfirmAddRemote}
                      disabled={!selectedRemotePath}
                    >
                      <Check className="size-3" />
                      Add
                    </Button>
                  </div>
                </div>
              )}
            </div>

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
              {pendingRemotes.length > 1
                ? `${pendingRemotes[0].serverName} is primary`
                : "More machines can be added later"}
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

/** Title bar of the inline add-machine panels. */
function PanelHeader({
  title, onBack, onClose,
}: {
  title: ReactNode;
  onBack?: () => void;
  onClose: () => void;
}) {
  const iconButton =
    "grid size-6 shrink-0 place-items-center rounded-md border border-transparent text-muted-foreground/70 transition-colors hover:border-border hover:bg-muted hover:text-foreground";
  return (
    <div className="flex min-w-0 items-center gap-1.5 border-b bg-secondary px-1.5 py-1.5">
      {onBack && (
        <button type="button" aria-label="Back" onClick={onBack} className={iconButton}>
          <ChevronLeft className="size-3.5" />
        </button>
      )}
      <span className={cn("min-w-0 flex-1 truncate text-[11.5px] text-muted-foreground", !onBack && "pl-1")}>
        {title}
      </span>
      <button type="button" aria-label="Cancel adding machine" onClick={onClose} className={iconButton}>
        <X className="size-3.5" />
      </button>
    </div>
  );
}
