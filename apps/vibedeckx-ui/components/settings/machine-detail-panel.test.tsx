// @vitest-environment jsdom
//
// The details beside the Machines list. Connect commands carry a machine's
// private token and arrive over the network, so a slow answer must never show
// up under another machine's name — a copy-paste away from pointing a worker at
// the wrong one.
//
// This repo has no @testing-library/react; component tests drive
// react-dom/client + act and query with document.querySelector.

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
  },
}));

import { RemoteServersSettings } from "./remote-servers-settings";
import { connectionText } from "./machine-detail-panel";
import { api } from "@/lib/api";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocked = vi.mocked(api);

const makeServer = (id: string, name: string, over: Partial<RemoteServer> = {}): RemoteServer => ({
  id,
  name,
  status: "offline",
  created_at: "",
  updated_at: "",
  cross_remote_access: "off",
  ...over,
});
const connected = (over: Partial<RemoteServer> = {}) =>
  makeServer("a", "alpha", {
    status: "online",
    last_connected_at: "2026-12-20 00:00:00",
    worker_version: "0.3.70",
    worker_install_mode: "native-service",
    ...over,
  });
const commandsFor = (id: string) => ({
  token: `secret-token-${id}`,
  connectCommand: `connect --token secret-token-${id}`,
  installCommand: `connect install --token secret-token-${id}`,
});

let container: HTMLDivElement;
let root: Root;

const flush = () => act(async () => { await Promise.resolve(); });
const click = async (el: Element | null | undefined) => {
  if (!el) throw new Error("element not found");
  await act(async () => { (el as HTMLElement).click(); });
  await flush();
};
const machine = (name: string) =>
  Array.from(document.querySelectorAll("[data-machine-name]")).find((b) => b.textContent === name);
const detail = () => document.querySelector('[data-testid="machine-detail"]');
const detailText = () => detail()?.textContent ?? "";
const button = (label: string) =>
  Array.from(detail()?.querySelectorAll("button") ?? []).find((b) => b.textContent?.trim() === label);
const render = async (servers: RemoteServer[]) => {
  mocked.getRemoteServers.mockResolvedValue(servers);
  await act(async () => { root.render(<RemoteServersSettings />); });
  await flush();
};
const setInput = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const submit = async (input: HTMLInputElement) => {
  await act(async () => { input.form!.requestSubmit(); });
  await flush();
};

