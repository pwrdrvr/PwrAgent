import { codexProviderIdOfModel } from "./codex-model-providers";
import { modelMenuEntryProviderId } from "./model-menu";
import type {
  BackendModelOption,
  CodexModelProviderCatalogState,
} from "./contracts/backend";
import type { AppServerBackendKind } from "./contracts/normalized-app-server";
import type { DesktopProviderModelDefaults } from "./contracts/settings";

/**
 * The Provider picker: one entry per backend, and one more per Codex model
 * provider the owner registered.
 *
 * A Codex model provider is not a backend. Its threads run on the `codex`
 * backend, and the provider is fixed by the qualified model id
 * (`@<provider>/<model>`). The picker still names it the way the operator
 * named it, so a MathOS thread is chosen as MathOS rather than as OpenAI.
 * The entry's value is therefore the backend kind for a backend, and a
 * `codex-provider:<id>` value for a Codex model provider, which no backend
 * kind can equal.
 */

const CODEX_MODEL_PROVIDER_VALUE_PREFIX = "codex-provider:";

/** The catalog fields the picker reads from a backend summary. */
export type ProviderPickerBackend = {
  kind: AppServerBackendKind;
  launchpadOptions?: { models?: readonly BackendModelOption[] };
  codexOpenAiProviderEnabled?: false;
  codexModelProviders?: readonly CodexModelProviderCatalogState[];
};

export type ProviderPickerEntry = {
  value: string;
  backend: AppServerBackendKind;
  /** Set on a Codex model provider's entry. */
  codexModelProviderId?: string;
  /** Set on a Codex model provider's entry: its display name. */
  label?: string;
  /** The models this entry offers. Only a Codex entry lists them. */
  models: BackendModelOption[];
  /** The owner's catalog state, when it reported one. */
  catalog?: CodexModelProviderCatalogState;
};

export function codexModelProviderPickerValue(providerId: string): string {
  return `${CODEX_MODEL_PROVIDER_VALUE_PREFIX}${providerId}`;
}

/** The picker entry a backend plus model belongs to. */
export function providerPickerValue(
  backend: AppServerBackendKind,
  model: string | undefined,
): string {
  const providerId = backend === "codex" ? codexProviderIdOfModel(model) : undefined;
  return providerId ? codexModelProviderPickerValue(providerId) : backend;
}

export function parseProviderPickerValue(value: string): {
  backend: AppServerBackendKind;
  codexModelProviderId?: string;
} {
  return value.startsWith(CODEX_MODEL_PROVIDER_VALUE_PREFIX)
    ? { backend: "codex", codexModelProviderId: value.slice(CODEX_MODEL_PROVIDER_VALUE_PREFIX.length) }
    : { backend: value as AppServerBackendKind };
}

/**
 * Read older backend-wide Codex defaults without assigning an endpoint's
 * model to OpenAI. Explicit provider entries win; conversion is persisted
 * only when the operator next saves defaults through the config writer.
 */
export function normalizeModelProviderDefaults(
  defaults: Record<string, DesktopProviderModelDefaults>,
): Record<string, DesktopProviderModelDefaults> {
  const result: Record<string, DesktopProviderModelDefaults> = {};
  const legacy = defaults.codex;
  if (legacy) {
    const keys = new Set(["codex", providerPickerValue("codex", legacy.model),
      ...Object.keys(legacy.reasoningEffortsByModel).map((model) => providerPickerValue("codex", model))]);
    for (const key of keys) {
      const model = legacy.model && providerPickerValue("codex", legacy.model) === key ? legacy.model : undefined;
      const reasoningEffortsByModel = Object.fromEntries(Object.entries(legacy.reasoningEffortsByModel)
        .filter(([id]) => providerPickerValue("codex", id) === key));
      if (model || Object.keys(reasoningEffortsByModel).length > 0 || legacy.executionMode) {
        result[key] = {
          ...(model ? { model } : {}), reasoningEffortsByModel,
          ...(legacy.executionMode ? { executionMode: legacy.executionMode } : {}),
        };
      }
    }
  }
  for (const [key, preference] of Object.entries(defaults)) {
    if (key === "codex") continue;
    const { backend } = parseProviderPickerValue(key);
    const model = preference.model && providerPickerValue(backend, preference.model) === key
      ? preference.model : undefined;
    const { model: _model, ...rest } = preference;
    result[key] = {
      ...rest,
      ...(model ? { model } : {}),
      reasoningEffortsByModel: {
        ...result[key]?.reasoningEffortsByModel,
        ...Object.fromEntries(Object.entries(preference.reasoningEffortsByModel)
          .filter(([id]) => providerPickerValue(backend, id) === key)),
      },
    };
  }
  return result;
}

