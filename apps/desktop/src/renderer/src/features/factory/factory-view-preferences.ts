/**
 * Window-local viewing preferences for the Factory window.
 * Viewing state, not profile configuration — stored in localStorage rather
 * than config.toml or SQLite so two Factory windows can inspect Queue, Board
 * (Kanban / Timeline), Backlog, and project scope independently.
 *
 * Legacy `"list"` preferences migrate cleanly to `"kanban"` on read.
 */
import { normalizeFactoryScopeFilter, type FactoryScopeFilter } from "./factory-scope-filter";

export type FactoryHomeView = "queue" | "board" | "backlog";
export type FactoryViewMode = "kanban" | "timeline";

export interface FactoryViewPreferences {
  homeView: FactoryHomeView;
  viewMode: FactoryViewMode;
  /** The single project in view, or "all". Kept for windows that predate `scopeFilter`. */
  scope: "all" | string;
  /** Which projects are shown or hidden; absent when every project is shown. */
  scopeFilter?: FactoryScopeFilter;
  /** Legacy preference kept for backwards compatibility; bots are now hidden by default unless opted in via `showBotsByScope`. */
  hideBotsByScope?: Record<string, boolean>;
  /** Opt-in to show unowned bot-authored PRs per scope. Default: false (hidden). */
  showBotsByScope?: Record<string, boolean>;
  /** Opt-in to show unowned other-developer PRs per scope. Default: false (hidden). */
  showOtherAuthorsByScope?: Record<string, boolean>;
}

export const DEFAULT_FACTORY_VIEW_PREFERENCES: FactoryViewPreferences = {
  homeView: "queue",
  viewMode: "kanban",
  scope: "all",
  hideBotsByScope: {},
  showBotsByScope: {},
  showOtherAuthorsByScope: {},
};

const STORAGE_KEY = "pwragent.factory.viewPreferences";
const RECENT_PROJECTS_STORAGE_KEY = "pwragent.factory.recentProjects";
const MAX_RECENT_PROJECTS = 50;
const VERSION = 3;

type StoredPreferences = Partial<{
  homeView: string;
  viewMode: string;
  scope: string;
  scopeFilter: Partial<FactoryScopeFilter>;
  hideBotsByScope: Record<string, unknown>;
  showBotsByScope: Record<string, unknown>;
  showOtherAuthorsByScope: Record<string, unknown>;
  version: number;
}>;

function readBooleanScopeMap(raw: Record<string, unknown> | undefined): Record<string, boolean> {
  const result: Record<string, boolean> = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === "boolean") result[key] = value;
    }
  }
  return result;
}

export function readFactoryViewPreferences(): FactoryViewPreferences {
  if (typeof window === "undefined") return DEFAULT_FACTORY_VIEW_PREFERENCES;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_FACTORY_VIEW_PREFERENCES;
    const parsed = JSON.parse(raw) as StoredPreferences;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return DEFAULT_FACTORY_VIEW_PREFERENCES;
    }
    const homeView: FactoryHomeView = parsed.homeView === "queue" || parsed.homeView === "board" || parsed.homeView === "backlog"
      ? parsed.homeView
      : DEFAULT_FACTORY_VIEW_PREFERENCES.homeView;
    // Migrate retired "list" preference cleanly to "kanban".
    const viewMode: FactoryViewMode = parsed.viewMode === "timeline"
      ? "timeline"
      : "kanban";
    const scope = typeof parsed.scope === "string" && parsed.scope.trim().length > 0
      ? parsed.scope
      : DEFAULT_FACTORY_VIEW_PREFERENCES.scope;
    const hideBotsByScope = readBooleanScopeMap(parsed.hideBotsByScope);
    const showBotsByScope = readBooleanScopeMap(parsed.showBotsByScope);
    const showOtherAuthorsByScope = readBooleanScopeMap(parsed.showOtherAuthorsByScope);
    const scopeFilter = parsed.scopeFilter && typeof parsed.scopeFilter === "object" && !Array.isArray(parsed.scopeFilter)
      ? normalizeFactoryScopeFilter(parsed.scopeFilter)
      : undefined;
    return {
      homeView,
      viewMode,
      scope,
      ...(scopeFilter ? { scopeFilter } : {}),
      ...(Object.keys(hideBotsByScope).length > 0 ? { hideBotsByScope } : {}),
      ...(Object.keys(showBotsByScope).length > 0 ? { showBotsByScope } : {}),
      ...(Object.keys(showOtherAuthorsByScope).length > 0 ? { showOtherAuthorsByScope } : {}),
    };
  } catch {
    return DEFAULT_FACTORY_VIEW_PREFERENCES;
  }
}

export function writeFactoryViewPreferences(next: Partial<FactoryViewPreferences>): void {
  if (typeof window === "undefined") return;
  try {
    const merged: FactoryViewPreferences = {
      ...readFactoryViewPreferences(),
      ...next,
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...merged, version: VERSION }));
  } catch {
    // View preferences are disposable; losing them falls back to defaults.
  }
}

export function readRecentFactoryProjectKeys(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(RECENT_PROJECTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      .slice(0, MAX_RECENT_PROJECTS);
  } catch {
    return [];
  }
}

export function recordRecentFactoryProjectKey(projectKey: string): string[] {
  const trimmed = projectKey.trim();
  const current = readRecentFactoryProjectKeys();
  if (!trimmed || trimmed === "all") return current;
  const next = [trimmed, ...current.filter((key) => key !== trimmed)].slice(0, MAX_RECENT_PROJECTS);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(RECENT_PROJECTS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Recent project ordering is disposable.
    }
  }
  return next;
}