beforeEach(() => {
  vi.resetAllMocks();
  mocked.getRemoteServerConnectToken.mockImplementation(async (id) => commandsFor(id));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("connect commands", () => {
  it("a late answer for one machine never shows under another", async () => {
    const pending: Record<string, () => void> = {};
    mocked.getRemoteServerConnectToken.mockImplementation((id) =>
      new Promise((resolve) => { pending[id] = () => resolve(commandsFor(id)); }));
    await render([makeServer("a", "alpha"), makeServer("b", "bravo")]);

    await click(machine("alpha"));
    await click(machine("bravo"));
    await act(async () => { pending.b(); });
    await act(async () => { pending.a(); });
    expect(detail()?.getAttribute("aria-label")).toBe("bravo");
    expect(detailText()).toContain("connect --token ••••en-b");
    expect(detailText()).not.toContain("en-a");
  });

  it("masks the token on screen and copies the whole command", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await render([makeServer("a", "alpha")]);
    await click(machine("alpha"));
    expect(detailText()).not.toContain("secret-token-a");
    await click(document.querySelector('[aria-label="Copy service command"]'));
    expect(writeText).toHaveBeenCalledWith("connect install --token secret-token-a");
  });

  it("a refused copy keeps the token masked until the user asks to see it", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) }, configurable: true,
    });
    await render([makeServer("a", "alpha")]);
    await click(machine("alpha"));
    await click(document.querySelector('[aria-label="Copy service command"]'));
    expect(detailText()).toContain("Couldn’t copy.");
    expect(detailText()).not.toContain("secret-token-a");
    await click(button("Show the full text, including the token"));
    expect(detailText()).toContain("connect install --token secret-token-a");
    await click(button("Hide the token"));
    expect(detailText()).not.toContain("secret-token-a");
  });

  it("a revealed token is masked again by a rotation or a copy that works", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    mocked.rotateRemoteServerConnectToken.mockResolvedValue(commandsFor("new"));
    const copy = () => click(document.querySelector('[aria-label="Copy service command"]'));
    const reveal = () => click(button("Show the full text, including the token"));
    await render([makeServer("a", "alpha")]);
    await click(machine("alpha"));
    await copy();
    await reveal();
    await click(button("Rotate token…"));
    await click(button("Rotate token"));
    expect(detailText()).toContain("connect install --token ••••-new");
    expect(detailText()).not.toContain("secret-token");

    await copy();
    await reveal();
    expect(detailText()).toContain("secret-token-new");
    writeText.mockResolvedValue(undefined);
    await copy();
    expect(writeText).toHaveBeenLastCalledWith("connect install --token secret-token-new");
    expect(detailText()).not.toContain("secret-token");
  });

  it("a machine that never connected can have its token rotated and revoked", async () => {
    mocked.rotateRemoteServerConnectToken.mockResolvedValue(commandsFor("new"));
    mocked.revokeRemoteServerConnectToken.mockResolvedValue({ success: true });
    await render([makeServer("a", "alpha")]);
    await click(machine("alpha"));
    await click(button("Rotate token…"));
    await click(button("Rotate token"));
    expect(detailText()).toContain("connect --token ••••-new");

    await click(button("Revoke token…"));
    await click(button("Revoke token"));
    expect(detailText()).not.toContain("connect --token");
    expect(detailText()).toContain("The token is revoked.");
    // No new token until the user asks for one.
    expect(mocked.getRemoteServerConnectToken).toHaveBeenCalledTimes(1);
    await click(button("Show command"));
    expect(mocked.getRemoteServerConnectToken).toHaveBeenCalledTimes(2);
  });

  it("doesn't mint a token for a connected machine until asked", async () => {
    await render([connected()]);
    await click(machine("alpha"));
    expect(mocked.getRemoteServerConnectToken).not.toHaveBeenCalled();
    await click(button("Show command"));
    expect(mocked.getRemoteServerConnectToken).toHaveBeenCalledExactlyOnceWith("a");
  });

  it("rotating asks first, then shows the new command", async () => {
    mocked.rotateRemoteServerConnectToken.mockResolvedValue(commandsFor("new"));
    await render([connected({ projects: [{ id: "p", name: "web", path: "/srv/web" }] })]);
    await click(machine("alpha"));
    await click(button("Show command"));
    await click(button("Rotate token…"));
    expect(mocked.rotateRemoteServerConnectToken).not.toHaveBeenCalled();
    await click(button("Rotate token"));
    expect(mocked.rotateRemoteServerConnectToken).toHaveBeenCalledExactlyOnceWith("a");
    expect(detailText()).toContain("connect --token ••••-new");
  });

  it("revoking hides the dead commands; a refusal stays in the question", async () => {
    mocked.revokeRemoteServerConnectToken.mockRejectedValueOnce(new Error("hub said no"));
    mocked.revokeRemoteServerConnectToken.mockResolvedValueOnce({ success: true });
    await render([connected({ projects: [{ id: "p", name: "web", path: "/srv/web" }] })]);
    await click(machine("alpha"));
    await click(button("Show command"));
    await click(button("Revoke token…"));
    await click(button("Revoke token"));
    expect(detailText()).toContain("hub said no");
    await click(button("Revoke token"));
    expect(detailText()).not.toContain("connect --token");
    expect(button("Show command")).toBeDefined();
  });
});

describe("delete", () => {
  it("names the projects to unlink first", async () => {
    await render([connected({
      status: "offline",
      projects: [{ id: "p", name: "web", path: "/srv/web" }, { id: "q", name: "api", path: "/srv/api" }],
    })]);
    await click(machine("alpha"));
    expect(detailText()).toContain("Unlink web and api in project settings first.");
    expect(detailText()).toContain("/srv/api");
    expect(button("Delete…")).toBeUndefined();
  });

  it("a connected machine has to be stopped first", async () => {
    await render([connected()]);
    await click(machine("alpha"));
    expect(detailText()).toContain("vibedeckx connect disable");
    expect(button("Delete…")).toBeUndefined();
  });

  it("an offline machine is deleted after confirming, and its details close", async () => {
    mocked.deleteRemoteServer.mockResolvedValue(undefined);
    await render([connected({ status: "offline" })]);
    await click(machine("alpha"));
    await click(button("Delete…"));
    expect(mocked.deleteRemoteServer).not.toHaveBeenCalled();
    await click(button("Delete alpha"));
    expect(mocked.deleteRemoteServer).toHaveBeenCalledExactlyOnceWith("a");
    expect(detail()).toBeNull();
  });

  it("the built-in machine offers neither delete nor its token", async () => {
    await render([connected({ builtin: true, hostname: "hub-host" })]);
    await click(machine("alpha"));
    expect(detailText()).toContain("hub-host");
    expect(detailText()).not.toContain("Delete machine");
    expect(button("Show command")).toBeUndefined();
  });
});

