import { SETTINGS_NAV_GROUPS, type SettingsSection } from "./settings-nav";

/** One Settings page: a section, and the sub-screen inside it if any. */
export interface SettingsRoute {
  section: SettingsSection;
  sub?: string;
}

/**
 * Where the operator was when Settings last closed in this window. Settings
 * unmounts on close, so this lives with the window (`useSettingsRouteRequests`)
 * and the screen writes it as the operator moves. Nothing is persisted: a
 * restart opens General.
 */
export interface SettingsResumeMemory {
  route?: SettingsRoute;
  openGroups: Partial<Record<SettingsSection, boolean>>;
  /** Pane scroll, tagged with the page it belongs to. */
  scroll?: { pageKey: string; top: number };
}

export function createSettingsResumeMemory(): SettingsResumeMemory {
  return { openGroups: {} };
}

export interface SettingsOpeningState {
  route: SettingsRoute;
  openGroups: Partial<Record<SettingsSection, boolean>>;
  /** Pane scroll to restore, when the page is the one that was left. */
  scrollTop?: number;
}

/**
 * Where Settings opens. A caller that names a page (a notice's "Open Codex
 * settings", a ⌘K Settings result, a deep link) gets that page. A plain open
 * (the gear, ⌘,, the app menu) resumes the page that was showing, with its
 * scroll and the nav groups as they were. Either way the group holding the
 * page is open: an active row behind a closed caret reads as a dead nav.
 */
export function settingsOpeningState(
  memory: SettingsResumeMemory,
  target: SettingsRoute | undefined,
  pageKey: (route: SettingsRoute) => string,
): SettingsOpeningState {
  const route = target ?? memory.route ?? { section: "general" };
  const openGroups = SETTINGS_NAV_GROUPS.has(route.section)
    ? { ...memory.openGroups, [route.section]: true }
    : { ...memory.openGroups };
  const scroll = memory.scroll;
  const resumesScroll = target === undefined
    && scroll !== undefined
    && scroll.top > 0
    && scroll.pageKey === pageKey(route);
  return resumesScroll ? { route, openGroups, scrollTop: scroll.top } : { route, openGroups };
}
