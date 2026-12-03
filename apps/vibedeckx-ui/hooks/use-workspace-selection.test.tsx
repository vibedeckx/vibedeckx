// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/lib/api", () => ({ resolveSessionUrlAlias: vi.fn() }));
vi.mock("sonner", () => ({ toast: { warning: vi.fn() } }));

import { resolveSessionUrlAlias } from "@/lib/api";
import { rememberSessionUrlAlias, sessionUrlAlias } from "@/lib/session-url-alias";
import { useWorkspaceSelection } from "./use-workspace-selection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECT_A = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const SERVER = "11111111-2222-3333-4444-555555555555";
const SESSION = `remote-${SERVER}-${PROJECT_A}-99999999-8888-7777-6666-000000000000`;
const ALIAS = sessionUrlAlias(SESSION);

type Resolver = typeof resolveSessionUrlAlias;
type Result = ReturnType<typeof useWorkspaceSelection>;

/** A resolver whose answers the test hands out one call at a time. */
function controlledResolver() {
  const calls: Array<{ resolve: (v: Awaited<ReturnType<Resolver>>) => void; reject: (e: unknown) => void }> = [];
  const fn = vi.fn<Resolver>(() => new Promise((resolve, reject) => { calls.push({ resolve, reject }); }));
  return { fn, calls };
}

const roots: Root[] = [];
function renderSelection(urlProject: string | null, urlBranch: string | null, resolver: Resolver) {
  const result = { current: undefined as unknown as Result };
  const record = (value: Result) => { result.current = value; };
  function Probe() {
    record(useWorkspaceSelection(urlProject, urlBranch, resolver));
    return null;
  }
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  act(() => root.render(<Probe />));
  return result;
}
const flush = () => act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); });
const at = (url: string) => window.history.replaceState(null, "", url);

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  act(() => { for (const root of roots.splice(0)) root.unmount(); });
  vi.useRealTimers();
  at("/");
});

describe("useWorkspaceSelection", () => {
  it("passes a full session id through without a lookup", () => {
    at(`/p/${PROJECT_A}/workspace?branch=dev&session=${SESSION}`);
    const { fn } = controlledResolver();
    const result = renderSelection(PROJECT_A, "dev", fn);
    expect(result.current.selection).toEqual({ branch: "dev", sessionId: SESSION });
    expect(result.current.aliasPending).toBe(false);
    expect(fn).not.toHaveBeenCalled();
  });

  it("translates a cached alias synchronously", () => {
    rememberSessionUrlAlias(PROJECT_A, SESSION);
    at(`/p/${PROJECT_A}/workspace?branch=dev&session=${ALIAS}`);
    const { fn } = controlledResolver();
    const result = renderSelection(PROJECT_A, "dev", fn);
    expect(result.current.selection.sessionId).toBe(SESSION);
    expect(result.current.aliasPending).toBe(false);
    expect(fn).not.toHaveBeenCalled();
  });

  it("stays pending until an unknown alias resolves, then pins it", async () => {
    at(`/p/${PROJECT_A}/workspace?branch=dev&session=${ALIAS}`);
    const { fn, calls } = controlledResolver();
    const result = renderSelection(PROJECT_A, "dev", fn);
    expect(result.current.aliasPending).toBe(true);
    expect(result.current.selection.sessionId).toBeNull();

    calls[0]!.resolve({ sessionId: SESSION, branch: "dev" });
    await flush();
    expect(result.current.selection).toEqual({ branch: "dev", sessionId: SESSION });
    expect(result.current.aliasPending).toBe(false);
  });

  it("falls back to the default session when the alias definitively resolves to nothing", async () => {
    at(`/p/${PROJECT_A}/workspace?session=${ALIAS}`);
    const { fn, calls } = controlledResolver();
    const result = renderSelection(PROJECT_A, null, fn);

    calls[0]!.resolve(null);
    await flush();
    expect(result.current.selection.sessionId).toBeNull();
    expect(result.current.aliasPending).toBe(false);
  });

  it("keeps the alias pending through a failed request and retries", async () => {
    vi.useFakeTimers();
    at(`/p/${PROJECT_A}/workspace?session=${ALIAS}`);
    const { fn, calls } = controlledResolver();
    const result = renderSelection(PROJECT_A, null, fn);

    calls[0]!.reject(new Error("503"));
    await flush();
    expect(result.current.aliasPending).toBe(true);
    expect(result.current.pendingAlias).toBe(ALIAS);
    expect(result.current.selection.sessionId).toBeNull();

    await act(async () => { vi.advanceTimersByTime(1_000); });
    expect(fn).toHaveBeenCalledTimes(2);
    calls[1]!.resolve({ sessionId: SESSION, branch: null });
    await flush();
    expect(result.current.selection.sessionId).toBe(SESSION);
    expect(result.current.aliasPending).toBe(false);
  });

  it("retires the lookup when a navigation lands first, even onto an identical-looking selection", async () => {
    // Project A's root workspace, alias unresolved; the user switches to project
    // B's root workspace — also { branch: null, sessionId: null } by value.
    at(`/p/${PROJECT_A}/workspace?session=${ALIAS}`);
    const { fn, calls } = controlledResolver();
    const result = renderSelection(PROJECT_A, null, fn);
    expect(result.current.aliasPending).toBe(true);

    act(() => result.current.setSelection({ branch: null, sessionId: null }));
    expect(result.current.aliasPending).toBe(false);
    expect(result.current.pendingAlias).toBeNull();

    calls[0]!.resolve({ sessionId: SESSION, branch: null });
    await flush();
    expect(result.current.selection.sessionId).toBeNull();
  });

  it("applies the branch and session of a back/forward entry together", async () => {
    at(`/p/${PROJECT_A}/workspace?branch=a`);
    const { fn, calls } = controlledResolver();
    const result = renderSelection(PROJECT_A, "a", fn);
    expect(result.current.selection).toEqual({ branch: "a", sessionId: null });

    act(() => {
      at(`/p/${PROJECT_A}/workspace?branch=b&session=${ALIAS}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(result.current.selection).toEqual({ branch: "b", sessionId: null });
    expect(result.current.aliasPending).toBe(true);

    calls[0]!.resolve({ sessionId: SESSION, branch: "b" });
    await flush();
    expect(result.current.selection).toEqual({ branch: "b", sessionId: SESSION });
    expect(result.current.aliasPending).toBe(false);
  });
});
