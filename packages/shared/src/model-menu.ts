import { codexProviderIdOfModel } from "./codex-model-providers";

/**
 * The Codex model provider that serves a catalog entry: its `providerId`, or,
 * for a Codex catalog, the provider its qualified `@<provider>/` id names when
 * an owner reported the id without one. Another backend's ids are its own,
 * whatever they look like.
 */
export function modelMenuEntryProviderId(
  model: { id: string; providerId?: string },
  kind: string | undefined = "codex",
): string | undefined {
  return model.providerId ?? (kind === "codex" ? codexProviderIdOfModel(model.id) : undefined);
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
 * - Codex: GPT-5.5 and GPT-5.6 once a GPT-6 model is offered, and GPT-6-Sol
 *   once GPT-6.1-Sol or GPT-6.1-Terra is. A catalog without the newer model
 *   keeps the older one in the list.
 * - Models served by a Codex model provider are that provider's own and are
 *   never superseded.
 */
export function splitModelMenuOptions<T extends ModelMenuEntry>(
  kind: string | undefined,
  models: readonly T[],
): { primary: T[]; other: T[] } {
  const ownModels = models.filter((model) => !modelMenuEntryProviderId(model, kind));
  const hasGpt6 = ownModels.some((model) => /^gpt-6(?:[.-]|$)/iu.test(model.id));
  const hasSolReplacement = ownModels.some((model) => /^gpt-6\.1-(?:sol|terra)$/iu.test(model.id));
  const primary: T[] = [];
  const other: T[] = [];
  for (const model of models) {
    const isOther = kind === "claude"
      ? model.other
      : kind === "codex" && !modelMenuEntryProviderId(model, kind) && (
        (hasGpt6 && /^gpt-5\.(?:5|6)(?:-|$)/iu.test(model.id))
        || (hasSolReplacement && /^gpt-6-sol$/iu.test(model.id))
      );
    (isOther ? other : primary).push(model);
  }
  return { primary, other };
}

const CONTEXT_SUFFIX = /\[(?:1m|200k)\]$/i;
const ONE_MILLION_SUFFIX = /\[1m\]$/i;

/**
 * A Claude model id without its context-window suffix: `X[1m]` (1M) and
 * `X[200k]` (an explicit standard window) both name model `X`. A bare `X`
 * runs the operator's Default context window.
 */
export function modelContextBaseId(id: string): string {
  return id.replace(CONTEXT_SUFFIX, "");
}

/** Whether a Claude model id names the 1M context variant (`X[1m]`). */
export function isOneMillionModelId(id: string): boolean {
  return ONE_MILLION_SUFFIX.test(id);
}

/**
 * The option a saved model id selects: the same id, else the same model
 * across a `[1m]` or `[200k]` context suffix. A bare id runs the Default
 * context window, so it selects the variant marked `defaultContextVariant`.
 * A thread saved on a variant a catalog lacks still finds its row, its name
 * and its effort levels.
 */
export function findModelOption<T extends { id: string; defaultContextVariant?: boolean }>(
  options: readonly T[],
  id: string | undefined,
): T | undefined {
  if (!id) return undefined;
  const exact = options.find((option) => option.id === id);
  if (exact) return exact;
  const model = modelContextBaseId(id).toLowerCase();
  const sameModel = options.filter((option) => modelContextBaseId(option.id).toLowerCase() === model);
  if (id === modelContextBaseId(id)) {
    const defaultVariant = sameModel.find((option) => option.defaultContextVariant);
    if (defaultVariant) return defaultVariant;
  } else {
    // `X[1M]` asked for 1M and `X[200K]` for 200k, whatever the pair's order.
    const oneMillion = isOneMillionModelId(id);
    const sameWindow = sameModel.find((option) => isOneMillionModelId(option.id) === oneMillion);
    if (sameWindow) return sameWindow;
  }
  return sameModel[0];
}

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
  if (params.thread && kind === "codex") {
    const provider = codexProviderIdOfModel(params.thread.model);
    const own = models.filter((model) => modelMenuEntryProviderId(model, kind) === provider);
    return { ...splitModelMenuOptions(kind, own), providerGroups: [] };
  }
  const groups = new Map<string, ModelMenuProviderGroup<T>>();
  for (const model of models) {
    const providerId = modelMenuEntryProviderId(model, kind);
    if (!providerId) continue;
    let group = groups.get(providerId);
    if (!group) {
      group = { providerId, label: model.providerLabel ?? providerId, models: [] };
      groups.set(providerId, group);
    }
    group.models.push(model);
  }
  return {
    ...splitModelMenuOptions(kind, models.filter((model) => !modelMenuEntryProviderId(model, kind))),
    providerGroups: [...groups.values()],
  };
}
