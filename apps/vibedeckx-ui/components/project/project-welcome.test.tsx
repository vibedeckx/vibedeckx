// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type ConnectTokenResult, type RemoteServer } from "@/lib/api";
import { ProjectWelcome } from "./project-welcome";
import { CreateProjectDialog } from "./create-project-dialog";

vi.mock("@/lib/api", () => ({
  api: {
    getRemoteServers: vi.fn(),
    createRemoteServer: vi.fn(),
    getRemoteServerConnectToken: vi.fn(),
    browseRemoteServerDirectory: vi.fn(),
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const machine = (id: string, status: RemoteServer["status"] = "offline"): RemoteServer => ({
  id, name: id, status, created_at: "", updated_at: "", cross_remote_access: "off",
});
const list = vi.mocked(api.getRemoteServers);
const create = vi.fn();
const dialog = () => document.querySelector('[role="dialog"]');
const backdrop = () => document.querySelector('[data-slot="dialog-overlay"]');
const button = (label: string) => Array.from((dialog() ?? document).querySelectorAll("button")).find((b) => b.textContent?.trim() === label)!;
const click = (label: string) => act(async () => { button(label).click(); });
const focus = () => act(async () => { window.dispatchEvent(new Event("focus")); });
let root: Root;
let container: HTMLDivElement;
const render = () => act(async () => { root.render(<ProjectWelcome onCreateProject={create} />); });

async function enterName(name: string) {
  const input = dialog()!.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, name);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.mocked(api.getRemoteServerConnectToken).mockResolvedValue({
    token: "example", installCommand: "install example", connectCommand: "connect example",
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
  vi.useRealTimers();
});

describe("first project", () => {
  it("names the connected machines and explains the next step once online", async () => {
    list.mockResolvedValue([machine("laptop", "online"), machine("server", "online"), machine("old")]);
    await render();
    const items = Array.from(container.querySelectorAll("ol > li:first-child ul li"), (li) => li.textContent);
    expect(items).toEqual(["laptop", "server"]);
    expect(container.textContent).toContain("Pick a folder on your machine to start a project.");
  });

  it("hides the connected-state details while no machine is online", async () => {
    list.mockResolvedValue([]);
    await render();
    expect(container.querySelector("ol > li:first-child ul")).toBeNull();
    expect(container.textContent).not.toContain("Pick a folder");
  });

  it("keeps the name form visible until both commands are ready, without a second token request", async () => {
    const laptop = machine("laptop", "unknown");
    list.mockResolvedValue([]);
    vi.mocked(api.createRemoteServer).mockResolvedValue(laptop);
    let resolve!: (result: ConnectTokenResult) => void;
    vi.mocked(api.getRemoteServerConnectToken).mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    await render();
    await click("Connect a machine");
    const input = await enterName(" laptop ");
    list.mockResolvedValue([laptop]);
    await click("Get command");
    expect(api.getRemoteServerConnectToken).toHaveBeenCalledWith("laptop");
    expect(dialog()?.querySelector("input")).toBe(input);
    expect(button("Get command").disabled).toBe(true);
    expect(dialog()?.querySelector('[aria-label="Loading commands"]')).toBeNull();
    expect(dialog()?.textContent).not.toContain("Waiting for your machine");
    await act(async () => {
      resolve({ token: "ready", installCommand: "install ready", connectCommand: "connect ready" });
    });
    expect(Array.from(dialog()!.querySelectorAll("input"), (el) => el.value)).toEqual(["install ready", "connect ready"]);
    expect(dialog()?.textContent).toContain("Waiting for your machine");
    expect(api.getRemoteServerConnectToken).toHaveBeenCalledTimes(1);
  });

  it("allows closing during token retrieval and ignores commands that arrive after reopening", async () => {
    const laptop = machine("laptop", "unknown");
    list.mockResolvedValue([]);
    vi.mocked(api.createRemoteServer).mockResolvedValue(laptop);
    let resolve!: (result: ConnectTokenResult) => void;
    vi.mocked(api.getRemoteServerConnectToken).mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    await render();
    await click("Connect a machine");
    await enterName("laptop");
    list.mockResolvedValue([laptop]);
    await click("Get command");
    await click("Close");
    expect(dialog()).toBeNull();
    await click("Connect laptop");
    await act(async () => {
      resolve({ token: "late", installCommand: "install late", connectCommand: "connect late" });
    });
    expect(dialog()?.querySelector("input")?.value).toBe("install example");
    expect(api.createRemoteServer).toHaveBeenCalledTimes(1);
  });

  it("retries commands in place and waits for explicit confirmation on the chosen machine", async () => {
    list.mockResolvedValue([]);
    vi.mocked(api.createRemoteServer).mockResolvedValue(machine("laptop", "unknown"));
    vi.mocked(api.getRemoteServerConnectToken).mockRejectedValueOnce(new Error("Token unavailable"));
    await render();
    expect(button("Create Project").disabled).toBe(true);
    await click("Connect a machine");
    const originalBackdrop = backdrop();
    expect(originalBackdrop).not.toBeNull();
    expect(originalBackdrop?.className).not.toContain("animate-none");
    expect(button("Get command").disabled).toBe(true);
    const input = await enterName(" laptop ");
    list.mockResolvedValue([machine("laptop")]);
    await click("Get command");
    expect(backdrop()).toBe(originalBackdrop);
    expect(document.body.textContent).toContain("Token unavailable");
    expect(input.disabled).toBe(true);
    await click("Retry");
    expect(api.createRemoteServer).toHaveBeenCalledExactlyOnceWith({ name: "laptop" });
    expect(api.getRemoteServerConnectToken).toHaveBeenCalledTimes(2);
    expect(api.getRemoteServerConnectToken).toHaveBeenLastCalledWith("laptop");
    expect(document.querySelector<HTMLInputElement>('[aria-label="Run in this terminal only"]')?.value).toBe("connect example");
    expect(document.body.textContent).toContain("Waiting for your machine");
    expect(button("Rotate Token")).toBeUndefined();

    list.mockResolvedValue([machine("other", "online"), machine("laptop")]);
    await focus();
    expect(dialog()?.textContent).toContain("Waiting for your machine");
    expect(create).not.toHaveBeenCalled();
    list.mockResolvedValue([machine("other", "online"), machine("laptop", "online")]);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    await focus();
    expect(create).not.toHaveBeenCalled();
    expect(dialog()?.textContent).toContain("Machine connected");
    expect(dialog()?.textContent).toContain("laptop is online");
    expect(backdrop()).toBe(originalBackdrop);
    expect(dialog()?.textContent).toContain("keep that terminal open");
    expect(dialog()?.querySelector("input")).toBeNull();
    expect(dialog()?.textContent).not.toContain("Waiting for your machine");
    await click("Create Project");
    expect(create).toHaveBeenCalledExactlyOnceWith("laptop");
    expect(dialog()).toBeNull();
  });

  it("switches to troubleshooting on disconnect and lets the user close after reconnecting", async () => {
    list.mockResolvedValue([machine("dev")]);
    await render();
    await click("Connect dev");
    list.mockResolvedValue([machine("dev", "online")]);
    await focus();
    expect(dialog()?.textContent).toContain("Machine connected");
    list.mockResolvedValue([{ ...machine("dev"), last_connected_at: "2026-10-01 15:00:00" }]);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(dialog()?.textContent).toContain("dev is offline");
    expect(dialog()?.textContent).toContain("vibedeckx connect status");
    expect(button("Create Project")).toBeUndefined();
    expect(dialog()?.querySelector("input")).toBeNull();
    list.mockResolvedValue([machine("dev", "online")]);
    await focus();
    await click("Close");
    expect(dialog()).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(api.getRemoteServerConnectToken).toHaveBeenCalledTimes(1);
    expect(button("Create Project").disabled).toBe(false);
  });

  it("offers diagnostics before commands for previously connected machines", async () => {
    const tenMinutesAgo = new Date(Date.now() - 600000).toISOString().slice(0, 19).replace("T", " ");
    const dev = { ...machine("dev"), last_connected_at: tenMinutesAgo };
    list.mockResolvedValue([dev]);
    await render();
    expect(container.textContent).toContain("dev is offline");
    expect(container.textContent).toContain("Last connected 10 minutes ago");
    expect(container.textContent).toContain("reconnect automatically");
    expect(button("Connect dev")).toBeUndefined();
    expect(button("Create Project").disabled).toBe(true);
    expect(button("Add machine").dataset.variant).toBe("outline");
    await click("Add machine");
    expect(dialog()?.textContent).toContain("Machine name");
    await click("Cancel");
    await click("Troubleshoot");
    const originalBackdrop = backdrop();
    expect(originalBackdrop).not.toBeNull();
    expect(dialog()?.textContent).toContain("network access");
    expect(dialog()?.textContent).toContain("vibedeckx connect status");
    expect(api.getRemoteServerConnectToken).not.toHaveBeenCalled();
    await click("Show connection commands");
    expect(backdrop()).toBe(originalBackdrop);
    expect(api.getRemoteServerConnectToken).toHaveBeenCalledExactlyOnceWith("dev");
    expect(dialog()?.textContent).toContain("Run in this terminal only");
    list.mockResolvedValue([{ ...dev, status: "online" }]);
    await focus();
    expect(dialog()?.textContent).toContain("Machine connected");
    expect(backdrop()).toBe(originalBackdrop);
    list.mockResolvedValue([dev]);
    await focus();
    expect(backdrop()).toBe(originalBackdrop);
    expect(button("Show connection commands")).toBeDefined();
    expect(dialog()?.querySelector("input")).toBeNull();
  });

  it("keeps first-time and offline actions separate and recognizes automatic recovery without a token", async () => {
    const dev = { ...machine("dev"), last_connected_at: "2026-10-01 15:00:00" };
    list.mockResolvedValue([dev, machine("new", "unknown")]);
    await render();
    expect(button("Connect new")).toBeDefined();
    expect(button("Connect dev")).toBeUndefined();
    await click("Troubleshoot");
    list.mockResolvedValue([dev, machine("new", "online")]);
    await focus();
    expect(dialog()?.textContent).toContain("dev is offline");
    list.mockResolvedValue([{ ...dev, status: "online" }, machine("new", "online")]);
    await focus();
    expect(dialog()?.textContent).toContain("dev is online");
    expect(api.getRemoteServerConnectToken).not.toHaveBeenCalled();
    await click("Create Project");
    expect(create).toHaveBeenCalledExactlyOnceWith("dev");
  });

  it("resumes an existing remote and ignores a late online response after closing", async () => {
    list.mockResolvedValue([machine("dev"), { ...machine("hub"), builtin: true }]);
    await render();
    expect(button("Create Project").disabled).toBe(true);
    expect(button("Connect hub")).toBeUndefined();
    expect(button("Add machine")).toBeDefined();
    await click("Connect dev");
    expect(api.createRemoteServer).not.toHaveBeenCalled();
    let resolve!: (data: RemoteServer[]) => void;
    list.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    await focus();
    await click("Close");
    await act(async () => { resolve([machine("dev", "online")]); });
    expect(create).not.toHaveBeenCalled();
    expect(button("Create Project").disabled).toBe(true);
  });

  it("distinguishes a failed list from an empty account and skips setup for an online built-in worker", async () => {
    list.mockRejectedValueOnce(new Error("Offline")).mockResolvedValue([{ ...machine("hub", "online"), builtin: true }]);
    await render();
    expect(button("Connect a machine")).toBeUndefined();
    await click("Retry");
    expect(button("Connect a machine")).toBeUndefined();
    expect(api.getRemoteServerConnectToken).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    await click("Create Project");
    expect(create).toHaveBeenCalledExactlyOnceWith();
  });

  it("continues the backdrop and preselects the newly connected machine only on handoff", async () => {
    localStorage.setItem("vibedeckx:create-project:last-machine", "old");
    list.mockResolvedValue([machine("old", "online"), machine("new", "online")]);
    vi.mocked(api.browseRemoteServerDirectory).mockResolvedValue({ path: "/", items: [] });
    await act(async () => {
      root.render(<CreateProjectDialog open continueBackdrop preferredServerId="new" onOpenChange={vi.fn()} onProjectCreated={vi.fn()} />);
    });
    expect(api.browseRemoteServerDirectory).toHaveBeenCalledWith("new", "/");
    expect(backdrop()?.className).toContain("data-[state=open]:animate-none!");
    await act(async () => {
      root.render(<CreateProjectDialog key="direct" open onOpenChange={vi.fn()} onProjectCreated={vi.fn()} />);
    });
    expect(backdrop()?.className).not.toContain("animate-none");
    expect(api.browseRemoteServerDirectory).toHaveBeenLastCalledWith("old", "/");
  });
});
