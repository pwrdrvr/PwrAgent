import { describe, expect, it, vi } from "vitest";
import type { DesktopPwrAgentProfileSummary } from "@pwragent/shared/contracts/settings";
import { buildDockProfileMenuTemplate } from "../shell/dock-menu";

function summary(
  name: string,
  options: Partial<DesktopPwrAgentProfileSummary> = {},
): DesktopPwrAgentProfileSummary {
  return {
    active: false,
    canDelete: true,
    codexProfile: {
      codexHome: `/tmp/codex-${name}`,
      displayName: name,
      exists: true,
      hasAuthFile: true,
      hasConfigFile: true,
      name,
      selected: true,
      source: "directory",
    },
    default: false,
    lastUsed: new Date().toISOString(),
    name,
    profileDir: `/tmp/${name}`,
    showInMenu: true,
    ...options,
  };
}

describe("Dock profile menu", () => {
  it("lists profiles and opens the selected profile", () => {
    const openProfile = vi.fn();
    const now = Date.UTC(2026, 11, 15, 12, 0, 0);
    const recent = new Date(now - 60_000).toISOString();
    const template = buildDockProfileMenuTemplate(
      [
        {
          active: true,
          canDelete: false,
          codexProfile: {
            codexHome: "/tmp/codex-default",
            displayName: "Default",
            exists: true,
            hasAuthFile: true,
            hasConfigFile: true,
            name: "default",
            selected: true,
            source: "default",
          },
          default: true,
          displayName: "Personal",
          lastUsed: recent,
          name: "personal",
          profileDir: "/tmp/personal",
          showInMenu: true,
        },
        {
          active: false,
          canDelete: true,
          codexProfile: {
            codexHome: "/tmp/codex-work",
            displayName: "Work",
            exists: true,
            hasAuthFile: true,
            hasConfigFile: true,
            name: "work",
            selected: true,
            source: "directory",
          },
          default: false,
          lastUsed: recent,
          name: "work",
          profileDir: "/tmp/work",
          showInMenu: true,
        },
      ],
      openProfile,
      { now },
    );

    expect(template).toHaveLength(1);
    expect(template[0]?.label).toBe("Open Profile");
    expect(template[0]?.submenu).toEqual([
      expect.objectContaining({
        checked: true,
        label: "Personal",
        type: "checkbox",
      }),
      expect.objectContaining({
        checked: false,
        label: "work",
        type: "checkbox",
      }),
    ]);

    const firstItem = Array.isArray(template[0]?.submenu)
      ? template[0].submenu[0]
      : undefined;
    if (!firstItem || typeof firstItem === "string") {
      throw new Error("expected a profile menu item");
    }
    firstItem.click?.({} as never, {} as never, {} as never);
    expect(openProfile).toHaveBeenCalledWith("personal");
  });

  it("follows the Profiles menu: given order, hidden profiles left out", () => {
    const template = buildDockProfileMenuTemplate(
      [
        summary("work"),
        summary("scratch", { showInMenu: false }),
        summary("personal", { active: true }),
      ],
      vi.fn(),
    );

    const submenu = Array.isArray(template[0]?.submenu)
      ? template[0].submenu
      : [];
    expect(submenu.map((item) => item.label)).toEqual(["work", "personal"]);
  });

  it("offers no Open Profile item when every profile is switched off", () => {
    expect(
      buildDockProfileMenuTemplate(
        [summary("scratch", { active: true, showInMenu: false })],
        vi.fn(),
      ),
    ).toEqual([]);
  });

  it("keeps the submenu visible when there are no profiles", () => {
    const template = buildDockProfileMenuTemplate([], vi.fn());

    expect(template[0]?.submenu).toEqual([
      {
        enabled: false,
        label: "No Profiles Found",
      },
    ]);
  });

  it("moves stale profiles into an Other Profiles submenu", () => {
    const now = Date.UTC(2026, 11, 15, 12, 0, 0);
    const stale = new Date(now - 21 * 24 * 60 * 60 * 1000).toISOString();
    const recent = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
    const openProfile = vi.fn();

    const template = buildDockProfileMenuTemplate(
      [
        summary("default", { active: true, default: true, lastUsed: stale }),
        summary("recent", { lastUsed: recent }),
        summary("old", { lastUsed: stale }),
      ],
      openProfile,
      { now },
    );

    const submenu = Array.isArray(template[0]?.submenu)
      ? template[0].submenu
      : [];
    expect(submenu.map((item) => (item.type === "separator" ? "---" : item.label))).toEqual([
      "default",
      "recent",
      "---",
      "Other Profiles",
    ]);
    const otherSub = Array.isArray(submenu[3]?.submenu) ? submenu[3].submenu : [];
    expect(otherSub.map((item) => item.label)).toEqual(["old"]);
    otherSub[0]?.click?.({} as never, {} as never, {} as never);
    expect(openProfile).toHaveBeenCalledWith("old");
  });
});
