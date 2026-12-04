import type { TtsVoice } from "./types.js";

/**
 * The Azure voices a user can pick — the picker shows exactly this list and
 * the server accepts no other id.
 *
 * Why a fixed catalog instead of Azure's `voices/list`: that list returns
 * every voice of the region (hundreds), and shows only a few of the Dragon HD
 * Omni voices that actually exist. Only names verified against the live
 * service belong here — Azure fails a request naming a voice it does not have
 * instead of falling back.
 *
 * Agent replies come in a language not known ahead of time, often mixed, so
 * every voice here is Dragon HD Omni: each speaks every language and switches
 * on its own, so the picker shows one flat list rather than grouping by
 * language. Labels carry no accent: Azure tags none, and the en-US voices are
 * echo-read's "Original" catalog (convex/lib/tts/voices.ts
 * STANDARD_AZURE_VOICES), picked there as the most general voices by listening
 * to each read seven languages, accent not a criterion. The Chinese personas
 * come from its zh catalog (their other languages are not audition-verified).
 * Default first.
 */
export const AZURE_VOICES: readonly TtsVoice[] = [
  { id: "zh-CN-Xiaoxiao:DragonHDOmniLatestNeural", label: "晓晓 Xiaoxiao · female", locale: "zh-CN" },
  { id: "zh-CN-Yunxi:DragonHDOmniLatestNeural", label: "云希 Yunxi · male", locale: "zh-CN" },
  { id: "zh-CN-Xiaohan:DragonHDOmniLatestNeural", label: "晓涵 Xiaohan · female", locale: "zh-CN" },
  { id: "zh-CN-Yunfeng:DragonHDOmniLatestNeural", label: "云枫 Yunfeng · male", locale: "zh-CN" },
  // `en-us-ava` / `en-us-emma` are lower case in Azure's own list; kept as is.
  { id: "en-us-ava:DragonHDOmniLatestNeural", label: "Ava · female", locale: "en-US" },
  { id: "en-US-Andrew:DragonHDOmniLatestNeural", label: "Andrew · male", locale: "en-US" },
  { id: "en-US-Caleb:DragonHDOmniLatestNeural", label: "Caleb · male", locale: "en-US" },
  { id: "en-US-Dana:DragonHDOmniLatestNeural", label: "Dana · female", locale: "en-US" },
  { id: "en-US-Lewis:DragonHDOmniLatestNeural", label: "Lewis · male", locale: "en-US" },
  { id: "en-us-emma:DragonHDOmniLatestNeural", label: "Emma · female", locale: "en-US" },
].map((voice) => ({ ...voice, multilingual: true }));

const AZURE_VOICE_IDS = new Set(AZURE_VOICES.map((voice) => voice.id));

export function isAzureCatalogVoice(voice: string): boolean {
  return AZURE_VOICE_IDS.has(voice);
}