/**
 * The picker's entries, in backend order. Codex's own entry is followed by
 * its model providers, in the order the owner registered them. A provider
 * whose catalog read failed and that lists no model still gets an entry, so
 * the picker can say why it offers nothing. An owner that predates
 * `codexModelProviders` still reports `providerId` on each model, and its
 * providers come from those.
 */
export function buildProviderPickerEntries(
  backends: readonly ProviderPickerBackend[],
): ProviderPickerEntry[] {
  const entries: ProviderPickerEntry[] = [];
  for (const backend of backends) {
    const models = backend.launchpadOptions?.models ?? [];
    if (backend.kind !== "codex") {
      entries.push({ value: backend.kind, backend: backend.kind, models: [...models] });
      continue;
    }
    if (backend.codexOpenAiProviderEnabled !== false) {
      entries.push({
        value: "codex",
        backend: "codex",
        models: models.filter((model) => !modelMenuEntryProviderId(model)),
      });
    }
    const byProvider = new Map<string, ProviderPickerEntry>();
    const providerEntry = (id: string, label: string): ProviderPickerEntry => {
      let entry = byProvider.get(id);
      if (!entry) {
        entry = {
          value: codexModelProviderPickerValue(id),
          backend: "codex",
          codexModelProviderId: id,
          label,
          models: [],
        };
        byProvider.set(id, entry);
      }
      return entry;
    };
    for (const state of backend.codexModelProviders ?? []) {
      providerEntry(state.id, state.name || state.id).catalog = state;
    }
    for (const model of models) {
      const providerId = modelMenuEntryProviderId(model);
      if (!providerId) continue;
      providerEntry(providerId, model.providerLabel || providerId).models.push(model);
    }
    entries.push(...byProvider.values());
  }
  return entries;
}

/**
 * The picker's entries split into the main list and its Unavailable
 * submenu. A Codex model provider goes to the submenu when its last catalog
 * read failed (a local model server that is not started, or a wrong key) or
 * when it offers no model. It stays reachable there, in registered order, so
 * a stopped provider does not look deleted. Backends always stay in the
 * main list.
 */
export function partitionProviderPickerEntries(entries: readonly ProviderPickerEntry[]): {
  available: ProviderPickerEntry[];
  unavailable: ProviderPickerEntry[];
} {
  const available: ProviderPickerEntry[] = [];
  const unavailable: ProviderPickerEntry[] = [];
  for (const entry of entries) {
    const out = entry.codexModelProviderId
      && (entry.catalog?.status === "unavailable" || entry.models.length === 0);
    (out ? unavailable : available).push(entry);
  }
  return { available, unavailable };
}

/**
 * Each Codex model provider's display name in an owner's backend list, by
 * provider id. The owner's catalog state names it first, then a model's
 * `providerLabel`.
 */
export function codexModelProviderLabels(
  backends: readonly ProviderPickerBackend[] | undefined,
): Map<string, string> {
  const labels = new Map<string, string>();
  const codex = backends?.find((backend) => backend.kind === "codex");
  for (const state of codex?.codexModelProviders ?? []) {
    if (state.name) labels.set(state.id, state.name);
  }
  for (const model of codex?.launchpadOptions?.models ?? []) {
    const providerId = modelMenuEntryProviderId(model);
    if (providerId && model.providerLabel && !labels.has(providerId)) labels.set(providerId, model.providerLabel);
  }
  return labels;
}

/**
 * The display name of a Codex model provider in an owner's backend list, or
 * undefined when that owner reports no such provider.
 */
export function findCodexModelProviderLabel(
  backends: readonly ProviderPickerBackend[] | undefined,
  providerId: string,
): string | undefined {
  const codex = backends?.find((backend) => backend.kind === "codex");
  const state = codex?.codexModelProviders?.find((candidate) => candidate.id === providerId);
  if (state?.name) return state.name;
  return codex?.launchpadOptions?.models?.find((model) =>
    model.providerLabel && modelMenuEntryProviderId(model) === providerId)?.providerLabel;
}

