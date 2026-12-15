/**
 * How many profiles get a Profiles-menu shortcut: ⌘1–⌘9 on macOS, Ctrl+1–9
 * elsewhere. A tenth primary profile still gets a top-level menu row, just no
 * digit.
 */
export const PROFILE_MENU_SHORTCUT_LIMIT = 9;

/**
 * Profiles not opened within this window (14 days) move out of the top-level
 * Profiles menu into an "Other Profiles" submenu unless they are active,
 * the startup default, or currently running in another instance.
 */
export const PROFILE_MENU_RECENCY_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

export type ProfileMenuEntry = {
  name: string;
  showInMenu: boolean;
  active?: boolean;
  default?: boolean;
  running?: boolean;
  lastUsed?: string;
};

export type ProfileMenuPartitionOptions = {
  now?: number;
  recencyWindowMs?: number;
};

/**
 * Whether `lastUsed` falls within the top-level Profiles-menu recency window.
 * A missing or unparseable timestamp means the profile has not been opened
 * recently. A timestamp slightly ahead of `now` (clock skew) still counts as
 * recent rather than stale.
 */
export function isProfileRecentlyUsed(
  lastUsed: string | undefined,
  now = Date.now(),
  recencyWindowMs = PROFILE_MENU_RECENCY_WINDOW_MS,
): boolean {
  if (!lastUsed) {
    return false;
  }
  const timestamp = Date.parse(lastUsed);
  if (Number.isNaN(timestamp)) {
    return false;
  }
  return now - timestamp <= recencyWindowMs;
}

/**
 * Partition profiles for the Profiles and Dock menus while preserving the
 * operator's order within each group:
 * - Profiles with `showInMenu === false` are omitted completely.
 * - `primary` holds the active profile, the startup default, any currently
 *   running profile, and any profile opened within the recency window.
 * - `other` holds remaining shown profiles so they stay reachable from a
 *   compact submenu without crowding the top-level menu or consuming shortcuts.
 */
export function partitionProfilesForMenu<T extends ProfileMenuEntry>(
  profiles: ReadonlyArray<T>,
  options?: ProfileMenuPartitionOptions,
): { primary: T[]; other: T[] } {
  const now = options?.now ?? Date.now();
  const recencyWindowMs =
    options?.recencyWindowMs ?? PROFILE_MENU_RECENCY_WINDOW_MS;
  const primary: T[] = [];
  const other: T[] = [];

  for (const profile of profiles) {
    if (!profile.showInMenu) {
      continue;
    }
    if (
      profile.active
      || profile.default
      || profile.running
      || isProfileRecentlyUsed(profile.lastUsed, now, recencyWindowMs)
    ) {
      primary.push(profile);
    } else {
      other.push(profile);
    }
  }

  return { primary, other };
}

/**
 * The shortcut digit each top-level profile takes, keyed by profile name.
 *
 * `profiles` must already be in the operator's order. A profile hidden from
 * the Profiles menu or relegated to "Other Profiles" takes no top-level row
 * and no digit, so the next primary profile takes its number. The application
 * menu and the Settings → Profiles rows both read this, so the digit a row
 * advertises is the one the menu binds.
 */
export function profileMenuShortcutDigits(
  profiles: ReadonlyArray<ProfileMenuEntry>,
  options?: ProfileMenuPartitionOptions,
): Map<string, number> {
  const { primary } = partitionProfilesForMenu(profiles, options);
  const digits = new Map<string, number>();
  for (const profile of primary) {
    if (digits.size >= PROFILE_MENU_SHORTCUT_LIMIT) {
      break;
    }
    digits.set(profile.name, digits.size + 1);
  }
  return digits;
}
