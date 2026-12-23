// @vitest-environment jsdom
//
// Worker updates on the Machines page: Restart now asks before it
// interrupts the machine, and another screen can send the user to a machine.

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteServer } from "@/lib/api";

vi.mock("@/lib/api", () => ({
  api: {
    getRemoteServers: vi.fn(),
    getRemoteServerConnectToken: vi.fn(),
    rotateRemoteServerConnectToken: vi.fn(),
    revokeRemoteServerConnectToken: vi.fn(),
    testRemoteServer: vi.fn(),
    updateRemoteServer: vi.fn(),
    createRemoteServer: vi.fn(),
    deleteRemoteServer: vi.fn(),
    upgradeRemoteServer: vi.fn(),
  },
}));

// Radix's Dialog portals its content and gates interaction on pointer events
// jsdom does not implement. What's under test is the component's own
// request/dialog bookkeeping, so the shell is reduced to plain elements.
vi.mock("@/components/ui/dialog", () => {
  type Kids = { children?: React.ReactNode };
  return {
    Dialog: ({ open, children }: Kids & { open?: boolean }) => (open ? <div>{children}</div> : null),
    DialogContent: ({ children }: Kids) => <div>{children}</div>,
    DialogHeader: ({ children }: Kids) => <div>{children}</div>,
    DialogTitle: ({ children }: Kids) => <h2>{children}</h2>,
    DialogDescription: ({ children }: Kids) => <p data-testid="dialog-description">{children}</p>,
    DialogFooter: ({ children }: Kids) => <div>{children}</div>,
  };
});

import { RemoteServersSettings } from "./remote-servers-settings";
import { api } from "@/lib/api";
import { openRemoteServerRow } from "@/lib/remote-server-focus";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const getRemoteServers = api.getRemoteServers as unknown as ReturnType<typeof vi.fn>;
const upgradeRemoteServer = api.upgradeRemoteServer as unknown as ReturnType<typeof vi.fn>;
const updateRemoteServer = api.updateRemoteServer as unknown as ReturnType<typeof vi.fn>;

const waiting: RemoteServer = {
  id: "a",
  name: "alpha",
  status: "online",
  created_at: "",
  updated_at: "",
  cross_remote_access: "off",
  last_connected_at: "2026-12-20T00:00:00Z",
  worker_version: "0.3.69",
  worker_install_mode: "native-service",
  worker_capabilities: ["self-upgrade:v1"],
  self_upgrade_supported: true,
  auto_upgrade: true,
  upgrade_target_version: "0.3.70",
  worker_upgrade_state: { state: "waiting-idle", targetVersion: "0.3.70" },
};

let container: HTMLDivElement;
let root: Root;

const flush = () => act(async () => { await Promise.resolve(); });
const click = async (el: Element | null | undefined) => {
  if (!el) throw new Error("element not found");
  await act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
};
const buttonsNamed = (label: string) =>
  Array.from(document.querySelectorAll("button")).filter((b) => {
    // Row buttons end with the machine's name for screen readers.
    const visible = b.cloneNode(true) as HTMLElement;
    visible.querySelectorAll(".sr-only").forEach((el) => el.remove());
    return visible.textContent?.trim() === label;
  });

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

describe("worker updates on the Machines page", () => {
  it("Restart now asks first, and only the confirmation sends it", async () => {
    getRemoteServers.mockResolvedValue([waiting]);
    upgradeRemoteServer.mockResolvedValue({ targetVersion: "0.3.70", delivered: true });
    await act(async () => { root.render(<RemoteServersSettings />); });
    await flush();

    await click(buttonsNamed("Restart now")[0]);
    expect(upgradeRemoteServer).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Restart alpha now?");

    // The dialog's own button is the second "Restart now".
    await click(buttonsNamed("Restart now")[1]);
    await flush();
    expect(upgradeRemoteServer).toHaveBeenCalledWith("a", "restart-now");
  });

  it("shows the hub's refusal on the row", async () => {
    getRemoteServers.mockResolvedValue([{ ...waiting, auto_upgrade: false, worker_upgrade_state: { state: "idle" } }]);
    upgradeRemoteServer.mockRejectedValue(new Error("No update is available for alpha right now."));
    await act(async () => { root.render(<RemoteServersSettings />); });
    await flush();
    await click(buttonsNamed("Update")[0]);
    await flush();
    expect(container.textContent).toContain("No update is available for alpha right now.");
  });

  it("after an accepted Update, keeps the button busy and polls until the worker reports", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      const idle = { ...waiting, auto_upgrade: false, worker_upgrade_state: { state: "idle" as const } };
      const staging = { ...idle, worker_upgrade_state: { state: "staging" as const, targetVersion: "0.3.70" } };
      // The hub answers the click before the worker's status frame arrives:
      // the reload right after it still shows the Update button.
      getRemoteServers.mockResolvedValueOnce([idle]).mockResolvedValueOnce([idle]).mockResolvedValue([staging]);
      upgradeRemoteServer.mockResolvedValue({ targetVersion: "0.3.70", delivered: true });
      await act(async () => { root.render(<RemoteServersSettings />); });
      await flush();

      await click(buttonsNamed("Update")[0]);
      await flush();
      expect(upgradeRemoteServer).toHaveBeenCalledTimes(1);
      const update = buttonsNamed("Update")[0];
      expect(update?.hasAttribute("disabled")).toBe(true);

      await act(async () => { vi.advanceTimersByTime(2000); });
      await flush();
      expect(container.textContent).toContain("Downloading v0.3.70");
    } finally {
      vi.useRealTimers();
    }
  });

  it("the switch in the list saves autoUpgrade without opening the details", async () => {
    getRemoteServers.mockResolvedValue([{ ...waiting, worker_upgrade_state: { state: "idle" }, upgrade_target_version: undefined }]);
    updateRemoteServer.mockResolvedValue({ ...waiting, auto_upgrade: false });
    await act(async () => { root.render(<RemoteServersSettings />); });
    await flush();
    await click(document.querySelector('[role="switch"]'));
    await flush();
    expect(updateRemoteServer).toHaveBeenCalledWith("a", { autoUpgrade: false });
    expect(document.querySelector('[data-testid="machine-detail"]')).toBeNull();
  });

  it("opens the machine another screen sent the user to", async () => {
    getRemoteServers.mockResolvedValue([waiting, { ...waiting, id: "b", name: "bravo" }]);
    openRemoteServerRow("b");
    await act(async () => { root.render(<RemoteServersSettings />); });
    await flush();
    expect(document.querySelector('[data-selected]')?.getAttribute("data-server-id")).toBe("b");
    expect(document.querySelector('[data-testid="machine-detail"]')?.getAttribute("aria-label")).toBe("bravo");
    expect(window.location.pathname).toBe("/machines");
  });
});
