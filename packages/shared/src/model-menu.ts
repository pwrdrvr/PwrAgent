import { codexModelFamily } from "./codex-model-order";
import { codexProviderIdOfModel } from "./codex-model-providers";
import { openCodeProviderIdOfModel } from "./opencode-providers";

/**
 * The model provider that serves a catalog entry: its `providerId`, or for a
 * Codex or OpenCode catalog, the provider encoded in its model id
 * (`@<provider>/…` or `<provider>/…`) when an owner reported the id without
 * one. Another backend's ids are its own, whatever they look like.
 */
export function modelMenuEntryProviderId(
  model: { id: string; providerId?: string },
  kind: string | undefined = "codex",
): string | undefined {
  if (model.providerId) return model.providerId;
  if (kind === "codex") return codexProviderIdOfModel(model.id);
  if (kind === "acp:opencode") return openCodeProviderIdOfModel(model.id);
  return undefined;
}

/** The catalog fields the menu rule reads. */
export type ModelMenuEntry = {
  id: string;
  providerId?: string;
  providerLabel?: string;
  other?: boolean;
};

export type ModelMenuProviderGroup<T> = {
  providerId: string;
  label: string;
  models: T[];
};

/**
 * One provider's catalog arranged for a picker. `primary` is the list,
 * `other` goes behind an Other entry, and each Codex model provider's models
 * follow under that provider's title.
 */
export type ModelMenu<T> = {
  primary: T[];
  other: T[];
  providerGroups: ModelMenuProviderGroup<T>[];
};

/**
 * Which catalog entries are superseded. Nothing is hidden: an Other entry
 * stays selectable, it only moves out of the main list.
 *
 * - Claude marks its own older models with `other`.
 * - Codex moves older Astra and Sol releases once that family reaches
 *   6.3 and 6.2 respectively. Keep the earlier 6.1 Sol/Terra replacement
 *   for 6-Sol and the GPT-6 replacement for GPT-5.5 and GPT-5.6.
 * - Models served by a Codex model provider are never superseded.
 */
export function splitModelMenuOptions<T extends ModelMenuEntry>(
  kind: string | undefined,
  models: readonly T[],
): { primary: T[]; other: T[] } {
  const primary: T[] = [];
  const other: T[] = [];
  if (kind !== "codex") {
    for (const model of models) {
      (kind === "claude" && model.other ? other : primary).push(model);
    }
    return { primary, other };
  }

  // Record each row's replacement rule once. A replacement can appear
  // anywhere in the catalog, even after the model it supersedes.
  const offered = { gpt6: false, astra63: false, sol62: false, sol61OrTerra: false };
  const supersededBy = models.map((model): keyof typeof offered | undefined => {
    // Qualified @provider/ ids cannot match the anchored OpenAI patterns.
    if (model.providerId) return undefined;
    const id = model.id;
    const version = codexModelFamily(id);
    if (version || /^gpt-6(?:[.-]|$)/iu.test(id)) offered.gpt6 = true;
    if (/^gpt-5\.(?:5|6)(?:-|$)/iu.test(id)) return "gpt6";
    if (!version) return undefined;

    const { family, major, minor } = version;
    if (family === "astra") {
      if (major === 6 && minor < 3) return "astra63";
      offered.astra63 = true;
    }
    if (family === "sol") {
      if (major === 6 && minor === 0) return "sol61OrTerra";
      offered.sol61OrTerra = true;
      if (major === 6 && minor === 1) return "sol62";
      offered.sol62 = true;
    }
    if (family === "terra" && major === 6 && minor === 1) offered.sol61OrTerra = true;
    return undefined;
  });
  models.forEach((model, index) => {
    const replacement = supersededBy[index];
    (replacement && offered[replacement] ? other : primary).push(model);
  });
  return { primary, other };
}

export {
  findModelOption,
  findOfferedModelOption,
  isOneMillionModelId,
  modelContextBaseId,
} from "./model-context-variant";

/** What a picker calls its Other entry. Claude's own menu says "Other Models". */
export function modelMenuOtherLabel(kind: string | undefined): string {
  return kind === "claude" ? "Other Models" : "Other";
}

/**
 * Arrange a catalog for any model picker, so every surface that offers a
 * model offers the same list in the same order.
 *
 * Pass `thread` when the choice changes an existing thread. Codex fixes a
 * thread's model provider when the thread starts, so an existing Codex
 * thread is offered only its own provider's models. Without `thread` the
 * choice starts something new, and every provider's models are offered.
 */
export function buildModelMenu<T extends ModelMenuEntry>(params: {
  kind: string | undefined;
  models: readonly T[];
  thread?: { model?: string };
}): ModelMenu<T> {
  const { kind, models } = params;
  if (params.thread && (kind === "codex" || kind === "acp:opencode")) {
    const provider = kind === "codex"
      ? codexProviderIdOfModel(params.thread.model)
      : openCodeProviderIdOfModel(params.thread.model);
    const own = models.filter((model) => modelMenuEntryProviderId(model, kind) === provider);
    return { ...splitModelMenuOptions(kind, own), providerGroups: [] };
  }
  const own: T[] = [];
  const groups = new Map<string, ModelMenuProviderGroup<T>>();
  for (const model of models) {
    const providerId = modelMenuEntryProviderId(model, kind);
    if (!providerId) {
      own.push(model);
      continue;
    }
    let group = groups.get(providerId);
    if (!group) {
      group = { providerId, label: model.providerLabel ?? providerId, models: [] };
      groups.set(providerId, group);
    }
    group.models.push(model);
  }
  return {
    ...splitModelMenuOptions(kind, own),
    providerGroups: [...groups.values()],
  };
}