describe("name and access", () => {
  it("renames in place", async () => {
    mocked.updateRemoteServer.mockResolvedValue(connected({ name: "gpu-01" }));
    await render([connected()]);
    await click(machine("alpha"));
    await click(document.querySelector('[aria-label="Rename alpha"]'));
    const input = document.querySelector('[aria-label="Machine name"]') as HTMLInputElement;
    await setInput(input, "  gpu-01 ");
    await submit(input);
    expect(mocked.updateRemoteServer).toHaveBeenCalledExactlyOnceWith("a", { name: "gpu-01" });
    expect(machine("gpu-01")).toBeDefined();
  });

  it("saves an access level, and goes back to the stored one when refused", async () => {
    mocked.updateRemoteServer.mockRejectedValue(new Error("not allowed"));
    await render([connected()]);
    await click(machine("alpha"));
    const radio = (value: string) => detail()!.querySelector(`input[value="${value}"]`) as HTMLInputElement;
    await click(radio("exec"));
    expect(mocked.updateRemoteServer).toHaveBeenCalledExactlyOnceWith("a", { crossRemoteAccess: "exec" });
    expect(radio("off").checked).toBe(true);
    expect(detailText()).toContain("not allowed");
  });
});

describe("page", () => {
  it("ignores a connection test's answer that arrives after the machine went offline", async () => {
    let answer!: (result: { success: boolean }) => void;
    mocked.testRemoteServer.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    await render([connected()]);
    await click(machine("alpha"));
    await click(button("Test connection"));
    mocked.getRemoteServers.mockResolvedValue([connected({ status: "offline" })]);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await flush();
    await act(async () => { answer({ success: true }); });
    expect(detailText()).toContain("Offline");
    expect(detailText()).not.toContain("Reachable");
  });

  it("drops a connection test's result when the machine goes offline", async () => {
    mocked.testRemoteServer.mockResolvedValue({ success: true });
    await render([connected()]);
    await click(machine("alpha"));
    await click(button("Test connection"));
    expect(detailText()).toContain("Reachable");
    mocked.getRemoteServers.mockResolvedValue([connected({ status: "offline" })]);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await flush();
    expect(detailText()).toContain("Offline");
    expect(detailText()).not.toContain("Reachable");
  });

  it("a new machine opens on the commands to run there", async () => {
    await render([connected()]);
    mocked.createRemoteServer.mockResolvedValue(makeServer("n", "nova"));
    mocked.getRemoteServers.mockResolvedValue([connected(), makeServer("n", "nova")]);
    await click(Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Add machine"));
    const input = document.querySelector("#new-machine-name") as HTMLInputElement;
    await setInput(input, "nova");
    await submit(input);
    await flush();
    expect(detail()?.getAttribute("aria-label")).toBe("nova");
    expect(detailText()).toContain("Connect this machine");
    expect(container.textContent).toContain("1 of 2 connected");
  });

  it("Escape closes the details, but only cancels a rename in progress", async () => {
    await render([connected()]);
    await click(machine("alpha"));
    await click(document.querySelector('[aria-label="Rename alpha"]'));
    const escape = (el: Element) =>
      act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await escape(document.querySelector('[aria-label="Machine name"]')!);
    expect(detail()).not.toBeNull();
    expect(document.querySelector('[aria-label="Machine name"]')).toBeNull();
    await escape(machine("alpha")!);
    expect(detail()).toBeNull();
  });

  it("reads the hub's timestamps as UTC", () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
    expect(connectionText(makeServer("a", "alpha", { last_connected_at: twoHoursAgo }))).toBe("Offline, last connected 2h ago");
  });
});
