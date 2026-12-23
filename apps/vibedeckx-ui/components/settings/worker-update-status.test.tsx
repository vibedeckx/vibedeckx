// @vitest-environment jsdom
//
// Every state of a machine's worker updates, in the list and in its details
// (.dev/worker-auto-upgrade-design.md §7): the pure view, then what renders.

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteServer, WorkerUpgradeReport } from "@/lib/api";
import {
  CONNECT_UPGRADE_COMMAND,
  DOCKER_UPGRADE_COMMAND,
  MANUAL_RESTART_COMMAND,
  REINSTALL_COMMAND,
  WORKER_LOG_PATH,
  WorkerAutoUpdateSwitch,
  WorkerUpdateDetails,
  WorkerVersionSummary,
  workerUpdateText,
  workerUpdateView,
} from "./worker-update-status";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const server = (over: Partial<RemoteServer> = {}): RemoteServer => ({
  id: "s1",
  name: "box",
  status: "online",
  created_at: "",
  updated_at: "",
  cross_remote_access: "off",
  last_connected_at: "2026-12-20T00:00:00Z",
  worker_version: "0.3.69",
  worker_update_status: "current",
  latest_worker_version: "0.3.69",
  ...over,
});

/** A self-upgrading native-service worker. */
const selfUpgrading = (over: Partial<RemoteServer> = {}) =>
  server({
    worker_install_mode: "native-service",
    worker_capabilities: ["self-upgrade:v1"],
    self_upgrade_supported: true,
    auto_upgrade: true,
    ...over,
  });

const withState = (state: WorkerUpgradeReport, over: Partial<RemoteServer> = {}) =>
  selfUpgrading({ worker_upgrade_state: state, ...over });

