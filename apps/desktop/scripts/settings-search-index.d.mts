import type { SettingsSearchIndexEntry } from "../src/renderer/src/features/settings/settings-search";

export const SETTINGS_SEARCH_INDEX_PATH: string;
export const UNSEARCHED_COMPONENTS: Record<string, string>;
export const DATA_NAMED_COMPONENTS: Record<string, string>;
export function buildSettingsSearchIndex(): {
  entries: SettingsSearchIndexEntry[];
  problems: string[];
};
export function renderSettingsSearchIndexModule(entries: readonly SettingsSearchIndexEntry[]): string;
