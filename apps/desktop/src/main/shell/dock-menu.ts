import type { DesktopPwrAgentProfileSummary } from "@pwragent/shared/contracts/settings";
import { partitionProfilesForMenu } from "@pwragent/shared/profile-menu";
import type { MenuItemConstructorOptions } from "electron";

export type DockMenuProfile = Pick<
  DesktopPwrAgentProfileSummary,
  "name" | "displayName" | "lastUsed" | "active" | "default" | "showInMenu" | "running"
>;

/**
 * The Dock's Open Profile submenu follows the Profiles menu: `profiles`
 * arrives in the operator's order from Settings → Profiles, a profile
 * switched out of the Profiles menu takes no row here either, and profiles
 * not opened recently move into an "Other Profiles" submenu.
 */
export function buildDockProfileMenuTemplate<T extends DockMenuProfile>(
  profiles: readonly T[],
  openProfile: (profile: string) => void | Promise<void>,
  options?: { now?: number },
): MenuItemConstructorOptions[] {
  if (profiles.length === 0) {
    return [
      {
        label: "Open Profile",
        submenu: [
          {
            label: "No Profiles Found",
            enabled: false,
          },
        ],
      },
    ];
  }

  const { primary, other } = partitionProfilesForMenu(
    profiles,
    options?.now === undefined ? undefined : { now: options.now },
  );
  // Every profile switched off is a choice, not an empty state: say nothing
  // rather than "No Profiles Found" over profiles that exist.
  if (primary.length === 0 && other.length === 0) {
    return [];
  }

  const submenu: MenuItemConstructorOptions[] = primary.map((profile) => ({
    label: profile.displayName || profile.name,
    type: "checkbox",
    checked: profile.active,
    click: () => {
      void openProfile(profile.name);
    },
  }));
  if (other.length > 0) {
    if (submenu.length > 0) {
      submenu.push({ type: "separator" });
    }
    submenu.push({
      label: "Other Profiles",
      submenu: other.map((profile) => ({
        label: profile.displayName || profile.name,
        click: () => {
          void openProfile(profile.name);
        },
      })),
    });
  }

  return [
    {
      label: "Open Profile",
      submenu,
    },
  ];
}
