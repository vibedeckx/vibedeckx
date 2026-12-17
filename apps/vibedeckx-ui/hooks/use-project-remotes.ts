"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { Cloud, CloudOff } from "lucide-react";
import { api, type ProjectRemote } from "@/lib/api";
import { STREAM_RECONNECTED_EVENT, useGlobalEventStream } from "@/hooks/global-event-stream";

interface UseProjectRemotesOptions {
  // When true, also fetch remote server connection status so the cloud icon
  // reflects whether each remote is currently connected. Status is refreshed
  // on `remote-server:status` SSE events (worker connect/disconnect), on window
  // focus, and on a slow backstop poll.
  withStatus?: boolean;
}

// Backstop only: the live signal is the `remote-server:status` event. Catches a
// missed SSE frame (zombie stream, reconnect gap) without the 15s-per-tab churn
// the old poll produced — every workspace panel shares one provider instance,
// but every open tab is its own poller against the hub.
const STATUS_BACKSTOP_MS = 60_000;

// Retry schedule for a failed `/remotes` fetch. Without it a single network
// blip on load left the project with no machines — and the agent/executor
// machine toggles hidden — until a page reload, since nothing else re-reads
// the links.
const LINKS_RETRY_BASE_MS = 2_000;
const LINKS_RETRY_MAX_MS = 30_000;

