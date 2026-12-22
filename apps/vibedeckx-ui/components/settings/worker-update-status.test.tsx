// @vitest-environment jsdom
//
// Every state of a Remote Servers row's worker update cell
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
  WorkerUpdateStatus,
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

describe("<WorkerUpdateStatus>", () => {
  let container: HTMLDivElement;
  let root: Root;
  const onAction = vi.fn();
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
      root.render(<WorkerUpdateStatus server={s} onAction={onAction} onAutoUpgradeChange={onAutoUpgradeChange} />);
    });
  };
  const text = () => container.textContent ?? "";
  const buttons = () => Array.from(container.querySelectorAll("button")).map((b) => b.textContent?.trim());
  const button = (label: string) =>
    Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
  const toggle = () => container.querySelector('[role="switch"]') as HTMLButtonElement | null;
  const click = async (el: Element | null | undefined) => {
    if (!el) throw new Error("element not found");
    await act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  };

  it("renders nothing for a machine that never connected", async () => {
    await render(server({ worker_version: undefined, last_connected_at: undefined }));
    expect(container.innerHTML).toBe("");
  });

  it("up to date, with the switch on", async () => {
    await render(selfUpgrading());
    expect(text()).toContain("v0.3.69 · Up to date");
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
    expect(buttons()).not.toContain("Update");
  });

  it("no switch for workers that can't update themselves", async () => {
    await render(server({ worker_install_mode: "docker" }));
    expect(toggle()).toBeNull();
  });

  it("auto-update on never shows Update", async () => {
    await render(selfUpgrading({ upgrade_target_version: "0.3.70" }));
    expect(text()).toContain("Update available → v0.3.70");
    expect(button("Update")).toBeUndefined();
  });

  it("auto-update off: vA → vB and Update sends update", async () => {
    await render(selfUpgrading({ auto_upgrade: false, upgrade_target_version: "0.3.70" }));
    expect(text()).toContain("v0.3.69 → v0.3.70");
    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
    await click(button("Update"));
    expect(onAction).toHaveBeenCalledWith("update");
  });

  it("the switch reports the new value", async () => {
    await render(selfUpgrading());
    await click(toggle());
    expect(onAutoUpgradeChange).toHaveBeenCalledWith(false);
  });

  it("staging", async () => {
    await render(withState({ state: "staging", targetVersion: "0.3.70" }));
    expect(text()).toContain("Updating to v0.3.70…");
  });

  it("staged: ready, no Restart now until the worker is waiting on work", async () => {
    await render(withState({ state: "staged", targetVersion: "0.3.70" }));
    expect(text()).toContain("Update ready · restarts when idle");
    expect(button("Restart now")).toBeUndefined();
  });

  it("waiting for idle: Restart now", async () => {
    await render(withState({ state: "waiting-idle", targetVersion: "0.3.70" }));
    expect(text()).toContain("Update ready · restarts when idle");
    await click(button("Restart now"));
    expect(onAction).toHaveBeenCalledWith("restart-now");
  });

  it("restarting", async () => {
    await render(withState({ state: "activating", targetVersion: "0.3.70" }));
    expect(text()).toContain("Restarting into v0.3.70…");
  });

  it("rolled back: Retry and the logs path", async () => {
    await render(withState({ state: "rolled-back", targetVersion: "0.3.70" }, { upgrade_target_version: "0.3.70" }));
    expect(text()).toContain("v0.3.70 failed to start, rolled back to v0.3.69");
    expect(text()).toContain(WORKER_LOG_PATH);
    await click(button("Retry"));
    expect(onAction).toHaveBeenCalledWith("retry");
  });

  it("rolled back: the logs path the worker reported", async () => {
    const logPath = "C:\\Users\\me\\.vibedeckx-staging-worker\\logs\\vibedeckx.log";
    await render(withState({ state: "rolled-back", targetVersion: "0.3.70", logPath }, { upgrade_target_version: "0.3.70" }));
    expect(text()).toContain(logPath);
    expect(text()).not.toContain(WORKER_LOG_PATH);
  });

  it("rolled back with a newer target: Update to it when auto-update is off, no Retry", async () => {
    await render(withState({ state: "rolled-back", targetVersion: "0.3.70" }, { upgrade_target_version: "0.3.71", auto_upgrade: false }));
    expect(text()).toContain("v0.3.70 failed to start");
    expect(text()).toContain("Update available → v0.3.71");
    expect(button("Retry")).toBeUndefined();
    await click(button("Update"));
    expect(onAction).toHaveBeenCalledWith("update");
  });

  it("failed: reason and the manual command", async () => {
    await render(withState({ state: "failed", targetVersion: "0.3.70", error: "Needs Node 22" }));
    expect(text()).toContain("Update to v0.3.70 failed: Needs Node 22");
    expect(text()).toContain(CONNECT_UPGRADE_COMMAND);
  });

  it("docker: docker pull and a copy button", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await render(server({ worker_install_mode: "docker", worker_update_status: "behind-latest", latest_worker_version: "0.3.70" }));
    expect(text()).toContain("v0.3.69 → v0.3.70");
    await click(container.querySelector(`[aria-label="Copy ${DOCKER_UPGRADE_COMMAND}"]`));
    expect(writeText).toHaveBeenCalledWith(DOCKER_UPGRADE_COMMAND);
  });

  it("manual: restart on the latest release with the same flags", async () => {
    await render(server({ worker_install_mode: "manual", worker_update_status: "behind-latest", latest_worker_version: "0.3.70" }));
    expect(text()).toContain(MANUAL_RESTART_COMMAND);
    expect(text()).toContain("same flags");
    expect(text()).not.toContain(CONNECT_UPGRADE_COMMAND);
  });

  it("a refused clipboard write doesn't say Copied", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await render(server({ worker_install_mode: "docker", worker_update_status: "behind-latest", latest_worker_version: "0.3.70" }));
    await click(container.querySelector(`[aria-label="Copy ${DOCKER_UPGRADE_COMMAND}"]`));
    await act(async () => { await Promise.resolve(); });
    expect(container.querySelector(".text-green-500")).toBeNull();
  });

  it("old worker: the reinstall command", async () => {
    await render(server({ worker_version: undefined }));
    expect(text()).toContain("version unknown");
    expect(text()).toContain(REINSTALL_COMMAND);
  });

  it("upgrade required", async () => {
    await render(server({ worker_update_status: "behind-min" }));
    expect(text()).toContain("upgrade required");
  });

  it("offline: last known version, Update and the switch disabled", async () => {
    await render(selfUpgrading({ status: "offline", auto_upgrade: false, upgrade_target_version: "0.3.70" }));
    expect(text()).toContain("v0.3.69");
    expect(text()).toContain("update available → v0.3.70");
    expect(button("Update")?.disabled).toBe(true);
    expect(toggle()?.disabled).toBe(true);
  });
});
