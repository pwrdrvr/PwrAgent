import type { BackendLaunchpadOptions, BackendModelOption } from "@pwragent/shared/contracts/backend";
import { modelOptionFor, reasoningEffortsForModel } from "@pwragent/shared/model-defaults";
import { findOfferedModelOption } from "@pwragent/shared/model-context-variant";

export type ThreadTodoModelResolution =
  | { ok: true; model?: string; reasoningEffort?: string }
  | { ok: false; message: string };

/**
 * Settle a handoff card's model and reasoning effort against the backend's
 * catalog when the card is written, not when it runs. Starting a thread with
 * an id the catalog does not list falls back to the default model without a
 * word, so a card that said "GPT-6.1-Sol" would quietly run something else.
 *
 * The model may be named by id or by the label the composer shows, in any
 * case; the card stores the id. An effort is checked against the model it
 * will run on: the card's model, else the raising thread's (`threadModel`,
 * which a handoff inherits), else the model the owner starts the backend on
 * (`modelOptionFor`, with `validation.backend` naming the backend).
 *
 * An empty catalog (discovery has not answered, or the agent lists none)
 * preserves legacy inheritance unless requireCatalog is set for an explicit
 * provider proposal, which must be verifiable before an operator starts it.
 */
export function resolveThreadTodoModel(
  options: BackendLaunchpadOptions | undefined,
  requested: { model?: string; reasoningEffort?: string },
  threadModel?: string,
  validation: { requireCatalog?: boolean; backend?: string } = {},
): ThreadTodoModelResolution {
  const models = options?.models ?? [];
  if (models.length === 0) {
    if (validation.requireCatalog) return { ok: false, message: "Cannot validate settings: the model catalog is unavailable." };
    return { ok: true, ...requested };
  }
  let selected: BackendModelOption | undefined;
  if (requested.model) {
    selected = findModel(models, requested.model);
    if (!selected) {
      return {
        ok: false,
        message: `No model named "${requested.model}" for this backend. Available models: ${models
          .map(describeModel)
          .join(", ")}.`,
      };
    }
  }
  // A bare Claude id names its pair's Default-window row; the card keeps the
  // bare id so it runs whichever window the Default context window is.
  const named = requested.model?.trim();
  const model = selected && findOfferedModelOption(models, named) === selected ? named : selected?.id;
  if (!requested.reasoningEffort) {
    return { ok: true, ...(model ? { model } : {}) };
  }
  const effective = selected ?? modelOptionFor(validation.backend, options, [threadModel])!;
  if (effective.supportsReasoning === false) {
    return {
      ok: false,
      message: `${describeModel(effective)} does not take a reasoning effort.`,
    };
  }
  const efforts = reasoningEffortsForModel(options, effective);
  if (validation.requireCatalog && efforts.length === 0) {
    return { ok: false, message: `Cannot validate reasoning effort for ${describeModel(effective)}: no efforts were reported.` };
  }
  const effort = efforts.find(
    (entry) => entry.toLowerCase() === requested.reasoningEffort!.toLowerCase(),
  );
  if (efforts.length > 0 && !effort) {
    return {
      ok: false,
      message: `${describeModel(effective)} does not offer reasoning effort "${requested.reasoningEffort}". Available efforts: ${efforts.join(", ")}.`,
    };
  }
  return {
    ok: true,
    ...(model ? { model } : {}),
    reasoningEffort: effort ?? requested.reasoningEffort,
  };
}

function findModel(
  models: readonly BackendModelOption[],
  query: string,
): BackendModelOption | undefined {
  const needle = query.trim().toLowerCase();
  const loose = looseName(query);
  return findOfferedModelOption(models, query.trim())
    ?? models.find((model) => model.id.toLowerCase() === needle)
    ?? models.find((model) => model.label?.toLowerCase() === needle)
    ?? models.find((model) =>
      looseName(model.id) === loose
      || (model.label !== undefined && looseName(model.label) === loose));
}

/** "GPT 6.1 Sol", "gpt-6.1-sol" and "GPT-6.1-Sol" are one name. */
function looseName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9.]+/g, "");
}

function describeModel(model: BackendModelOption): string {
  return model.label && model.label !== model.id
    ? `${model.id} (${model.label})`
    : model.id;
}
