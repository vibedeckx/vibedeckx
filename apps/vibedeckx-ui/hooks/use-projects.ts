"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { api, type Project } from "@/lib/api";
import { STREAM_RECONNECTED_EVENT, useGlobalEventStream } from "@/hooks/global-event-stream";

export function useProjects(initialProjectId?: string | null) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [currentProject, setCurrentProject] = useState<Project | null>(null);
  const [loading, setLoading] = useState(true);
  // The last GET /api/projects failed (network blip, token mint stall, 5xx).
  // An empty list after a failure says nothing about whether the route's
  // project exists, so it must not read as "not found".
  const [loadError, setLoadError] = useState(false);
  const fetchingRef = useRef(false);
  // The selected project was deleted on another tab/machine (see syncProjects).
  const [currentRemoved, setCurrentRemoved] = useState(false);
  const currentRemovedRef = useRef(false);
  // GET /api/projects ordering across the initial load, its retry and the
  // background sync: requests are numbered when issued and a response older
  // than one already applied is dropped instead of overwriting newer data.
  const requestSeqRef = useRef(0);
  const appliedSeqRef = useRef(0);
  const [restoredRouteProjectId, setRestoredRouteProjectId] = useState(initialProjectId);
  const currentProjectRef = useRef(currentProject);
  const initialProjectIdRef = useRef(initialProjectId);
  currentProjectRef.current = currentProject;
  initialProjectIdRef.current = initialProjectId;
  const routeProjectChanged = restoredRouteProjectId !== initialProjectId;
  const routeProjectPending = loading || routeProjectChanged;
  const routeProjectMissing = !routeProjectPending && (initialProjectId
    ? !projects.some((project) => project.id === initialProjectId)
    : projects.length === 0);
  // "Not found" describes the page only while nothing is selected: once the
  // user picks another valid project the stale route id must stop blocking it.
  // `currentRemoved` covers the selection vanishing under a route id that
  // still resolves (the URL hook's id lags project switches made in-page).
  const routeProjectNotFound = !routeProjectPending && !loadError && !currentProject
    && ((routeProjectMissing && Boolean(initialProjectId)) || currentRemoved);
  const routeProjectLoadFailed = routeProjectMissing && loadError;

  const fetchProjects = useCallback(async () => {
    fetchingRef.current = true;
    setLoading(true);
    const seq = ++requestSeqRef.current;
    try {
      const data = await api.getProjects();
      // A background sync issued after this request already landed: its list
      // is newer, and it has done the selection too.
      if (seq < appliedSeqRef.current) return;
      appliedSeqRef.current = seq;
      setProjects(data);
      setLoadError(false);
      if (data.length > 0 && !currentProjectRef.current) {
        const preferred = initialProjectIdRef.current
          ? data.find((p) => p.id === initialProjectIdRef.current)
          : data[0];
        setCurrentProject(preferred ?? null);
      }
    } catch (error) {
      console.warn("[useProjects] failed to load projects", error);
      if (seq > appliedSeqRef.current) setLoadError(true);
    } finally {
      fetchingRef.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchProjects();
  }, [fetchProjects]);

  // After a failed load, try once more in place when the network comes back or
  // the tab becomes visible again (typically a laptop waking up). One attempt
  // per event — never a loop; the error page's Retry reloads the whole page.
  useEffect(() => {
    if (!loadError) return;
    const retry = () => {
      if (fetchingRef.current) return;
      if (document.visibilityState !== "visible") return;
      void fetchProjects();
    };
    window.addEventListener("online", retry);
    document.addEventListener("visibilitychange", retry);
    return () => {
      window.removeEventListener("online", retry);
      document.removeEventListener("visibilitychange", retry);
    };
  }, [loadError, fetchProjects]);

  useEffect(() => {
    if (!routeProjectChanged || loading) return;
    setRestoredRouteProjectId(initialProjectId);
    setCurrentProject(initialProjectId
      ? projects.find((project) => project.id === initialProjectId) ?? null
      : projects[0] ?? null);
  }, [initialProjectId, loading, projects, routeProjectChanged]);

  const createProject = async (opts: {
    name: string;
    path?: string;
    remotePath?: string;
  }) => {
    const project = await api.createProject(opts);
    // The project:changed sync can land the row before this response does.
    setProjects((prev) => [project, ...prev.filter((p) => p.id !== project.id)]);
    setCurrentProject(project);
    return project;
  };

  const applyProject = useCallback((id: string, next: Project | ((prev: Project) => Project)) => {
    const resolve = (p: Project) => (typeof next === "function" ? next(p) : next);
    setProjects((prev) => prev.map((p) => (p.id === id ? resolve(p) : p)));
    setCurrentProject((prev) => (prev?.id === id ? resolve(prev) : prev));
  }, []);

  // One chain per project id for in-flight optimistic updates. `seq` marks the
  // latest request so an earlier response arriving late can't overwrite a newer
  // optimistic value; `baseline` is the last server-confirmed project, restored
  // if the chain's final request fails.
  const optimisticRef = useRef(new Map<string, { seq: number; baseline: Project }>());

  // Background re-sync of the list with the server: another tab or machine of
  // the same user created, edited or deleted a project (project:changed), or
  // the event stream reconnected and may have missed such a change (laptop
  // sleep). Unlike fetchProjects it never raises `loading` — that would blank
  // the page as "route pending" — and a failure just keeps the current list.
  // Calls made while one is in flight share it and trigger one trailing
  // refetch, so the resolved list is never older than the call.
  const syncRef = useRef<{ promise: Promise<Project[] | null>; rerun: boolean } | null>(null);
  const syncProjects = useCallback((): Promise<Project[] | null> => {
    const active = syncRef.current;
    if (active) {
      active.rerun = true;
      return active.promise;
    }
    const state = { rerun: false, promise: Promise.resolve<Project[] | null>(null) };
    state.promise = (async () => {
      try {
        // A failed read must not swallow a sync requested while it was in
        // flight (the stream reconnecting, a notification click): that
        // request is typically the one made after the network came back.
        let data: Project[] | null;
        let seq: number;
        do {
          state.rerun = false;
          seq = ++requestSeqRef.current;
          try {
            data = await api.getProjects();
          } catch (error) {
            console.warn("[useProjects] failed to sync projects", error);
            data = null;
          }
        } while (state.rerun);
        if (!data) return null;
        const list = data;
        if (seq < appliedSeqRef.current) return list;
        appliedSeqRef.current = seq;
        // A project with an optimistic toggle in flight keeps its local value
        // (the server row may predate the newest toggle); the fresh row becomes
        // what a failed toggle rolls back to.
        const optimistic = optimisticRef.current;
        for (const fresh of list) {
          const chain = optimistic.get(fresh.id);
          if (chain) chain.baseline = fresh;
        }
        setProjects((prev) => list.map((fresh) => (
          optimistic.has(fresh.id) ? prev.find((p) => p.id === fresh.id) ?? fresh : fresh
        )));
        setLoadError(false);
        const selected = currentProjectRef.current;
        if (selected && !list.some((p) => p.id === selected.id)) {
          // Deleted elsewhere: drop it so the page reads as "not found"
          // instead of one that keeps querying a project that is gone.
          currentRemovedRef.current = true;
          setCurrentRemoved(true);
        }
        setCurrentProject((prev) => {
          if (!prev) {
            // Only the project the URL names is selected from here. Nothing is
            // auto-picked for a page with no selection: project:changed fires
            // as soon as the row exists, before the create dialog has linked
            // its machines, and selecting it then would load an empty machine
            // list that nothing reloads.
            if (currentRemovedRef.current) return prev;
            const routeId = initialProjectIdRef.current;
            return (routeId && list.find((p) => p.id === routeId)) || null;
          }
          const fresh = list.find((p) => p.id === prev.id);
          if (!fresh) return null;
          if (optimistic.has(prev.id)) return prev;
          return JSON.stringify(fresh) === JSON.stringify(prev) ? prev : fresh;
        });
        return list;
      } finally {
        syncRef.current = null;
      }
    })();
    syncRef.current = state;
    return state.promise;
  }, []);

  useEffect(() => {
    if (!currentProject) return;
    currentRemovedRef.current = false;
    setCurrentRemoved(false);
  }, [currentProject]);

  useGlobalEventStream((data) => {
    const type = (data as { type?: string }).type;
    if (type === "project:changed" || type === STREAM_RECONNECTED_EVENT) void syncProjects();
  });

  const updateProject = async (id: string, opts: {
    name?: string;
    remotePath?: string | null;
    agentMode?: string;
    executorMode?: string;
  }) => {
    // Only the mode toggles are applied optimistically: they are pure
    // preferences the UI reads directly (executor target, agent target), so
    // waiting a PUT round trip just makes the toggle feel laggy. Name/path
    // edits go through dialogs with server-side validation and keep the
    // confirm-then-apply flow.
    const patch: Partial<Project> = {};
    if (opts.agentMode !== undefined) patch.agent_mode = opts.agentMode;
    if (opts.executorMode !== undefined) patch.executor_mode = opts.executorMode;
    const optimistic = Object.keys(patch).length > 0;

    let chain: { seq: number; baseline: Project } | undefined;
    if (optimistic) {
      const known = projects.find((p) => p.id === id) ?? currentProjectRef.current;
      chain = optimisticRef.current.get(id);
      if (!chain && known && known.id === id) {
        chain = { seq: 0, baseline: known };
        optimisticRef.current.set(id, chain);
      }
      if (chain) chain.seq += 1;
      applyProject(id, (p) => ({ ...p, ...patch }));
    }
    const mySeq = chain?.seq;
    const isLatest = () => !chain || chain.seq === mySeq;

    try {
      const updated = await api.updateProject(id, opts);
      if (isLatest()) {
        if (chain) optimisticRef.current.delete(id);
        applyProject(id, updated);
      }
      return updated;
    } catch (error) {
      if (chain && isLatest()) {
        optimisticRef.current.delete(id);
        applyProject(id, chain.baseline);
      }
      throw error;
    }
  };

  const deleteProject = async (id: string) => {
    await api.deleteProject(id);
    setProjects((prev) => prev.filter((p) => p.id !== id));
    if (currentProject?.id === id) {
      setCurrentProject(projects.find((p) => p.id !== id) ?? null);
    }
  };

  const addProject = (project: Project) => {
    setProjects((prev) => [project, ...prev.filter((p) => p.id !== project.id)]);
    setCurrentProject(project);
  };

  // The user left the "Project not found" page for the project list and there
  // is no project left to select — selecting one is what normally clears this.
  const dismissProjectRemoved = useCallback(() => {
    currentRemovedRef.current = false;
    setCurrentRemoved(false);
  }, []);

  const selectProject = (project: Project) => {
    setCurrentProject(project);
  };

  return {
    projects,
    currentProject: routeProjectChanged ? null : currentProject,
    routeProjectPending,
    routeProjectNotFound,
    routeProjectLoadFailed,
    loading,
    addProject,
    createProject,
    updateProject,
    deleteProject,
    selectProject,
    refresh: fetchProjects,
    syncProjects,
    dismissProjectRemoved,
  };
}
