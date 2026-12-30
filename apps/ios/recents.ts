import type { CodexSpeed } from "../../packages/shared/src/codex-speed";
import type { LaunchPicks } from "./launch";
import type { ConnectBackendOption, ConnectLaunchModel } from "./todos";

/** The settings a new thread started with. A provider that lists no models has none to name. */
export type Recent = { backend: string; model?: string; effort?: string; speed?: CodexSpeed; at: number };

/** A recent that one computer can start as it is. */
export type RecentRow = { backend: ConnectBackendOption; model?: ConnectLaunchModel; picks: LaunchPicks };

/** As many as the desktop shows. More are kept, as each computer offers only some of them. */
export const recentsShown = 6, recentsKept = 20;

const speeds: readonly unknown[] = ["standard", "fast", "ultrafast"] satisfies CodexSpeed[];
const named = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 512;
const optional = (value: unknown) => value === undefined || named(value);
const settingsKey = ({ backend, model, effort, speed }: Omit<Recent, "at">) =>
  JSON.stringify([backend, model ?? "", effort ?? "", speed ?? "standard"]);

/** Read recents from storage. Another build can have written them, so an entry that does not fit is left out. */
export function storedRecents(value: unknown): Recent[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Recent => !!item && typeof item === "object" && named(item.backend)
    && optional(item.model) && optional(item.effort) && (item.speed === undefined || speeds.includes(item.speed))
    && Number.isSafeInteger(item.at)).slice(0, recentsKept);
}

export function rememberRecent(recents: readonly Recent[], recent: Recent): Recent[] {
  return [recent, ...recents.filter(item => settingsKey(item) !== settingsKey(recent))].slice(0, recentsKept);
}

/**
 * The recents of every paired computer that this one can start, newest first.
 * A model or level it does not offer leaves the row out. A speed it does not
 * offer runs as Standard, so the row does not claim it.
 */
export function recentRows(recents: readonly Recent[], backends: readonly ConnectBackendOption[]): RecentRow[] {
  const rows = new Map<string, RecentRow>();
  // Read each list of models once, however many recents name its provider.
  const offered = new Map(backends.map(backend => [backend.id, backend]));
  const listed = new Map<string, Map<string, ConnectLaunchModel>>();
  for (const recent of [...recents].sort((a, b) => b.at - a.at)) {
    if (rows.size === recentsShown) break;
    const backend = offered.get(recent.backend);
    if (!backend) continue;
    let models = listed.get(backend.id);
    if (!models) listed.set(backend.id, models = new Map(backend.launch?.models.map(model => [model.id, model])));
    const model = models.get(recent.model ?? "");
    if (!model && (recent.model !== undefined || models.size)) continue;
    if (recent.effort !== undefined && !model?.efforts.includes(recent.effort)) continue;
    const effort = recent.effort ?? model?.effort;
    const speed = recent.speed && model?.speeds.includes(recent.speed) ? recent.speed : "standard";
    const key = settingsKey({ backend: backend.id, model: model?.id, effort, speed });
    if (!rows.has(key)) rows.set(key, { backend, model, picks: model ? { model: model.id, effort, speed } : {} });
  }
  return [...rows.values()];
}
