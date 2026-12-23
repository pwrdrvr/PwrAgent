import { describe, expect, it } from "vitest";
import { desktopSettingsPatchToEdits, parseDesktopSettingsToml } from "../settings/desktop-config";
import { applyTomlEdits, parseTomlTables } from "../settings/toml-editor";

function save(original: string, baseDirectory: string | null): string {
  return applyTomlEdits(
    original,
    desktopSettingsPatchToEdits({ worktrees: { baseDirectory } }, parseTomlTables(original, "test.toml")),
  );
}

describe("worktree folder configuration", () => {
  it("writes base_directory beside storage and removes it to return to the home folder", () => {
    const original = '# Keep this comment\n[worktrees]\nstorage = "user-home"\n';
    const saved = save(original, "/Volumes/Dev");
    expect(saved).toContain("# Keep this comment");
    expect(saved).toMatch(/\[worktrees\][\s\S]*storage = "user-home"[\s\S]*base_directory = "\/Volumes\/Dev"/);
    expect(parseDesktopSettingsToml(saved, "test.toml").worktrees).toMatchObject({
      storage: "user-home",
      baseDirectory: "/Volumes/Dev",
    });

    const cleared = save(saved, null);
    expect(cleared).not.toContain("base_directory");
    expect(cleared).toContain('storage = "user-home"');
    expect(parseDesktopSettingsToml(cleared, "test.toml").worktrees?.baseDirectory).toBeUndefined();
  });

  it("ignores the retired Codex switch, keeping it marked for older clients while a folder is set", () => {
    for (const legacy of ["true", "false"]) {
      const original = `[worktrees]\nbase_directory = "/Volumes/Dev"\nbase_directory_includes_codex = ${legacy}\n`;
      expect(parseDesktopSettingsToml(original, "test.toml").worktrees).not.toHaveProperty("baseDirectoryIncludesCodex");
      const saved = save(save(original, "/Volumes/Other"), "/Volumes/Third");
      expect(saved).toContain(`base_directory_includes_codex = ${legacy}`);
      expect(saved.match(/pwragent-legacy-settings key=base_directory_includes_codex shape=boolean/g)).toHaveLength(1);
      expect(save(saved, null)).not.toContain("base_directory");
    }
  });

  it("never writes the retired Codex switch to a config without it", () => {
    expect(save("[worktrees]\n", "/Volumes/Dev")).not.toContain("includes_codex");
  });

  it("ignores a relative or non-string folder", () => {
    expect(parseDesktopSettingsToml('[worktrees]\nbase_directory = "Dev"\n', "test.toml").worktrees?.baseDirectory)
      .toBeUndefined();
    expect(parseDesktopSettingsToml("[worktrees]\nbase_directory = 7\n", "test.toml").worktrees?.baseDirectory)
      .toBeUndefined();
  });
});
