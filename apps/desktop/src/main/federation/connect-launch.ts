import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { BackendModelOption, BackendSummary } from "@pwragent/shared/contracts/backend";
import {
  navigationLaunchpadProviderKey,
  type NavigationLaunchpadDefaults,
} from "@pwragent/shared/contracts/navigation";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { maxConnectLaunchModels } from "@pwragent/shared/contracts/pwf3-registry";
import { CODEX_SPEED_LABELS, codexSpeedOptions, selectedCodexSpeed, type CodexSpeed } from "@pwragent/shared/codex-speed";
import { defaultModelOption, offeredReasoningEffort, reasoningEffortsForModel } from "@pwragent/shared/model-defaults";
import { buildModelMenu, findModelOption, findOfferedModelOption, modelMenuOtherLabel } from "@pwragent/shared/model-menu";
import { providerPickerValue } from "@pwragent/shared/provider-picker";
import { boundedText } from "./connect-inventory";

/** What this computer needs to know about a provider to offer its settings and check them. */
export type LaunchProvider = Pick<BackendSummary, "kind" | "label" | "launchpadOptions" | "executionModes"
  | "modelDefaults" | "modelProviderDefaults" | "codexFastAllowed">;

export interface ConnectLaunchModel {
  id: string;
  label?: string;
  group?: string;
  effort?: string;
  efforts: string[];
  speeds: CodexSpeed[];
}

/** What a phone may choose for a new thread, and what the sheet opens on. */
export interface ConnectLaunchOptions {
  models: ConnectLaunchModel[];
  /** Models left out because the list is bounded. */
  more: number;
  model?: string;
  speed?: CodexSpeed;
  access: ThreadExecutionMode[];
  /** Access that only this computer can start. */
  withheld: ThreadExecutionMode[];
}

export interface ConnectLaunchRequest {
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  fastMode?: boolean;
  executionMode?: ThreadExecutionMode;
}

// A collection page is 256 KiB with its metadata. Projects keep the rest.
export const maxLaunchBytes = 96 * 1024;
const maxEfforts = 16, maxId = 512;
const fits = (id: string) => id.length > 0 && Buffer.byteLength(id) <= maxId && !/[\uD800-\uDFFF]/u.test(id);

/** The efforts a start with this model would accept. */
function efforts(provider: LaunchProvider, model: BackendModelOption | undefined) {
  return model?.supportsReasoning ? reasoningEffortsForModel(provider.launchpadOptions, model) : [];
}

function speeds(provider: LaunchProvider, model: BackendModelOption | undefined): CodexSpeed[] {
  return provider.kind === "codex" ? codexSpeedOptions(model, provider.codexFastAllowed !== false) : ["standard"];
}

/** The settings New Chat on this computer opens a provider on: the last used, then the configured. */
function settings(provider: LaunchProvider, defaults: NavigationLaunchpadDefaults | undefined, key: string) {
  const active = defaults && navigationLaunchpadProviderKey(defaults) === key ? defaults : undefined;
  return {
    saved: { ...active, ...defaults?.providerSettings?.[key] },
    configured: provider.modelProviderDefaults?.[key] ?? (key === provider.kind ? provider.modelDefaults : undefined),
  };
}

function describe(provider: LaunchProvider, defaults: NavigationLaunchpadDefaults | undefined,
  model: BackendModelOption, group: string | undefined): ConnectLaunchModel {
  const { saved, configured } = settings(provider, defaults, providerPickerValue(provider.kind, model.id));
  const offered = efforts(provider, model).filter(fits).slice(0, maxEfforts);
  const effort = offered.length ? offeredReasoningEffort(provider.launchpadOptions, model, [
    saved.reasoningEffortsByModel?.[model.id],
    saved.model === model.id ? saved.reasoningEffort : undefined,
    configured?.reasoningEffortsByModel?.[model.id],
  ]) : undefined;
  return {
    id: model.id,
    ...(model.label && model.label !== model.id ? { label: boundedText(model.label, 64) } : {}),
    ...(group ? { group: boundedText(group, 64) } : {}),
    ...(effort && offered.includes(effort) ? { effort } : {}),
    efforts: offered,
    speeds: speeds(provider, model),
  };
}

export function launchModelRow(model: ConnectLaunchModel) {
  return tuple(model.id, model.label, model.group, model.effort,
    model.efforts.length ? model.efforts : undefined, model.speeds.length > 1 ? model.speeds : undefined);
}

export function launchRow(launch: ConnectLaunchOptions): Map<number, DetCbor> {
  return tuple(launch.models.map(launchModelRow), launch.more || undefined, launch.model, launch.speed,
    launch.access.length ? launch.access : undefined, launch.withheld.length ? launch.withheld : undefined);
}