function countModels(count: number): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? "model" : "models"}`;
}

/**
 * Errors from a catalog read whose endpoint never answered: Node's `fetch`
 * reports a refused connection or an unknown host as `fetch failed`, and the
 * catalog's own timeout says the endpoint `did not answer`
 * (`codex-model-provider-catalog.ts` in the desktop main process).
 */
const UNREACHABLE_CATALOG_ERROR =
  /^fetch failed\b|\bdid not answer\b|\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT)\b/u;

/**
 * The provider's endpoint did not answer its last catalog read. For a local
 * model server that is its ordinary state while it is stopped, so the picker
 * says it is offline instead of quoting the error. An endpoint that answered
 * with an error, such as HTTP 401, is misconfigured and keeps its reason.
 */
export function codexModelProviderOffline(
  catalog: CodexModelProviderCatalogState | undefined,
): boolean {
  return catalog?.status === "unavailable"
    && catalog.error !== undefined
    // An HTTP status means the endpoint answered, whatever its body says.
    && !/^HTTP \d/u.test(catalog.error)
    && UNREACHABLE_CATALOG_ERROR.test(catalog.error);
}

/**
 * The line under a Codex model provider's picker entry, and whether the
 * entry can be chosen. An entry with no model cannot. An offline provider
 * reads the same whether or not it lists models; the read's error moves to
 * the tooltip.
 */
export function describeCodexModelProviderEntry(entry: ProviderPickerEntry): {
  description: string;
  disabled: boolean;
  tooltip?: string;
} {
  const count = entry.models.length;
  const catalog = entry.catalog;
  if (codexModelProviderOffline(catalog)) {
    const name = entry.label ?? catalog!.name;
    const reason = `${name} did not answer (${catalog!.error!.replace(/\.$/u, "")}).`;
    return count === 0
      ? {
        description: "Runs on Codex · offline",
        disabled: true,
        tooltip: `${reason} Start it, or list a model in Settings.`,
      }
      : {
        description: `Runs on Codex · ${countModels(count)} · offline`,
        disabled: false,
        tooltip: `${reason} Its models listed in Settings are still offered.`,
      };
  }
  if (count === 0) {
    const proxyRejected = catalog?.status === "unavailable"
      && catalog.error !== undefined
      && /^HTTP 403\b/u.test(catalog.error)
      && /model key proxy/iu.test(catalog.error);
    return {
      description: catalog?.status === "unavailable" && catalog.error
        ? proxyRejected
          ? "No models. Proxy rejected token (HTTP 403) — check Settings → Federation → Outpost model access."
          : `No models. Catalog unavailable: ${catalog.error}`
        : catalog?.status === "pending"
          ? "No models yet. Reading its catalog."
          : "No models. List one in Settings.",
      disabled: true,
      ...(proxyRejected
        ? {
            tooltip: `${catalog.error} The Outpost's placeholder token does not match the host proxy, or this Outpost is not authorized. Check Settings → Federation → Outpost model access.`,
          }
        : {}),
    };
  }
  const suffix = catalog?.status === "unavailable"
    ? " · catalog unavailable"
    : catalog?.truncated ? " (more not loaded)" : "";
  return { description: `Runs on Codex · ${countModels(count)}${suffix}`, disabled: false };
}

/**
 * A note under the Model menu when a provider's catalog is incomplete,
 * or undefined when it is whole.
 */
export function codexModelProviderCatalogNote(
  catalog: CodexModelProviderCatalogState | undefined,
): string | undefined {
  if (!catalog) return undefined;
  if (codexModelProviderOffline(catalog)) {
    return `${catalog.name} is offline. Showing the models listed in Settings.`;
  }
  if (catalog.status === "unavailable") {
    return `Catalog unavailable${catalog.error ? `: ${catalog.error}` : ""}. Showing the models listed in Settings.`;
  }
  if (catalog.truncated) {
    return `${catalog.name} lists more models than PwrAgent loads. Showing the first ${countModels(catalog.discoveredCount ?? 0)}.`;
  }
  return undefined;
}

/**
 * The provider a thread runs on, as one comparable string: its backend kind,
 * or `codex:@<provider>` for a Codex thread on a registered model provider.
 * An OpenAI thread and a MathOS thread are then two providers.
 */
export function threadProviderIdentity(backend: string, model: string | undefined): string {
  const providerId = backend === "codex" ? codexProviderIdOfModel(model) : undefined;
  return providerId ? `codex:@${providerId}` : backend;
}

/**
 * A provider chip only helps when it tells threads apart. `providers` is
 * the owner's list of provider identities in use (`NavigationCounts.providers`,
 * or `backends` from an owner that predates it). The chip hides while every
 * thread shares `identity`'s provider, and shows for a provider no thread
 * uses yet. An unknown list shows it.
 */
export function providerChipNeeded(
  providers: readonly string[] | undefined,
  identity: string,
): boolean {
  if (!providers) return true;
  if (providers.length > 1) return true;
  return providers.length === 1 && providers[0] !== identity;
}
