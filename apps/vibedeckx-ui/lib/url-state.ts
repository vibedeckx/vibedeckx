import type { ActiveView } from "@/components/layout";

const VALID_TABS = new Set<ActiveView>(["workspace", "tasks", "schedules", "remote-servers", "settings", "project-info", "project-chat"]);
const DEFAULT_TAB: ActiveView = "tasks";

function isSafeThreadId(value: string): boolean {
  return value.length > 0
    && value.trim() === value
    && !/[\u0000-\u001f\u007f/\\]/.test(value);
}

export interface UrlState {
  projectId: string | null;
  tab: ActiveView;
  branch: string | null;
  threadId: string | null;
}

/** The Machines page keeps its original view id; only its URL was renamed. */
const MACHINES_PATH = "machines";

/**
 * Parse current URL into app state.
 * Supports: /, /p/:id, /p/:id/:tab, plus ?branch= query param.
 * Also detects legacy ?project= query params.
 */
export function parseUrlState(): UrlState {
  const pathname = typeof window !== "undefined" ? window.location.pathname : "/";
  const search = typeof window !== "undefined" ? window.location.search : "";
  const params = new URLSearchParams(search);

  // Legacy query-param format: ?project=uuid&tab=workspace&branch=main
  const legacyProject = params.get("project");
  if (legacyProject) {
    const legacyTab = params.get("tab");
    return {
      projectId: legacyProject,
      tab: legacyTab && VALID_TABS.has(legacyTab as ActiveView)
        ? (legacyTab as ActiveView)
        : DEFAULT_TAB,
      branch: params.get("branch"),
      threadId: null,
    };
  }

  // New path format: /p/:projectId/:tab?branch=...
  const segments = pathname.split("/").filter(Boolean);

  // Project-independent views: /machines (formerly /remote-servers, still
  // accepted for old links), /settings
  if (segments.length === 1 && segments[0] === MACHINES_PATH) {
    return { projectId: null, tab: "remote-servers", branch: null, threadId: null };
  }
  if (segments.length === 1 && VALID_TABS.has(segments[0] as ActiveView)) {
    const viewTab = segments[0] as ActiveView;
    if (viewTab === "remote-servers" || viewTab === "settings") {
      return { projectId: null, tab: viewTab, branch: null, threadId: null };
    }
  }

  let projectId: string | null = null;
  let tab: ActiveView = DEFAULT_TAB;
  let threadId: string | null = null;

  if (segments[0] === "p" && segments[1]) {
    projectId = segments[1];
    const maybeTab = segments[2];
    if (maybeTab === "chat" && segments.length === 4 && segments[3]) {
      try {
        const decoded = decodeURIComponent(segments[3]);
        if (isSafeThreadId(decoded)) {
          threadId = decoded;
          tab = "project-chat";
        } else {
          tab = "project-info";
        }
      } catch {
        tab = "project-info";
        threadId = null;
      }
    } else if (maybeTab === "chat") {
      tab = "project-info";
    } else if (maybeTab && VALID_TABS.has(maybeTab as ActiveView) && maybeTab !== "project-chat") {
      tab = maybeTab as ActiveView;
    }
  }

  return { projectId, tab, branch: params.get("branch"), threadId };
}

/**
 * Build a URL string from app state.
 * Returns paths like: /, /p/uuid/tasks, /p/uuid/workspace, /p/uuid/files?branch=main
 */
export function buildUrl(state: { projectId?: string | null; tab?: ActiveView; branch?: string | null; threadId?: string | null }): string {
  const { projectId, tab, branch, threadId } = state;

  // Project-independent views always get clean URLs
  if (tab === "remote-servers") return `/${MACHINES_PATH}`;
  if (tab === "settings") return "/settings";

  if (!projectId) {
    return "/";
  }

  if (tab === "project-chat") {
    return threadId && isSafeThreadId(threadId)
      ? `/p/${projectId}/chat/${encodeURIComponent(threadId)}`
      : `/p/${projectId}/project-info`;
  }

  // Always emit the tab segment (including the default `tasks` tab) so the
  // tab's position in the path is fixed. Old `/p/:id` links without a tab
  // segment still resolve via parseUrlState's fallback to DEFAULT_TAB.
  let path = `/p/${projectId}/${tab ?? DEFAULT_TAB}`;

  if (branch) {
    path += `?branch=${encodeURIComponent(branch)}`;
  }

  return path;
}
