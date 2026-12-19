// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatProviderConfig } from "@/lib/api";

const apiMock = vi.hoisted(() => ({
  get: vi.fn(),
  update: vi.fn(),
}));

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  api: {
    getChatProviderSettings: apiMock.get,
    updateChatProviderSettings: apiMock.update,
  },
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ChatProviderSettings } from "./chat-provider-settings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const platformConfig = (): ChatProviderConfig => ({
  scope: "platform",
  apiKeys: { deepseek: "", openrouter: "", gateway: "" },
  main: { provider: "gateway", model: "anthropic/claude-sonnet-5" },
  fast: { provider: "gateway", model: "google/gemini-flash" },
  envKeyProviders: ["gateway", "deepseek"],
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  apiMock.get.mockReset();
  apiMock.update.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function button(label: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim() === label);
}

function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("ChatProviderSettings", () => {
  it("a failed load shows an error with no key inputs and no Save", async () => {
    apiMock.get.mockRejectedValueOnce(new Error("Service unavailable"));
    await act(async () => root.render(<ChatProviderSettings />));

    expect(container.textContent).toContain("Service unavailable");
    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(button("Save")).toBeUndefined();

    apiMock.get.mockResolvedValueOnce(platformConfig());
    await act(async () => button("Retry")!.click());
    expect(container.textContent).toContain("Platform model");
    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(button("Save")).toBeDefined();
  });

  it("saving after editing only the fast model sends only fast", async () => {
    apiMock.get.mockResolvedValueOnce(platformConfig());
    apiMock.update.mockImplementation(async (payload: Partial<ChatProviderConfig>) => ({
      ...platformConfig(),
      main: { provider: "gateway", model: "anthropic/claude-opus-5" }, // another admin's newer main
      ...payload,
    }));
    await act(async () => root.render(<ChatProviderSettings />));

    const fastInput = container.querySelector<HTMLInputElement>('input[aria-label="Fast model"]')!;
    await act(async () => typeInto(fastInput, "openai/gpt-mini"));
    await act(async () => button("Save")!.click());

    expect(apiMock.update).toHaveBeenCalledTimes(1);
    expect(apiMock.update.mock.calls[0][0]).toEqual({
      fast: { provider: "gateway", model: "openai/gpt-mini" },
    });
    // The form adopts the server's current main, not its stale copy.
    const mainInput = container.querySelector<HTMLInputElement>('input[aria-label="Main model"]')!;
    expect(mainInput.value).toBe("anthropic/claude-opus-5");
  });
});
