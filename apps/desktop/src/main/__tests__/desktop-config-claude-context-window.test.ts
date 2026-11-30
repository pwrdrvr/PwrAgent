import { describe, expect, it } from "vitest";
import type { ClaudeContextWindowSetting } from "@pwragent/shared/contracts/settings";
import {
  desktopSettingsPatchToEdits,
  parseDesktopSettingsToml,
} from "../settings/desktop-config";
import { applyTomlEdits, parseTomlTables } from "../settings/toml-editor";

const save = (existing: string, claudeContextWindow: ClaudeContextWindowSetting): string =>
  applyTomlEdits(
    existing,
    desktopSettingsPatchToEdits({ models: { claudeContextWindow } }, parseTomlTables(existing, "test.toml")),
  );

describe("desktop config Claude context window", () => {
  it("writes [models.claude] context_window and reads it back", () => {
    const written = save("", "standard");
    expect(written).toContain("[models.claude]\ncontext_window = \"standard\"");
    expect(parseDesktopSettingsToml(written, "test.toml").models?.claude).toEqual({ contextWindow: "standard" });
    expect(parseDesktopSettingsToml(save(written, "1m"), "test.toml").models?.claude).toEqual({ contextWindow: "1m" });
  });

  it("keeps the rest of [models] and ignores a value it does not know", () => {
    const existing = "[models]\naudio_transcription_enabled = false\n\n[models.claude]\ncontext_window = \"huge\"\n";
    const parsed = parseDesktopSettingsToml(existing, "test.toml");
    expect(parsed.models?.claude?.contextWindow).toBeUndefined();
    expect(parsed.models?.audioTranscriptionEnabled).toBe(false);
    expect(save(existing, "standard")).toContain("audio_transcription_enabled = false");
  });
});
