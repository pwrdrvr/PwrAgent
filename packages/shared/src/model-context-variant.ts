const CONTEXT_SUFFIX = /\[(?:1m|200k)\]$/i;
const ONE_MILLION_SUFFIX = /\[1m\]$/i;

type ModelOptionEntry = { id: string; defaultContextVariant?: boolean };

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
 * and its effort levels. Use it to show a saved choice; to decide whether a
 * backend can run an id, use `findOfferedModelOption`.
 */
export function findModelOption<T extends ModelOptionEntry>(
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

/**
 * The option a backend runs for a requested id: the same id, else, for a
 * bare Claude id, the row of its `X[200k]` / `X[1m]` pair that the Default
 * context window runs. A bare id was the catalog's own id before the picker
 * offered both windows, so threads, to-do cards, automations, settings and
 * Agents still name models that way. Unlike `findModelOption` it never
 * trades one window for the other or ignores case, so a check that admits
 * only offered models still refuses an id the catalog cannot run.
 */
export function findOfferedModelOption<T extends ModelOptionEntry>(
  options: readonly T[],
  id: string | undefined,
): T | undefined {
  if (!id) return undefined;
  const exact = options.find((option) => option.id === id);
  if (exact || modelContextBaseId(id) !== id) return exact;
  return options.find((option) => option.defaultContextVariant && modelContextBaseId(option.id) === id);
}
