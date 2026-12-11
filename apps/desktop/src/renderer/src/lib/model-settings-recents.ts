import { codexSpeedOptions, selectedCodexSpeed, type CodexSpeed } from "@pwragent/shared/codex-speed";
import type { ModelSettingsRecent } from "@pwragent/shared/contracts/agent";
import type { BackendModelOption, BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationLaunchpadDraft } from "@pwragent/shared/contracts/navigation";
import { findOfferedModelOption } from "@pwragent/shared/model-context-variant";
import { providerPickerValue } from "@pwragent/shared/provider-picker";

/** How many Recent rows a new-thread panel offers. */
export const NEW_THREAD_RECENTS_LIMIT = 6;

/**
 * The combination a new thread started with, as the "composer" recents
 * scope stores it. Speed belongs to Codex alone, and only a tier that is on
 * is worth replaying, stored in one canonical form per speed so equivalent
 * representations (`serviceTier: "priority"` vs `fastMode: true`) cannot
 * duplicate or flip a Standard start into Fast.
 */
export function newThreadModelSettingsRecent(
  launchpad: Pick<NavigationLaunchpadDraft, "backend" | "model" | "reasoningEffort" | "fastMode" | "serviceTier">,
): ModelSettingsRecent {
  const speed = launchpad.backend === "codex" ? selectedCodexSpeed(launchpad) : "standard";
  return {
    backend: launchpad.backend,
    ...(launchpad.model ? { model: launchpad.model } : {}),
    ...(launchpad.reasoningEffort ? { reasoningEffort: launchpad.reasoningEffort } : {}),
    ...(speed === "fast" ? { fastMode: true } : {}),
    ...(speed === "ultrafast" ? { serviceTier: "ultrafast" } : {}),
  };
}

/** One Recent row, resolved against the catalog that would run it. */
export type NewThreadRecent = {
  recent: ModelSettingsRecent;
  backend: BackendSummary;
  model: BackendModelOption | undefined;
  /** The speed the row runs at; Standard when the model offers no tier. */
  speed: CodexSpeed;
};

function resolvedRecentKey(row: NewThreadRecent): string {
  return JSON.stringify([
    row.backend.kind,
    row.model?.id ?? row.recent.model ?? "",
    row.recent.reasoningEffort ?? "",
    row.speed,
  ]);
}

/**
 * A recent that this catalog can still start: its provider can start
 * threads, its model is listed, and its effort is one the model offers.
 */
function resolve(
  recent: ModelSettingsRecent,
  backends: readonly BackendSummary[],
  codexFastAllowed?: boolean,
): NewThreadRecent | undefined {
  const backend = backends.find((entry) => entry.kind === recent.backend && entry.available && entry.capabilities.createThread);
  if (!backend) return undefined;
  const models = backend.launchpadOptions?.models ?? [];
  const model = findOfferedModelOption(models, recent.model);
  if (recent.model && !model) return undefined;
  if (recent.reasoningEffort) {
    if (model?.supportsReasoning === false) return undefined;
    const efforts = model?.reasoningEfforts ?? backend.launchpadOptions?.reasoningEfforts ?? [];
    if (efforts.length > 0 && !efforts.includes(recent.reasoningEffort)) return undefined;
  }
  // A tier the model no longer offers would not run, so the row does not
  // claim it.
  const wanted = backend.kind === "codex" ? selectedCodexSpeed(recent) : "standard";
  const fastAllowed = backend.codexFastAllowed !== false && codexFastAllowed !== false;
  const offered = backend.kind === "codex"
    ? codexSpeedOptions(model, fastAllowed, backend.launchpadOptions?.supportsFastMode ?? false)
    : ["standard"];
  return { recent, backend, model, speed: offered.includes(wanted) ? wanted : "standard" };
}

/**
 * Whether a resolved Recent row matches the launchpad's current settings,
 * comparing the resolved model id and effective speed so a bare Claude id
 * matches its Default-window variant and an unavailable speed compares as
 * Standard.
 */
export function newThreadRecentMatchesLaunchpad(params: {
  row: NewThreadRecent;
  launchpad: Pick<NavigationLaunchpadDraft, "backend" | "model" | "reasoningEffort" | "fastMode" | "serviceTier"> | undefined;
  providerValue: string | undefined;
  backendKind: BackendSummary["kind"];
  modelOptions: readonly BackendModelOption[];
  speedOptions: readonly CodexSpeed[];
}): boolean {
  const { row, launchpad, providerValue, backendKind, modelOptions, speedOptions } = params;
  const rowModelId = row.model?.id ?? row.recent.model ?? "";
  const launchpadModelId = launchpad?.model
    ? (findOfferedModelOption(modelOptions, launchpad.model)?.id ?? launchpad.model)
    : "";
  const wantedSpeed = backendKind === "codex" ? selectedCodexSpeed(launchpad ?? {}) : "standard";
  const launchpadSpeed = backendKind === "codex" && speedOptions.includes(wantedSpeed)
    ? wantedSpeed
    : "standard";
  return providerPickerValue(row.recent.backend, row.recent.model) === providerValue
    && rowModelId === launchpadModelId
    && (row.recent.reasoningEffort ?? "") === (launchpad?.reasoningEffort ?? "")
    && row.speed === launchpadSpeed;
}

/**
 * The Recent rows of a new-thread panel: the settings new threads started
 * with, then a to-do card's custom starts, newest first within each, without
 * effective repeats, keeping only those this catalog can still start.
 */
export function newThreadRecents(params: {
  composer: readonly ModelSettingsRecent[];
  todoDispatch: readonly ModelSettingsRecent[];
  backends: readonly BackendSummary[];
  codexFastAllowed?: boolean;
  limit?: number;
}): NewThreadRecent[] {
  const limit = params.limit ?? NEW_THREAD_RECENTS_LIMIT;
  const seen = new Set<string>();
  const rows: NewThreadRecent[] = [];
  for (const recent of [...params.composer, ...params.todoDispatch]) {
    if (rows.length >= limit) break;
    const row = resolve(recent, params.backends, params.codexFastAllowed);
    if (!row) continue;
    const key = resolvedRecentKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(row);
  }
  return rows;
}
