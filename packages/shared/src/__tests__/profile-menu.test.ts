import { describe, expect, it } from "vitest";
import {
  PROFILE_MENU_RECENCY_WINDOW_MS,
  PROFILE_MENU_SHORTCUT_LIMIT,
  isProfileRecentlyUsed,
  partitionProfilesForMenu,
  profileMenuShortcutDigits,
  type ProfileMenuEntry,
} from "../profile-menu";

const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT = new Date(NOW - 2 * DAY_MS).toISOString();
const STALE = new Date(NOW - 15 * DAY_MS).toISOString();

const shown = (
  name: string,
  options: Partial<ProfileMenuEntry> = {},
): ProfileMenuEntry => ({
  name,
  showInMenu: true,
  lastUsed: RECENT,
  ...options,
});
const hidden = (name: string): ProfileMenuEntry => ({
  name,
  showInMenu: false,
  lastUsed: RECENT,
});

describe("profileMenuShortcutDigits", () => {
  it("numbers shown recent profiles in the order given", () => {
    expect([
      ...profileMenuShortcutDigits([shown("work"), shown("default")], {
        now: NOW,
      }),
    ]).toEqual([
      ["work", 1],
      ["default", 2],
    ]);
  });

  it("gives hidden and stale profiles no digit and passes their numbers to the next primary profile", () => {
    expect([
      ...profileMenuShortcutDigits(
        [
          shown("default", { active: true, lastUsed: STALE }),
          hidden("scratch"),
          shown("old", { lastUsed: STALE }),
          shown("never", { lastUsed: undefined }),
          shown("work"),
        ],
        { now: NOW },
      ),
    ]).toEqual([
      ["default", 1],
      ["work", 2],
    ]);
  });

  it("stops at nine", () => {
    const profiles = Array.from({ length: 12 }, (_unused, index) =>
      shown(`p${index + 1}`),
    );

    const digits = profileMenuShortcutDigits(profiles, { now: NOW });

    expect(PROFILE_MENU_SHORTCUT_LIMIT).toBe(9);
    expect(digits.size).toBe(9);
    expect(digits.get("p9")).toBe(9);
    expect(digits.has("p10")).toBe(false);
  });
});

describe("partitionProfilesForMenu", () => {
  it("keeps active, default, running, and recently used profiles in primary and moves stale or never-opened ones to other", () => {
    const exactlyAtBoundary = new Date(
      NOW - PROFILE_MENU_RECENCY_WINDOW_MS,
    ).toISOString();
    const justPastBoundary = new Date(
      NOW - PROFILE_MENU_RECENCY_WINDOW_MS - 1,
    ).toISOString();

    const { primary, other } = partitionProfilesForMenu(
      [
        shown("active-old", { active: true, lastUsed: STALE }),
        shown("default-old", { default: true, lastUsed: undefined }),
        shown("running-old", { running: true, lastUsed: STALE }),
        shown("boundary-in", { lastUsed: exactlyAtBoundary }),
        shown("boundary-out", { lastUsed: justPastBoundary }),
        shown("never-opened", { lastUsed: undefined }),
        hidden("explicitly-hidden"),
      ],
      { now: NOW },
    );

    expect(primary.map((profile) => profile.name)).toEqual([
      "active-old",
      "default-old",
      "running-old",
      "boundary-in",
    ]);
    expect(other.map((profile) => profile.name)).toEqual([
      "boundary-out",
      "never-opened",
    ]);
  });

  it("treats invalid timestamps as stale and future timestamps (clock skew) as recent", () => {
    expect(isProfileRecentlyUsed("not-a-date", NOW)).toBe(false);
    expect(isProfileRecentlyUsed(undefined, NOW)).toBe(false);
    expect(
      isProfileRecentlyUsed(new Date(NOW + 60_000).toISOString(), NOW),
    ).toBe(true);
  });
});