describe("workerUpdateView", () => {
  it("shows nothing for a machine that never connected", () => {
    expect(workerUpdateView(server({ worker_version: undefined, last_connected_at: undefined }))).toEqual({ kind: "none" });
  });

  it("asks a worker that never reported a version to reinstall", () => {
    expect(workerUpdateView(server({ worker_version: undefined }))).toEqual({ kind: "unknown-version", command: REINSTALL_COMMAND });
  });

  it("up to date", () => {
    expect(workerUpdateView(selfUpgrading()).kind).toBe("up-to-date");
    expect(workerUpdateView(server()).kind).toBe("up-to-date");
  });

  it("\"current\" without a known latest is not claimed as Up to date", () => {
    // The hub says "current" also when npm was unreachable.
    expect(workerUpdateView(server({ latest_worker_version: undefined })).kind).toBe("version-only");
    expect(workerUpdateView(selfUpgrading({ latest_worker_version: undefined })).kind).toBe("version-only");
  });

  it("auto-update on with a target: Update available, no button", () => {
    expect(workerUpdateView(selfUpgrading({ upgrade_target_version: "0.3.70" })))
      .toEqual({ kind: "update-available", version: "0.3.69", target: "0.3.70" });
  });

  it("auto-update off with a target: vA → vB and Update", () => {
    expect(workerUpdateView(selfUpgrading({ auto_upgrade: false, upgrade_target_version: "0.3.70" })))
      .toEqual({ kind: "can-update", version: "0.3.69", target: "0.3.70" });
  });

  it("an unconfirmed npm release with no rollout target shows the bare version", () => {
    expect(workerUpdateView(selfUpgrading({ worker_update_status: "behind-latest", latest_worker_version: "0.3.71" })).kind)
      .toBe("version-only");
  });

  it("follows the worker's progress the same way in both modes", () => {
    for (const auto_upgrade of [true, false]) {
      const over = { auto_upgrade, upgrade_target_version: "0.3.70" };
      expect(workerUpdateView(withState({ state: "staging", targetVersion: "0.3.70" }, over)).kind).toBe("staging");
      expect(workerUpdateView(withState({ state: "staged", targetVersion: "0.3.70" }, over)))
        .toMatchObject({ kind: "ready", waiting: false });
      expect(workerUpdateView(withState({ state: "waiting-idle", targetVersion: "0.3.70" }, over)))
        .toMatchObject({ kind: "ready", waiting: true });
      expect(workerUpdateView(withState({ state: "activating", targetVersion: "0.3.70" }, over)).kind).toBe("restarting");
    }
  });

  it("keeps showing Restarting… while the tunnel is down for the restart", () => {
    expect(workerUpdateView(withState({ state: "activating", targetVersion: "0.3.70" }, { status: "offline" })))
      .toMatchObject({ kind: "restarting", target: "0.3.70" });
  });

  it("rolled back: Retry only while there is a target to retry", () => {
    const report: WorkerUpgradeReport = { state: "rolled-back", targetVersion: "0.3.70", badVersions: ["0.3.70"] };
    expect(workerUpdateView(withState(report, { upgrade_target_version: "0.3.70" })))
      .toEqual({ kind: "rolled-back", version: "0.3.69", failed: "0.3.70", canRetry: true, canUpdate: false });
    // A rollback halts the version: no target, nothing to retry.
    expect(workerUpdateView(withState(report))).toMatchObject({ kind: "rolled-back", canRetry: false });
  });

  it("rolled back, rollout moved on: offers the new version, not a Retry of the old one", () => {
    const report: WorkerUpgradeReport = { state: "rolled-back", targetVersion: "0.3.70", badVersions: ["0.3.70"] };
    expect(workerUpdateView(withState(report, { upgrade_target_version: "0.3.71" })))
      .toEqual({ kind: "rolled-back", version: "0.3.69", failed: "0.3.70", canRetry: false, newer: "0.3.71", canUpdate: false });
    expect(workerUpdateView(withState(report, { upgrade_target_version: "0.3.71", auto_upgrade: false })))
      .toMatchObject({ canRetry: false, newer: "0.3.71", canUpdate: true });
  });

  it("failed: the reason and the manual command; Update when auto-update is off", () => {
    const report: WorkerUpgradeReport = { state: "failed", targetVersion: "0.3.70", error: "Not enough disk space" };
    expect(workerUpdateView(withState(report, { upgrade_target_version: "0.3.70" })))
      .toMatchObject({ kind: "failed", error: "Not enough disk space", canUpdate: false, command: CONNECT_UPGRADE_COMMAND });
    expect(workerUpdateView(withState(report, { upgrade_target_version: "0.3.70", auto_upgrade: false })))
      .toMatchObject({ kind: "failed", canUpdate: true });
  });

  it("workers that can't update themselves get the command for how they were installed", () => {
    const behind = { worker_update_status: "behind-latest" as const, latest_worker_version: "0.3.70" };
    expect(workerUpdateView(server({ ...behind, worker_install_mode: "docker" })))
      .toMatchObject({ kind: "manual", command: DOCKER_UPGRADE_COMMAND, latest: "0.3.70", required: false });
    // Run by hand: `connect upgrade` refuses without an installed service.
    expect(workerUpdateView(server({ ...behind, worker_install_mode: "manual" })))
      .toMatchObject({ kind: "manual", command: MANUAL_RESTART_COMMAND });
    // Native service from before self-upgrade: `connect upgrade` exists there.
    expect(workerUpdateView(server({ ...behind, worker_install_mode: "native-service" })))
      .toMatchObject({ kind: "manual", command: CONNECT_UPGRADE_COMMAND });
    // Predates the install-mode report altogether.
    expect(workerUpdateView(server(behind))).toMatchObject({ kind: "manual", command: REINSTALL_COMMAND });
    expect(workerUpdateView(server({ worker_update_status: "behind-min" }))).toMatchObject({ kind: "manual", required: true });
  });

  it("the built-in worker updates with the server: no command", () => {
    expect(workerUpdateView(server({ builtin: true, worker_update_status: "behind-latest" })).kind).toBe("version-only");
  });

  it("offline: the last known version, actions disabled, stale progress dropped", () => {
    expect(workerUpdateView(withState({ state: "staging", targetVersion: "0.3.70" }, {
      status: "offline", auto_upgrade: false, upgrade_target_version: "0.3.70",
    }))).toEqual({ kind: "offline", version: "0.3.69", behind: "0.3.70", required: false, canUpdate: true });
    expect(workerUpdateView(server({ status: "offline", worker_update_status: "behind-latest", latest_worker_version: "0.3.70" })))
      .toMatchObject({ kind: "offline", behind: "0.3.70", canUpdate: false });
  });
});

