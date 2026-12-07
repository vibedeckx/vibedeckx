"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { api, type TerminalSession } from "@/lib/api";
import { STREAM_RECONNECTED_EVENT, useGlobalEventStream } from "@/hooks/global-event-stream";

export interface UseTerminalsResult {
  terminals: TerminalSession[];
  activeTerminalId: string | null;
  /** Opens a shell on `remoteServerId`, or on the project's primary machine. */
  createTerminal: (remoteServerId?: string) => Promise<void>;
  closeTerminal: (id: string) => Promise<void>;
  setActiveTerminal: (id: string) => void;
  removeTerminal: (id: string) => void;
}

const NO_TERMINALS: TerminalSession[] = [];

export function useTerminals(
  projectId: string | null,
  branch?: string | null
): UseTerminalsResult {
  const [terminals, setTerminals] = useState<TerminalSession[]>([]);
  const [activeTerminalId, setActiveTerminalId] = useState<string | null>(null);

  // Terminals belong to one (project, workspace). Opening a shell from a failed
  // delete switches the workspace and creates the terminal in the same commit,
  // so the create runs *while* that workspace's list is still in flight — and
  // the two answers have to be combined rather than one overwriting the other:
  // the list alone was taken before the new shell existed, and the create alone
  // leaves the previous workspace's shells on screen.
  const scope = `${projectId ?? ""}::${branch ?? ""}`;
  const scopeRef = useRef(scope);
  // Terminals created for this scope since its list was asked for.
  const createdWhileLoadingRef = useRef<TerminalSession[]>([]);
  // The scope whose list `terminals` holds. Until the new scope's list lands,
  // the hook reports nothing rather than the previous workspace's shells —
  // the effect below only runs after paint, too late to clear them in time.
  const [loadedScope, setLoadedScope] = useState<string | null>(null);
  const loadedScopeRef = useRef<string | null>(null);

  // Fetch existing terminals when projectId or branch changes
  useEffect(() => {
    scopeRef.current = scope;
    createdWhileLoadingRef.current = [];
    if (!projectId) {
      setTerminals([]);
      setActiveTerminalId(null);
      return;
    }

    api.getTerminals(projectId, branch).then((list) => {
      // A later workspace already owns the panel; this list is not its own.
      if (scopeRef.current !== scope) return;
      const created = createdWhileLoadingRef.current;
      createdWhileLoadingRef.current = [];
      const merged = created.length === 0
        ? list
        : [...list.filter((existing) => !created.some((one) => one.id === existing.id)), ...created];
      setTerminals(merged);
      loadedScopeRef.current = scope;
      setLoadedScope(scope);
      setActiveTerminalId(created.length > 0
        ? created[created.length - 1].id
        : (merged.length > 0 ? merged[0].id : null));
    });
  }, [projectId, branch, scope]);

  // Add a shell opened for this scope — by this tab, or elsewhere (Main
  // Chat's openTerminal). Both announce it, so it may arrive twice.
  const adopt = useCallback((terminal: TerminalSession, requestedFor: string) => {
    if (!createdWhileLoadingRef.current.some((one) => one.id === terminal.id)) {
      createdWhileLoadingRef.current = [...createdWhileLoadingRef.current, terminal];
    }
    // Shown at once even if this workspace's list is still in flight — but
    // then on its own, not appended to the previous workspace's shells.
    const created = createdWhileLoadingRef.current;
    const listLoaded = loadedScopeRef.current === requestedFor;
    setTerminals((prev) => (listLoaded
      ? (prev.some((one) => one.id === terminal.id) ? prev : [...prev, terminal])
      : created));
    loadedScopeRef.current = requestedFor;
    setLoadedScope(requestedFor);
  }, []);

  // A shell opened elsewhere for this workspace joins the tabs without taking
  // focus from the one in use; with none open it becomes the active one.
  const terminalsRef = useRef(terminals);
  useEffect(() => { terminalsRef.current = terminals; });
  // Shells closed or exited in this tab. Ids are never reused, and the list
  // can still name one (asked before the close, or an exited shell the hub
  // has not dropped yet): a re-list must not bring it back.
  const goneRef = useRef(new Set<string>());

  useGlobalEventStream((evt) => {
    // The stream keeps no backlog: shells opened (or gone) while it was down
    // were never announced. Re-list this workspace, keeping the active shell
    // if it still exists and any shell added while the list was in flight.
    if (evt.type === STREAM_RECONNECTED_EVENT) {
      if (!projectId) return;
      const requestedFor = scopeRef.current;
      const known = new Set(terminalsRef.current.map((one) => one.id));
      api.getTerminals(projectId, branch).then((listed) => {
        if (scopeRef.current !== requestedFor) return;
        const list = listed.filter((one) => !goneRef.current.has(one.id));
        setTerminals((prev) => [
          ...list,
          ...prev.filter((one) => !known.has(one.id) && !list.some((listed) => listed.id === one.id)),
        ]);
        loadedScopeRef.current = requestedFor;
        setLoadedScope(requestedFor);
        setActiveTerminalId((active) =>
          active !== null && (list.some((one) => one.id === active) || !known.has(active))
            ? active
            : (list[0]?.id ?? null));
      }).catch(() => { /* the next reconnect or workspace switch lists again */ });
      return;
    }
    if (evt.type !== "terminal:opened" || !projectId || evt.projectId !== projectId) return;
    if (((evt.branch as string | null | undefined) ?? null) !== (branch ?? null)) return;
    const opened = evt.terminal as { id?: unknown; name?: unknown; cwd?: unknown } | undefined;
    if (!opened || typeof opened.id !== "string") return;
    const terminal: TerminalSession = {
      id: opened.id,
      projectId,
      name: typeof opened.name === "string" ? opened.name : opened.id,
      cwd: typeof opened.cwd === "string" ? opened.cwd : "",
      branch: branch ?? null,
    };
    adopt(terminal, scopeRef.current);
    setActiveTerminalId((active) => active ?? terminal.id);
  });

  const createTerminal = useCallback(async (remoteServerId?: string) => {
    if (!projectId) return;
    const requestedFor = scopeRef.current;
    try {
      const terminal = await api.createTerminal(projectId, branch, remoteServerId);
      // The user moved on while it was starting: it belongs to a workspace that
      // is no longer on screen, and must not be shown under this one.
      if (scopeRef.current !== requestedFor) return;
      adopt(terminal, requestedFor);
      setActiveTerminalId(terminal.id);
    } catch (error) {
      console.error("[useTerminals] Failed to create terminal:", error);
    }
  }, [projectId, branch, adopt]);

  // A terminal that is gone must also leave the pending-creation buffer, or a
  // list that answers afterwards merges it back in — closed, exited, dead — and
  // makes it the active one.
  const forget = useCallback((id: string) => {
    createdWhileLoadingRef.current = createdWhileLoadingRef.current.filter((one) => one.id !== id);
    goneRef.current.add(id);
  }, []);

  const closeTerminal = useCallback(async (id: string) => {
    await api.closeTerminal(id);
    forget(id);
    setTerminals((prev) => {
      const next = prev.filter((t) => t.id !== id);
      setActiveTerminalId((prevActive) =>
        prevActive === id
          ? (next.length > 0 ? next[next.length - 1].id : null)
          : prevActive
      );
      return next;
    });
  }, [forget]);

  const setActiveTerminal = useCallback((id: string) => {
    setActiveTerminalId(id);
  }, []);

  // Remove a terminal from the list (called when shell exits on its own)
  const removeTerminal = useCallback((id: string) => {
    forget(id);
    setTerminals((prev) => {
      const next = prev.filter((t) => t.id !== id);
      setActiveTerminalId((prevActive) =>
        prevActive === id
          ? (next.length > 0 ? next[next.length - 1].id : null)
          : prevActive
      );
      return next;
    });
  }, [forget]);

  const loaded = projectId !== null && loadedScope === scope;

  return {
    terminals: loaded ? terminals : NO_TERMINALS,
    activeTerminalId: loaded ? activeTerminalId : null,
    createTerminal,
    closeTerminal,
    setActiveTerminal,
    removeTerminal,
  };
}