/** One provider's choices, in the order of the desktop menu, within `bytes`. */
export function describeLaunch(provider: LaunchProvider, defaults?: NavigationLaunchpadDefaults,
  bytes = maxLaunchBytes): ConnectLaunchOptions {
  const catalog = provider.launchpadOptions?.models ?? [];
  const menu = buildModelMenu({ kind: provider.kind, models: catalog });
  const rows = [
    ...menu.primary.map(model => ({ model, group: undefined as string | undefined })),
    ...menu.providerGroups.flatMap(group => group.models.map(model => ({ model, group: group.label as string | undefined }))),
    ...menu.other.map(model => ({ model, group: modelMenuOtherLabel(provider.kind) as string | undefined })),
  ].filter(({ model }) => fits(model.id));
  const key = defaults?.backend === provider.kind ? navigationLaunchpadProviderKey(defaults) : provider.kind;
  const { saved, configured } = settings(provider, defaults, key);
  const models = rows.map(({ model }) => model);
  const opening = findModelOption(models, saved.model) ?? findModelOption(models, configured?.model)
    ?? defaultModelOption(provider.kind, { ...provider.launchpadOptions, models });
  // The model the sheet opens on always has a place, then the menu fills the rest.
  const chosen = new Map<string, ConnectLaunchModel>();
  let left = bytes;
  for (const row of [...rows.filter(({ model }) => model === opening), ...rows]) {
    if (chosen.has(row.model.id)) continue;
    if (chosen.size === maxConnectLaunchModels) break;
    const described = describe(provider, defaults, row.model, row.group);
    const size = encodeCbor(launchModelRow(described)).length;
    if (size > left) break;
    left -= size;
    chosen.set(described.id, described);
  }
  const listed = [...new Set(models.map(({ id }) => id))];
  const shown = listed.flatMap(id => chosen.get(id) ?? []);
  const start = opening && chosen.get(opening.id);
  const speed = selectedCodexSpeed(saved);
  const modes = provider.executionModes.filter(({ available }) => available).map(({ mode }) => mode);
  return {
    models: shown,
    more: listed.length - shown.length,
    ...(start ? { model: start.id, speed: start.speeds.includes(speed) ? speed : "standard" } : {}),
    // A phone always opens on Default Access. The start itself fails where a provider lacks it.
    access: modes.includes("auto") ? ["default", "auto"] : ["default"],
    withheld: modes.includes("full-access") ? ["full-access"] : [],
  };
}

function refuse(message: string, wireCode: E = E.ERR_INVALID_REQUEST): never {
  throw Object.assign(new Error(message), { wireCode });
}

/**
 * Check a phone's choices against this computer's own catalog. Every value has
 * to be one that `describeLaunch` could offer now. Nothing is replaced: a model
 * or effort that is gone refuses the start and says so.
 */
export function admitLaunch(provider: LaunchProvider, request: ConnectLaunchRequest): void {
  const models = provider.launchpadOptions?.models ?? [];
  const model = request.model === undefined
    ? defaultModelOption(provider.kind, provider.launchpadOptions) : findOfferedModelOption(models, request.model);
  if (request.model !== undefined && !model) {
    refuse(boundedText(request.model, 100) + " is no longer available on this computer. Choose another model.");
  }
  const name = boundedText(model?.label ?? model?.id ?? provider.label, 100);
  if (request.reasoningEffort !== undefined && !efforts(provider, model).includes(request.reasoningEffort)) {
    refuse(`${name} doesn’t offer ${boundedText(request.reasoningEffort, 40)} reasoning. Choose another level.`);
  }
  if (request.serviceTier !== undefined && (request.serviceTier !== "ultrafast" || request.fastMode)) {
    refuse("That speed isn’t available. Choose another speed.");
  }
  const speed = selectedCodexSpeed(request);
  if (!speeds(provider, model).includes(speed)) {
    refuse(`${name} doesn’t offer ${CODEX_SPEED_LABELS[speed]} speed. Choose another speed.`);
  }
  // A phone's Full Access start needs a rule of its own. Until the operator
  // approves one, only this computer raises a thread that far.
  if (request.executionMode === "full-access") {
    refuse("Full Access can only be started on the computer.", E.ERR_SCOPE_DENIED);
  }
  const mode = request.executionMode ?? "default";
  if (mode !== "default" && !provider.executionModes.some(option => option.mode === mode && option.available)) {
    refuse(`Auto access isn’t available for ${boundedText(provider.label, 64)}. Choose Default Access.`);
  }
}
