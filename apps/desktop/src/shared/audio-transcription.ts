import type {
  DesktopAppleSpeechAvailability,
  DesktopAppleSpeechStatus,
  DesktopAudioTranscriptionProvider,
} from "@pwragent/shared/contracts/settings";

export const DICTATION_START_CHANNEL = "dictation:start";
export const DICTATION_AUDIO_CHANNEL = "dictation:audio";
export const DICTATION_FINISH_CHANNEL = "dictation:finish";
export const DICTATION_CANCEL_CHANNEL = "dictation:cancel";
export const DICTATION_EVENT_CHANNEL = "dictation:event";
export const DICTATION_INSTALL_APPLE_ASSETS_CHANNEL = "dictation:install-apple-assets";
export const DICTATION_RATE = 24_000;
export const DICTATION_BATCH_SAMPLES = 2_400;
export const DICTATION_PRICE = "$0.017 per minute ($1.02 per hour)";

export type ActiveDictationProvider = "apple" | "openai";

export function resolveActiveDictationProvider(options: {
  enabled?: boolean;
  provider?: DesktopAudioTranscriptionProvider;
  appleAvailability?: DesktopAppleSpeechAvailability;
  hasOpenAiKey?: boolean;
}): ActiveDictationProvider | undefined {
  if (options.enabled === false) return undefined;
  const provider = options.provider ?? "auto";
  const appleReady = options.appleAvailability === "ready";
  const openaiReady = Boolean(options.hasOpenAiKey);
  if (provider === "apple") return appleReady ? "apple" : undefined;
  if (provider === "openai") return openaiReady ? "openai" : undefined;
  if (appleReady) return "apple";
  if (openaiReady) return "openai";
  return undefined;
}

export type DictationEvent = { id: string } & (
  // The provider connection is open, so the microphone may start while the
  // transcription session is still being configured.
  | { kind: "connecting"; provider?: ActiveDictationProvider }
  | { kind: "delta"; text: string }
  | { kind: "volatile"; text: string }
  | { kind: "preview"; text: string }
  | { kind: "error"; message: string }
);
export type DictationApi = {
  start: (id: string) => Promise<void>;
  audio: (id: string, pcm: Uint8Array) => Promise<void>;
  finish: (id: string) => Promise<string>;
  cancel: (id: string) => Promise<void>;
  installAppleAssets?: () => Promise<DesktopAppleSpeechStatus>;
  onEvent: (listener: (event: DictationEvent) => void) => () => void;
};
