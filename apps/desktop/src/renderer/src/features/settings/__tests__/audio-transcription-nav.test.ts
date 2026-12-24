import { expect, it } from "vitest";
import type {
  DesktopAppleSpeechAvailability,
  DesktopAudioTranscriptionProvider,
  DesktopSettingsSnapshot,
} from "@pwragent/shared/contracts/settings";
import { describeAudioTranscriptionIndexRow } from "../../../../../shared/audio-transcription";
import { AUDIO_TRANSCRIPTION_FOCUS, modelServiceEntries } from "../provider-kinds";

type Inputs = {
  enabled: boolean | undefined;
  provider: DesktopAudioTranscriptionProvider | undefined;
  apple: DesktopAppleSpeechAvailability | undefined;
  hasKey: boolean;
};

// Only the fields this row reads.
function nav({ enabled, provider, apple, hasKey }: Inputs) {
  const snapshot = {
    models: {
      ...(enabled === undefined ? {} : { audioTranscriptionEnabled: { value: enabled, source: "config" } }),
      ...(provider === undefined ? {} : { audioTranscriptionProvider: { value: provider, source: "config" } }),
      ...(apple === undefined
        ? {}
        : { audioTranscriptionAppleStatus: { availability: apple, locales: [], supportedLocales: [] } }),
      audioTranscriptionApiKey: { configured: hasKey, source: hasKey ? "config" : "unset", writable: true },
    },
  } as unknown as DesktopSettingsSnapshot;
  return modelServiceEntries(snapshot).find((entry) => entry.focus === AUDIO_TRANSCRIPTION_FOCUS)?.nav;
}

const CASES: Inputs[] = [undefined, true, false].flatMap((enabled) =>
  ([undefined, "auto", "apple", "openai"] as const).flatMap((provider) =>
    ([undefined, "ready", "assets-missing", "needs-macos-26", "unsupported", "unavailable"] as const).flatMap((apple) =>
      [true, false].map((hasKey) => ({ enabled, provider, apple, hasKey })))));

// Oracle: the row is green exactly when the microphone has an engine to use.
// Apple Speech needs no key, so a missing key says nothing while it is in use.
it("shows Audio transcription green exactly when an engine is ready, and names the local one", () => {
  for (const inputs of CASES) {
    const label = JSON.stringify(inputs);
    const state = nav(inputs);
    const on = inputs.enabled !== false;
    const local = on && inputs.provider !== "openai" && inputs.apple === "ready";
    const hosted = on && !local && inputs.provider !== "apple" && inputs.hasKey;
    expect(state?.dot, label).toBe(local || hosted ? "ok" : "off");
    expect(state?.chip === "local", label).toBe(local);
    // The dot is aria-hidden, so any state but green names itself.
    if (state?.dot !== "ok") expect(state?.chip, label).toBeTruthy();
    // A key cannot help while only Apple Speech may run.
    if (inputs.provider === "apple") expect(state?.chip, label).not.toBe("no key");
    // The AI Providers page's row agrees.
    const row = describeAudioTranscriptionIndexRow({
      enabled: inputs.enabled,
      provider: inputs.provider,
      appleAvailability: inputs.apple,
      hasOpenAiKey: inputs.hasKey,
    });
    expect(state?.dot === "ok", label).toBe(row.chipKind === "ok");
    expect(state?.chip === "no key", label).toBe(row.chip === "No API key");
    expect(state?.chip === "no model", label).toBe(row.chip === "Model needed");
  }
});

it("shows Automatic with Apple Speech ready and no key as local", () => {
  expect(nav({ enabled: true, provider: "auto", apple: "ready", hasKey: false }))
    .toEqual({ dot: "ok", chip: "local" });
});
