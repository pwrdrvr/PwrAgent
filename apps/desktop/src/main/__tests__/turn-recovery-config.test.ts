import { describe, expect, it } from "vitest";
import {
  desktopSettingsPatchToEdits,
  parseDesktopSettingsToml,
} from "../settings/desktop-config";
import { applyTomlEdits } from "../settings/toml-editor";

describe("turn recovery config.toml persistence", () => {
  it("parses and writes [general.turn_recovery] while preserving unrelated keys and comments", () => {
    const initial = [
      "# Operator notes",
      "[general]",
      "notifications_enabled = true",
      "",
    ].join("\n");

    const edits = desktopSettingsPatchToEdits({
      general: {
        turnRecovery: {
          rateLimitAutoContinue: true,
          transientErrorAutoRetry: false,
        },
      },
    });
    const updated = applyTomlEdits(initial, edits);

    expect(updated).toContain("# Operator notes");
    expect(updated).toContain("notifications_enabled = true");
    expect(updated).toContain("rate_limit_auto_continue = true");
    expect(updated).toContain("transient_error_auto_retry = false");

    const parsed = parseDesktopSettingsToml(updated, "/tmp/config.toml");
    expect(parsed.general?.turnRecovery).toEqual({
      rateLimitAutoContinue: true,
      transientErrorAutoRetry: false,
    });
    expect(parsed.general?.notificationsEnabled).toBe(true);
  });

  it("omits turnRecovery when unset in a blank config", () => {
    const parsed = parseDesktopSettingsToml("", "/tmp/config.toml");
    expect(parsed.general?.turnRecovery).toBeUndefined();
  });
});