describe("what the list and the details show", () => {
  let container: HTMLDivElement;
  let root: Root;
  const onAction = vi.fn();
  const onOpen = vi.fn();
  const onAutoUpgradeChange = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const render = async (s: RemoteServer) => {
    await act(async () => {
      root.render(
        <>
          <div data-testid="version"><WorkerVersionSummary server={s} onAction={onAction} onOpen={onOpen} /></div>
          <div data-testid="details">
            <WorkerUpdateDetails server={s} onAction={onAction} onAutoUpgradeChange={onAutoUpgradeChange} />
          </div>
        </>,
      );
    });
  };
  const part = (id: "version" | "details") => container.querySelector(`[data-testid="${id}"]`) as HTMLElement;
  const text = (id: "version" | "details") => part(id).textContent ?? "";
  const button = (id: "version" | "details", label: string) =>
    Array.from(part(id).querySelectorAll("button")).find((b) => b.textContent?.trim().startsWith(label));
  const toggle = () => container.querySelector('[role="switch"]') as HTMLButtonElement | null;
  const click = async (el: Element | null | undefined) => {
    if (!el) throw new Error("element not found");
    await act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  };
  const mockClipboard = (writeText: ReturnType<typeof vi.fn>) =>
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

  it("never connected: offers to connect, nothing about updates", async () => {
    await render(server({ worker_version: undefined, last_connected_at: undefined }));
    await click(button("version", "Connect this machine"));
    expect(onOpen).toHaveBeenCalledOnce();
    expect(part("details").innerHTML).toBe("");
  });

  it("the list's switch: locked with the reason when it can't be used, absent when it makes no sense", async () => {
    const renderSwitch = (s: RemoteServer) =>
      act(async () => { root.render(<WorkerAutoUpdateSwitch server={s} onChange={onAutoUpgradeChange} />); });
    const reason = () => toggle()?.parentElement?.getAttribute("aria-label");

    await renderSwitch(server({ worker_install_mode: "docker", auto_upgrade: true }));
    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
    expect(toggle()?.disabled).toBe(true);
    expect(reason()).toMatch(/Docker/);

    await renderSwitch(selfUpgrading({ status: "offline" }));
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
    expect(toggle()?.disabled).toBe(true);
    expect(reason()).toMatch(/back online/);

    await renderSwitch(server({ builtin: true }));
    expect(toggle()).toBeNull();
    await renderSwitch(server({ worker_version: undefined, last_connected_at: undefined }));
    expect(toggle()).toBeNull();
  });

  it("up to date: the switch on, no action", async () => {
    await render(selfUpgrading());
    expect(text("version")).toBe("v0.3.69Up to date");
    expect(text("details")).toContain("This is the latest version.");
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
    expect(part("version").querySelector("button:not([aria-label])")).toBeNull();
  });

  it("not provably current: doesn't claim Up to date", async () => {
    await render(selfUpgrading({ latest_worker_version: undefined }));
    expect(text("version")).toBe("v0.3.69No update to install");
    expect(text("details")).toContain("No update to install right now.");
  });

  it("workers that can't update themselves: the reason instead of a switch", async () => {
    for (const [mode, why] of [["docker", /Docker/], ["manual", /by hand/], [undefined, /too old/]] as const) {
      await render(server({ worker_install_mode: mode, self_upgrade_supported: false, auto_upgrade: true }));
      expect(toggle()).toBeNull();
      expect(text("details")).toMatch(why);
    }
  });

  it("the built-in worker has neither a switch nor a reason", async () => {
    await render(server({ builtin: true, latest_worker_version: undefined }));
    expect(toggle()).toBeNull();
    expect(text("details")).toBe("v0.3.69Updates together with the Vibedeckx server.");
  });

  it("auto-update on never shows Update", async () => {
    await render(selfUpgrading({ upgrade_target_version: "0.3.70" }));
    expect(text("version")).toBe("v0.3.69v0.3.70 installs when idle");
    expect(text("details")).toContain("v0.3.70 installs by itself when the machine is idle.");
    expect(part("version").querySelector("button:not([aria-label])")).toBeNull();
    expect(button("details", "Update")).toBeUndefined();
  });

  it("auto-update off: Update in both places", async () => {
    await render(selfUpgrading({ auto_upgrade: false, upgrade_target_version: "0.3.70" }));
    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
    await click(button("version", "Update to v0.3.7"));
    await click(button("details", "Update"));
    expect(onAction.mock.calls).toEqual([["update"], ["update"]]);
  });

  it("the switch reports the new value", async () => {
    await render(selfUpgrading());
    await click(toggle());
    expect(onAutoUpgradeChange).toHaveBeenCalledWith(false);
  });

  it("staging and restarting", async () => {
    await render(withState({ state: "staging", targetVersion: "0.3.70" }));
    expect(text("version")).toContain("Downloading v0.3.70");
    await render(withState({ state: "activating", targetVersion: "0.3.70" }));
    expect(text("version")).toContain("Restarting into v0.3.70");
  });

  it("staged: no Restart now until the worker is waiting on work", async () => {
    await render(withState({ state: "staged", targetVersion: "0.3.70" }));
    expect(text("version")).toBe("v0.3.69v0.3.70 installs when idle");
    expect(part("version").querySelector("button:not([aria-label])")).toBeNull();

    await render(withState({ state: "waiting-idle", targetVersion: "0.3.70" }));
    await click(button("version", "Restart to install v0.3.70"));
    expect(onAction).toHaveBeenCalledWith("restart-now");
  });

  it("an info icon explains the status and opens the details, but not for Up to date", async () => {
    const info = () => part("version").querySelector('[aria-label="About this status, box"]');
    await render(selfUpgrading());
    expect(info()).toBeNull();

    const waiting = withState({ state: "waiting-idle", targetVersion: "0.3.70" });
    expect(workerUpdateText(waiting)?.help).toMatch(/installs by itself once no agent is working.*stops that work/);
    await render(waiting);
    await click(info());
    expect(onOpen).toHaveBeenCalledOnce();
    expect(onAction).not.toHaveBeenCalled();
  });

  it("rolled back: which version failed, Retry, and the log path to copy", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    mockClipboard(writeText);
    await render(withState({ state: "rolled-back", targetVersion: "0.3.70" }, { upgrade_target_version: "0.3.70" }));
    expect(text("details")).toContain("went back to v0.3.69");
    await click(container.querySelector('[aria-label="Copy log path"]'));
    expect(writeText).toHaveBeenCalledWith(WORKER_LOG_PATH);
    await click(button("version", "v0.3.70 failed, retry"));
    expect(onAction).toHaveBeenCalledWith("retry");
  });

  it("rolled back: the log path the worker reported wins", async () => {
    const logPath = "C:\\Users\\me\\.vibedeckx-staging-worker\\logs\\vibedeckx.log";
    await render(withState({ state: "rolled-back", targetVersion: "0.3.70", logPath }, { upgrade_target_version: "0.3.70" }));
    expect(text("details")).toContain(logPath);
  });

  it("rolled back with a newer target: Update to it when auto-update is off, no Retry", async () => {
    await render(withState({ state: "rolled-back", targetVersion: "0.3.70" }, { upgrade_target_version: "0.3.71", auto_upgrade: false }));
    expect(text("details")).toContain("v0.3.71 is available.");
    expect(text("version")).not.toContain("retry");
    await click(button("version", "Update to v0.3.7"));
    expect(onAction).toHaveBeenCalledWith("update");
  });

  it("failed: the reason, and the command for that machine", async () => {
    await render(withState({ state: "failed", targetVersion: "0.3.70", error: "Needs Node 22" }));
    expect(text("details")).toContain("Couldn’t update to v0.3.70. Needs Node 22. Run this");
    expect(text("details")).toContain(CONNECT_UPGRADE_COMMAND);
    await click(button("version", "Update failed, see how"));
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it("updated by hand: the command for how it was installed", async () => {
    const behind = { worker_update_status: "behind-latest" as const, latest_worker_version: "0.3.70" };
    await render(server({ ...behind, worker_install_mode: "docker" }));
    expect(text("details")).toContain(DOCKER_UPGRADE_COMMAND);
    expect(button("version", "How to update to v0.3.70")).toBeDefined();

    await render(server({ ...behind, worker_install_mode: "manual" }));
    expect(text("details")).toContain(MANUAL_RESTART_COMMAND);
    expect(text("details")).toContain("same flags");
    expect(text("details")).not.toContain(CONNECT_UPGRADE_COMMAND);
  });

  it("a refused clipboard write says so instead of Copied", async () => {
    mockClipboard(vi.fn().mockRejectedValue(new Error("denied")));
    await render(server({ worker_install_mode: "docker", worker_update_status: "behind-latest", latest_worker_version: "0.3.70" }));
    await click(container.querySelector('[aria-label="Copy update command"]'));
    expect(text("details")).not.toContain("Copied");
    expect(text("details")).toContain("Couldn’t copy");
  });

  it("old worker that never reported a version: the reinstall command", async () => {
    await render(server({ worker_version: undefined }));
    expect(button("version", "How to update")).toBeDefined();
    expect(text("details")).toContain(REINSTALL_COMMAND);
  });

  it("too old for the server", async () => {
    await render(server({ worker_update_status: "behind-min" }));
    expect(text("version")).toContain("Update required");
  });

  it("offline: last known version, no action, the switch disabled", async () => {
    await render(selfUpgrading({ status: "offline", auto_upgrade: false, upgrade_target_version: "0.3.70" }));
    expect(text("version")).toBe("v0.3.69Last known version");
    expect(text("details")).toContain("v0.3.70 is available. It can be installed once the machine is back online.");
    expect(part("version").querySelector("button:not([aria-label])")).toBeNull();
    expect(toggle()?.disabled).toBe(true);
  });
});
