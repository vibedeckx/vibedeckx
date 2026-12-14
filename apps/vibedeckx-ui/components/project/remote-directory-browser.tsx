"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Folder, FolderPlus, ChevronRight, CornerLeftUp, Loader2 } from "lucide-react";
import { Hint } from "@/components/ui/hint";
import { api, type RemoteBrowseItem } from "@/lib/api";

interface RemoteDirectoryBrowserProps {
  serverId: string;
  onSelect: (path: string) => void;
  selectedPath?: string;
  /** Directory to open first (default "/"), e.g. the selected folder's parent when re-expanding. */
  initialPath?: string;
}

export function RemoteDirectoryBrowser({
  serverId,
  onSelect,
  selectedPath,
  initialPath = "/",
}: RemoteDirectoryBrowserProps) {
  const [currentPath, setCurrentPath] = useState(initialPath);
  const [items, setItems] = useState<RemoteBrowseItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [createError, setCreateError] = useState("");
  const [createBusy, setCreateBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const createBusyRef = useRef(false);

  const refresh = useCallback(async () => {
    if (!serverId) {
      setItems([]);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const result = await api.browseRemoteServerDirectory(serverId, currentPath);
      setItems(result.items ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load directory");
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, [serverId, currentPath]);

  useEffect(() => {
    void refresh();
    // Cancel any in-progress create when the directory changes.
    setCreating(false);
    setNewName("");
    setCreateError("");
  }, [refresh]);

  // Focus + select the input when the create row appears.
  useEffect(() => {
    if (creating) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [creating]);

  const handleNavigate = (path: string) => {
    setCurrentPath(path);
  };

  const handleGoUp = () => {
    const parentPath = currentPath.split("/").slice(0, -1).join("/") || "/";
    setCurrentPath(parentPath);
  };

  const handleSelect = (item: RemoteBrowseItem) => {
    onSelect(item.path);
  };

  const startCreate = () => {
    setCreateError("");
    setNewName("New Folder");
    setCreating(true);
  };

  const cancelCreate = () => {
    setCreating(false);
    setNewName("");
    setCreateError("");
  };

  const commitCreate = async () => {
    if (createBusyRef.current) return;
    const name = newName.trim();
    if (!name) {
      cancelCreate();
      return;
    }
    createBusyRef.current = true;
    setCreateBusy(true);
    setCreateError("");
    try {
      const item = await api.createRemoteServerDirectory(serverId, currentPath, name);
      setCreating(false);
      setNewName("");
      await refresh();
      onSelect(item.path);
    } catch (e) {
      setCreateError(e instanceof Error ? e.message : "Failed to create folder");
    } finally {
      createBusyRef.current = false;
      setCreateBusy(false);
    }
  };

  if (!serverId) {
    return (
      <div className="text-sm text-muted-foreground p-4 text-center border rounded-md">
        Select a remote server to browse directories
      </div>
    );
  }

  return (
    <div className="overflow-hidden rounded-lg border bg-card">
      <div className="flex items-center gap-1 border-b bg-secondary px-1 py-1">
        <Hint label="Parent folder" side="right">
          <Button
            variant="ghost"
            size="sm"
            aria-label="Parent folder"
            onClick={handleGoUp}
            disabled={currentPath === "/" || loading}
          >
            <CornerLeftUp className="h-4 w-4" />
          </Button>
        </Hint>
        <span className="flex-1 truncate font-mono text-[11px] text-muted-foreground">{currentPath}</span>
        <Hint label="New folder">
          <Button
            variant="ghost"
            size="sm"
            aria-label="New folder"
            onClick={startCreate}
            disabled={loading || creating}
          >
            <FolderPlus className="h-4 w-4" />
          </Button>
        </Hint>
      </div>

      {loading ? (
        <div className="flex items-center justify-center h-[200px]">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      ) : error ? (
        <div className="p-4 text-sm text-red-500 h-[200px] overflow-y-auto">{error}</div>
      ) : (
        <ScrollArea className="h-[200px]">
          <div className="p-1">
            {creating && (
              <div className="flex flex-col gap-1 p-2">
                <div className="flex items-center gap-2">
                  <Folder className="h-4 w-4 text-muted-foreground shrink-0" />
                  <input
                    ref={inputRef}
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void commitCreate();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        cancelCreate();
                      }
                    }}
                    onBlur={() => {
                      // Blur confirms, unless a request is already running.
                      if (!createBusy) void commitCreate();
                    }}
                    disabled={createBusy}
                    className="flex-1 bg-background border rounded px-1.5 py-0.5 text-sm outline-none focus:ring-1 focus:ring-ring"
                  />
                  {createBusy && (
                    <Loader2 className="h-4 w-4 animate-spin text-muted-foreground shrink-0" />
                  )}
                </div>
                {createError && (
                  <span className="text-xs text-red-500 pl-6">{createError}</span>
                )}
              </div>
            )}
            {items.length === 0 && !creating ? (
              <div className="p-4 text-sm text-muted-foreground text-center">
                No directories found
              </div>
            ) : (
              <div className="flex flex-col gap-0.5">
                {items.map((item) => (
                  <div
                    key={item.path}
                    className={`flex items-stretch rounded-md pr-0.5 transition-colors ${
                      selectedPath === item.path
                        // Inset ring: drawn inside the row so it never
                        // overlaps the neighbouring row's hover background.
                        ? "bg-accent text-accent-foreground ring-1 ring-inset ring-primary/40"
                        : "hover:bg-muted"
                    }`}
                  >
                    {/* Fills the row's full height and width, so a click
                        anywhere except the open arrow selects the folder. */}
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-2 text-left"
                      onClick={() => handleSelect(item)}
                      onDoubleClick={() => handleNavigate(item.path)}
                    >
                      <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate text-[12.5px]">{item.name}</span>
                    </button>
                    <Button
                      variant="ghost"
                      size="sm"
                      // The row already highlights on hover/selection; a
                      // second rounded hover box on the arrow is just noise.
                      className="self-center hover:bg-transparent dark:hover:bg-transparent"
                      aria-label={`Open ${item.name}`}
                      onClick={() => handleNavigate(item.path)}
                      title="Open folder"
                    >
                      <ChevronRight className="h-4 w-4" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </ScrollArea>
      )}
    </div>
  );
}
