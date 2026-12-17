import type { BackendLaunchpadOptions, BackendModelOption, ModelOptionDescriptor, ModelOptionSelections } from "./contracts/backend";
import type { AppServerBackendKind } from "./contracts/normalized-app-server";

export function isModelOptionSelections(value: unknown): value is ModelOptionSelections {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.entries(value).every(([id, choice]) =>
      id.trim() !== "" && (typeof choice === "boolean" || typeof choice === "string"));
}

export function canonicalServiceTier(tier: string | undefined) {
  return tier === "fast" ? "priority" : tier;
}

type Preferences = {
  reasoningEffort?: string;
  serviceTier?: string;
  fastMode?: boolean;
};

// Keep the translation local. Never spread caller keys into launch settings.
type Binding = {
  descriptor: ModelOptionDescriptor;
  translate: (value: string | boolean) => Preferences;
};

function menuChoices(values: string[]) {
  return values.map((value) => ({ value, label: value }));
}

function prepareEfforts(values: string[]) {
  const allowed = new Set<string>();
  const choices = values.map((value) => {
    allowed.add(value);
    return { value, label: value };
  });
  return { choices, allowed };
}

type DiscoveryMenus = {
  efforts?: ReturnType<typeof prepareEfforts>;
  tiers: Map<boolean, { values: string[]; choices: ReturnType<typeof menuChoices> }>;
};

function bindings(
  backend: AppServerBackendKind,
  model: BackendModelOption,
  catalog?: BackendLaunchpadOptions,
  shared?: DiscoveryMenus,
) {
  const result: Binding[] = [];
  const efforts = model.supportsReasoning ? model.reasoningEfforts ?? catalog?.reasoningEfforts : undefined;
  if (efforts?.length) {
    const menu = shared && !model.reasoningEfforts
      ? (shared.efforts ??= prepareEfforts(efforts))
      : prepareEfforts(efforts);
    const defaultValue = model.defaultReasoningEffort;
    result.push({
      descriptor: {
        id: "reasoningEffort", label: "Reasoning effort", kind: "select",
        choices: menu.choices,
        ...(defaultValue && menu.allowed.has(defaultValue) ? { defaultValue } : {}),
      },
      translate: (value) => ({ reasoningEffort: String(value) }),
    });
  }
  let serviceTiers: string[] | undefined;
  if (backend === "codex") {
    // Owner admission requires explicit model support for ultrafast, even
    // when it appears in the backend-wide menu.
    const own = model.serviceTiers;
    const fast = Boolean(model.supportsFast);
    const values = own ?? catalog?.serviceTiers;
    const cache = own ? undefined : shared?.tiers;
    let prepared = cache?.get(fast);
    if (!prepared && values) {
      const filtered = values.filter((tier) => {
        if (tier === "ultrafast") return own !== undefined;
        return canonicalServiceTier(tier) !== "priority" || fast;
      });
      prepared = { values: filtered, choices: menuChoices(filtered) };
      cache?.set(fast, prepared);
    }
    serviceTiers = prepared?.values;
    if (prepared?.values.length) {
      result.push({
        descriptor: {
          id: "serviceTier", label: "Service tier", kind: "select",
          choices: prepared.choices,
        },
        translate: (value) => ({ serviceTier: String(value) }),
      });
    }
    if (model.supportsFast) {
      result.push({
        descriptor: { id: "fastMode", label: "Fast mode", kind: "boolean" },
        translate: (value) => ({ fastMode: value === true }),
      });
    }
  }
  return { available: result, serviceTiers };
}

// Scope reuse to one backend in one response. Later discovery may observe
// changed choices even when the provider reuses its catalog object.
export function createModelOptionDescriber(backend: AppServerBackendKind, catalog?: BackendLaunchpadOptions) {
  const shared: DiscoveryMenus = { tiers: new Map() };
  return (model: BackendModelOption) => describeModelOptions(backend, model, catalog, shared);
}

export function describeModelOptions(
  backend: AppServerBackendKind,
  model: BackendModelOption,
  catalog?: BackendLaunchpadOptions,
  shared?: DiscoveryMenus,
): BackendModelOption {
  const { available, serviceTiers } = bindings(backend, model, catalog, shared);
  const options = available.map(({ descriptor }) => descriptor);
  if (!options.length) {
    if (!model.options && !model.serviceTiers?.length) return model;
    const refreshed = { ...model };
    if (serviceTiers) refreshed.serviceTiers = serviceTiers;
    delete refreshed.options;
    return refreshed;
  }
  return {
    ...model,
    ...(model.supportsReasoning && !model.reasoningEfforts && catalog?.reasoningEfforts
      ? { reasoningEfforts: catalog.reasoningEfforts } : {}),
    ...(serviceTiers ? { serviceTiers } : {}),
    options,
  };
}

export function resolveModelOptions(
  backend: AppServerBackendKind,
  model: BackendModelOption | undefined,
  args: Preferences & { modelOptions?: ModelOptionSelections },
  catalog?: BackendLaunchpadOptions,
): Preferences {
  const selections = args.modelOptions;
  if (selections === undefined) return {};
  if (!isModelOptionSelections(selections)) throw new Error("modelOptions must map option IDs to strings or booleans.");
  if (!Object.keys(selections).length) return {};
  if (!model) throw new Error("Pass an explicit model from list_instance_projects when using modelOptions.");
  const { available } = bindings(backend, model, catalog);
  const patch: Preferences = {};
  for (const [id, value] of Object.entries(selections)) {
    const binding = available.find(({ descriptor }) => descriptor.id === id);
    if (!binding) {
      const ids = available.map(({ descriptor }) => descriptor.id);
      throw new Error(`Unknown model option "${id}" for ${backend}/${model.id}. Available options: ${ids.join(", ") || "none"}.`);
    }
    const option = binding.descriptor;
    if (option.kind === "boolean" ? typeof value !== "boolean" : !option.choices.some((choice) => choice.value === value)) {
      const allowed = option.kind === "boolean" ? "true, false" : option.choices.map((choice) => choice.value).join(", ");
      throw new Error(`Invalid modelOptions.${id} for ${model.id}. Choose from: ${allowed}.`);
    }
    const translated = binding.translate(value);
    for (const key of Object.keys(translated) as (keyof Preferences)[]) {
      const previous = patch[key] ?? args[key];
      // New-thread admission treats the legacy Fast tier as priority.
      const canonical = (choice: unknown) => key === "serviceTier" && typeof choice === "string" ? canonicalServiceTier(choice) : choice;
      if (previous !== undefined && canonical(previous) !== canonical(translated[key])) {
        throw new Error(`modelOptions.${id} conflicts with ${key}.`);
      }
    }
    Object.assign(patch, translated);
  }
  const tier = patch.serviceTier ?? args.serviceTier;
  const fast = patch.fastMode ?? args.fastMode;
  if (tier !== undefined && fast !== undefined && fast !== (tier === "priority" || tier === "fast")) {
    throw new Error("Conflicting fastMode and serviceTier settings.");
  }
  return patch;
}
