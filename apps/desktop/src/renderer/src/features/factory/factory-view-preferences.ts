/**
 * Window-local viewing preferences for the Factory board.
 * Viewing state, not profile configuration — stored in localStorage rather
 * than config.toml or SQLite so two Factory windows can inspect Kanban,
 * List, and Timeline independently.
 */
export type FactoryViewMode = "kanban" | "list" | "timeline";

export interface FactoryViewPreferences {
  viewMode: FactoryViewMode;
}

export const DEFAULT_FACTORY_VIEW_PREFERENCES: FactoryViewPreferences = {
  viewMode: "kanban",
};

const STORAGE_KEY = "pwragent.factory.viewPreferences";
const VERSION = 1;

type StoredPreferences = Partial<FactoryViewPreferences> & { version?: number };

export function readFactoryViewPreferences(): FactoryViewPreferences {
  if (typeof window === "undefined") return DEFAULT_FACTORY_VIEW_PREFERENCES;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_FACTORY_VIEW_PREFERENCES;
    const parsed = JSON.parse(raw) as StoredPreferences;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return DEFAULT_FACTORY_VIEW_PREFERENCES;
    }
    return {
      viewMode: parsed.viewMode === "kanban" || parsed.viewMode === "list" || parsed.viewMode === "timeline"
        ? parsed.viewMode
        : DEFAULT_FACTORY_VIEW_PREFERENCES.viewMode,
    };
  } catch {
    return DEFAULT_FACTORY_VIEW_PREFERENCES;
  }
}

export function writeFactoryViewPreferences(next: FactoryViewPreferences): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...next, version: VERSION }));
  } catch {
    // View preferences are disposable; losing them falls back to Kanban.
  }
}