export function useProjectRemotes(
  projectId: string | undefined,
  options?: UseProjectRemotesOptions,
) {
  const withStatus = options?.withStatus ?? false;
  const [remotes, setRemotes] = useState<ProjectRemote[]>([]);
  const [loading, setLoading] = useState(false);
  // Project whose links have completed at least one fetch (success or failure).
  // `loading` alone can't tell "not started yet" from "finished": consumers that
  // derive a target from the links (diff panel) must not fire requests on the
  // empty pre-fetch list.
  const [loadedProjectId, setLoadedProjectId] = useState<string | null>(null);
  const loaded = projectId === undefined ? true : loadedProjectId === projectId;

  // Project switch: drop the previous project's links during render so they
  // are never shown (or used to derive a target) as the new project's — even
  // if the new project's fetch fails and leaves nothing to replace them with.
  const [seenProjectId, setSeenProjectId] = useState(projectId);
  if (projectId !== seenProjectId) {
    setSeenProjectId(projectId);
    setRemotes([]);
    // Also forget that any project finished loading: switching A→B→A while B
    // is still in flight would otherwise pair the cleared list with A's old
    // `loaded=true`, and consumers would fetch against an empty link list.
    setLoadedProjectId(null);
  }

  // Project epoch: bumped on project switch / unmount; a response from an
  // older epoch never lands. Without this a slow project-A response arriving
  // after project-B's would overwrite B's links with A's and set
  // loadedProjectId back to A — leaving B `loaded=false` for good, which would
  // gate the diff panel shut (nothing else sets loadedProjectId).
  const epochRef = useRef(0);
  // Within one epoch, requests are numbered and a response lands unless a
  // newer one already has. Issuing a request must NOT invalidate those still
  // in flight: recovery triggers (focus, stream reconnect, backstop) fire while
  // the links are missing, and if each one superseded the last, a network
  // slower than the trigger rate would never show a list at all.
  const requestSeqRef = useRef(0);
  const appliedSeqRef = useRef(0);

  // True until the current project's links have been fetched successfully —
  // while the first request is still in flight or after it failed. Status
  // refreshes merge into the existing list, so they cannot recover from this;
  // the recovery triggers below escalate to a full refresh instead. A
  // successful empty answer is real data and clears it.
  const linksMissingRef = useRef(true);
  // The project this hook instance is currently serving; null once unmounted.
  // A `refresh` captured earlier (e.g. awaited by a settings action that
  // finishes after the user navigated away) must not start a retry chain for a
  // project nobody is showing.
  const activeProjectRef = useRef<string | undefined | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryAttemptRef = useRef(0);
  const clearRetry = useCallback(() => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const applyStatus = useCallback(
    (data: ProjectRemote[], servers: { id: string; status?: ProjectRemote["status"] }[]) => {
      const byId = new Map(servers.map((s) => [s.id, s]));
      return data.map((r) => {
        const server = byId.get(r.remote_server_id);
        return server ? { ...r, status: server.status } : r;
      });
    },
    [],
  );

  // Full refresh: project→remote links (rarely change) plus, when requested,
  // their connection status. Links are published as soon as they arrive;
  // status is merged in afterwards and may fail or hang without holding them.
  const refresh = useCallback((): Promise<void> => {
    // Local so the backoff retry can re-enter it (the hook-level `refresh`
    // cannot reference itself).
    const run = async (): Promise<void> => {
      if (activeProjectRef.current !== projectId) return; // stale callback
      const epoch = epochRef.current;
      const seq = ++requestSeqRef.current;
      clearRetry();
      if (!projectId) {
        linksMissingRef.current = false;
        setRemotes([]);
        return;
      }
      setLoading(true);
      let data: ProjectRemote[];
      try {
        data = await api.getProjectRemotes(projectId);
      } catch (err) {
        // Stale project, or a newer request is in charge (it retries itself).
        if (epoch !== epochRef.current || seq !== requestSeqRef.current) return;
        console.error("Failed to fetch project remotes:", err);
        linksMissingRef.current = true;
        setLoading(false);
        setLoadedProjectId(projectId);
        const delay = Math.min(
          LINKS_RETRY_BASE_MS * 2 ** retryAttemptRef.current,
          LINKS_RETRY_MAX_MS,
        );
        retryAttemptRef.current += 1;
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = null;
          void run();
        }, delay);
        return;
      }
      if (epoch !== epochRef.current || seq < appliedSeqRef.current) return;
      appliedSeqRef.current = seq;
      linksMissingRef.current = false;
      retryAttemptRef.current = 0;
      clearRetry(); // an older request may succeed after the newest one failed
      // Carry over the last known status per machine so a re-read does not
      // flash every cloud icon to "offline" while status is re-fetched.
      setRemotes((prev) => {
        const known = new Map(prev.map((r) => [r.remote_server_id, r.status]));
        return data.map((r) =>
          known.has(r.remote_server_id) ? { ...r, status: known.get(r.remote_server_id) } : r,
        );
      });
      setLoading(false);
      setLoadedProjectId(projectId);

      if (!withStatus) return;
      try {
        const servers = await api.getRemoteServers();
        if (epoch !== epochRef.current) return;
        setRemotes((prev) => applyStatus(prev, servers));
      } catch (err) {
        console.error("Failed to fetch remote server status:", err);
      }
    };
    return run();
  }, [projectId, withStatus, applyStatus, clearRetry]);

  // Status-only refresh: one `/api/remote-servers` call merged into the
  // already-loaded links (functional update — merges into whatever list is
  // current when it lands). `/remotes` is project config and is not re-read.
  const refreshStatus = useCallback(async () => {
    if (!projectId || !withStatus) return;
    try {
      const servers = await api.getRemoteServers();
      setRemotes((prev) => applyStatus(prev, servers));
    } catch (err) {
      console.error("Failed to refresh remote server status:", err);
    }
  }, [projectId, withStatus, applyStatus]);

  const invalidate = useCallback(() => {
    epochRef.current++;
    clearRetry();
  }, [clearRetry]);

  // Shared by every "things may have changed" trigger: re-read the links if we
  // still have none, otherwise just refresh status.
  const recover = useCallback(() => {
    if (linksMissingRef.current) void refresh();
    else void refreshStatus();
  }, [refresh, refreshStatus]);

  useEffect(() => {
    activeProjectRef.current = projectId;
    linksMissingRef.current = true;
    retryAttemptRef.current = 0;
    void refresh();
    return () => {
      // Project switch / unmount: stale callbacks become no-ops, a pending
      // retry is dropped, and an in-flight response is ignored when it lands.
      activeProjectRef.current = null;
      invalidate();
    };
  }, [projectId, refresh, invalidate]);

  useGlobalEventStream((evt) => {
    // Live signal: the hub emits one event per linked project when a worker
    // connects or disconnects (after the row's status is updated).
    if (
      withStatus &&
      evt.type === "remote-server:status" &&
      projectId !== undefined &&
      evt.projectId === projectId
    ) {
      recover();
    }
    // The browser's event stream came back after a drop — the network is
    // likely usable again and status events may have been missed.
    if (evt.type === STREAM_RECONNECTED_EVENT && projectId !== undefined) {
      recover();
    }
  });

  // Focus + backstop keep status honest when an event was missed.
  useEffect(() => {
    if (!withStatus || !projectId) return;
    const interval = setInterval(recover, STATUS_BACKSTOP_MS);
    window.addEventListener("focus", recover);
    return () => {
      clearInterval(interval);
      window.removeEventListener("focus", recover);
    };
  }, [withStatus, projectId, recover]);

  return { remotes, loading, loaded, refresh };
}

// Cloud icon for a remote target: a slashed cloud when the remote is known to be
// disconnected (remotes connect via reverse-connect and track a live status).
export function remoteConnectionIcon(remote: ProjectRemote) {
  return remote.status !== "online" ? CloudOff : Cloud;
}
