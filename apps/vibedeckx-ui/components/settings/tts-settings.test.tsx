// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TtsSettings as TtsSettingsData } from "@/lib/api";

const apiMock = vi.hoisted(() => ({ get: vi.fn(), voices: vi.fn(async () => []) }));

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  api: { getTtsSettings: apiMock.get, listTtsVoices: apiMock.voices, updateTtsSettings: vi.fn() },
}));

vi.mock("@/lib/tts/tts-player", () => ({
  ttsPlayer: { stopOwnersWithPrefix: vi.fn(), toggle: vi.fn(), invalidateSettings: vi.fn() },
  useTtsState: () => ({ status: "idle" }),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { TtsSettings } from "./tts-settings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// Radix Slider measures itself; jsdom has no ResizeObserver.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

function settings(credentialSource: "server" | "user", configured: boolean): TtsSettingsData {
  return {
    credentialSource,
    provider: "azure",
    voice: "en-US-AvaMultilingualNeural",
    rate: 1,
    configured,
    credentials: { azure: { apiKey: "", region: "" } },
    rateRange: { min: 0.5, max: 2 },
    providers: [
      {
        id: "azure",
        label: "Azure Speech",
        defaultVoice: "en-US-AvaMultilingualNeural",
        maxCharsPerRequest: 1500,
        configured,
        credentialFields: [
          { key: "apiKey", label: "API key", secret: true, fromEnv: true },
          { key: "region", label: "Region", secret: false, fromEnv: true },
        ],
      },
    ],
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  apiMock.get.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("TtsSettings credentials", () => {
  it("hosted mode shows no credential inputs", async () => {
    apiMock.get.mockResolvedValueOnce(settings("server", true));
    await act(async () => root.render(<TtsSettings />));
    expect(container.querySelector("#tts-azure-apiKey")).toBeNull();
    expect(container.querySelector("#tts-azure-region")).toBeNull();
    expect(container.textContent).toContain("Speed");
  });

  it("hosted mode without server credentials says speech isn't set up", async () => {
    apiMock.get.mockResolvedValueOnce(settings("server", false));
    await act(async () => root.render(<TtsSettings />));
    expect(container.textContent).toContain("isn't set up on this server");
    expect(container.querySelector("#tts-azure-apiKey")).toBeNull();
  });

  it("solo mode keeps the credential inputs", async () => {
    apiMock.get.mockResolvedValueOnce(settings("user", false));
    await act(async () => root.render(<TtsSettings />));
    expect(container.querySelector("#tts-azure-apiKey")).not.toBeNull();
    expect(container.querySelector("#tts-azure-region")).not.toBeNull();
  });
});
