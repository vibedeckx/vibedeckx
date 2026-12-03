import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { toast } from "sonner";
import { resolveSessionUrlAlias } from "@/lib/api";
import { parseUrlState } from "@/lib/url-state";
import { readSessionUrlParam, rememberSessionUrlAlias } from "@/lib/session-url-alias";

/**
 * The workspace selection is ONE atomic value: the branch on screen plus an
 * optionally pinned session (?session=). A session is scoped to its branch, so
 * every navigation states both fields together — workspace navigation pins
 * nothing (sessionId: null), a session jump pins its id.
 */
export interface WorkspaceSelection {
  branch: string | null;
  sessionId: string | null;
}

/**
 * A `?session=` alias awaiting server resolution, owned by the selection object
 * it was read into. Any navigation replaces that object, which retires the
 * lookup on the spot — a late answer can never land on a selection it wasn't
 * asked for (another project's root workspace looks identical by value).
 */
interface PendingAlias {
  projectId: string;
  alias: string;
  owner: WorkspaceSelection;
}

const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 15_000;

type Resolver = typeof resolveSessionUrlAlias;

function readFromLocation(projectId: string | null, branch: string | null): { selection: WorkspaceSelection; pending: PendingAlias | null } {
  const value = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("session");
  const read = readSessionUrlParam(projectId, value);
  const selection = { branch, sessionId: read.sessionId };
  return {
    selection,
    pending: read.pendingAlias && projectId ? { projectId, alias: read.pendingAlias, owner: selection } : null,
  };
}

/**
 * Workspace selection, seeded from (and kept in step with) the URL.
 *
 * `?session=` normally carries an 8-char alias (lib/session-url-alias). One
 * this browser produced translates synchronously from its cache; any other is
 * resolved through the server, and `aliasPending` stays true meanwhile so the
 * caller can suspend the conversation (a null session id would otherwise load
 * the branch's latest session in its place).
 *
 * - Found: the session is pinned and `aliasPending` drops in the same render
 *   (the agent hook resets once per (branch, sessionId) change, never on a
 *   suspension lift alone).
 * - Definitively not found (404/409): the workspace's default session opens.
 * - Request failed: the alias is kept, in the URL too, and retried with backoff
 *   until it resolves or the user navigates elsewhere.
 */
export function useWorkspaceSelection(
  urlProject: string | null,
  urlBranch: string | null,
  resolve: Resolver = resolveSessionUrlAlias,
): {
  selection: WorkspaceSelection;
  setSelection: Dispatch<SetStateAction<WorkspaceSelection>>;
  aliasPending: boolean;
  /** The alias being resolved while `aliasPending`, so the URL can keep showing it. */
  pendingAlias: string | null;
} {
  const [initial] = useState(() => readFromLocation(urlProject, urlBranch));
  const [selection, setSelection] = useState<WorkspaceSelection>(initial.selection);
  const [pending, setPending] = useState<PendingAlias | null>(initial.pending);

  // Derived, not stored: a navigation that replaces the selection retires the
  // lookup in the very render it lands — the suspension lifts at once, and the
  // request effect below (keyed on the live lookup only) cancels its request
  // and any retry timer. A retired `pending` just lingers until replaced.
  const activePending = pending !== null && pending.owner === selection ? pending : null;
  const aliasPending = activePending !== null;

  // Browser back/forward: apply the history entry's branch AND session.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPop = () => {
      const { projectId, branch } = parseUrlState();
      const next = readFromLocation(projectId, branch);
      setSelection(next.selection);
      setPending(next.pending);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const settle = useCallback((owner: WorkspaceSelection, sessionId: string | null) => {
    setSelection((prev) => (prev === owner ? { ...prev, sessionId } : prev));
    setPending((prev) => (prev?.owner === owner ? null : prev));
  }, []);

  useEffect(() => {
    if (!activePending) return;
    const { projectId, alias, owner } = activePending;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;

    const run = () => {
      resolve(projectId, alias)
        .then((resolved) => {
          if (cancelled) return;
          if (resolved) {
            rememberSessionUrlAlias(projectId, resolved.sessionId);
            settle(owner, resolved.sessionId);
          } else {
            toast.warning("That session link no longer points to a session");
            settle(owner, null);
          }
        })
        .catch((err) => {
          if (cancelled) return;
          console.error("[WorkspaceSelection] session alias resolve failed:", err);
          if (attempt === 0) toast.warning("Couldn't open the session link yet — retrying");
          const delay = Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_MAX_MS);
          attempt += 1;
          timer = setTimeout(run, delay);
        });
    };
    run();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [activePending, resolve, settle]);

  return { selection, setSelection, aliasPending, pendingAlias: activePending?.alias ?? null };
}
