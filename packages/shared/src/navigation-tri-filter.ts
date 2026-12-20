/**
 * Shared tri-state list helpers used across Directories state filters,
 * Working tree (Git) filters, emoji filters, and search filter chips.
 *
 * Semantics:
 * - Each key is in one of three states: `"neutral" | "include" | "exclude"`.
 * - Within a facet: includes OR together; any matching exclude vetoes.
 * - Across facets: facets AND together (callers combine `passesFacet`).
 * - Unknown values (`carried === undefined`): an include fails (cannot be
 *   proved), and an exclude passes (cannot be proved to match either).
 */

export type NavigationTriState = "neutral" | "include" | "exclude";

export type NavigationTriList<K extends string = string> = {
  include?: K[];
  exclude?: K[];
};

/** Current tri-state of `key` in `list` (exclude wins if both ever appear). */
export function triState<K extends string>(
  list: NavigationTriList<K> | undefined,
  key: K,
): NavigationTriState {
  if (list?.exclude?.includes(key)) return "exclude";
  if (list?.include?.includes(key)) return "include";
  return "neutral";
}

/**
 * Canonicalize a tri-state list: each key at most once (exclude wins over
 * include), ordered by `order` when supplied (dropping keys outside `order`)
 * or lexicographically otherwise, empty arrays omitted, and `undefined` when
 * nothing is selected so empty and absent share one query key.
 */
export function normalizeTri<K extends string>(
  list: NavigationTriList<K> | undefined,
  order?: readonly K[],
): NavigationTriList<K> | undefined {
  if (!list) return undefined;
  const rawExclude = Array.isArray(list.exclude) ? list.exclude : [];
  const rawInclude = Array.isArray(list.include) ? list.include : [];
  const exclude = order
    ? order.filter((key) => rawExclude.includes(key))
    : [...new Set(rawExclude.filter((key): key is K => typeof key === "string" && key.length > 0))].sort();
  const excludeSet = new Set<K>(exclude);
  const include = (order
    ? order.filter((key) => rawInclude.includes(key))
    : [...new Set(rawInclude.filter((key): key is K => typeof key === "string" && key.length > 0))].sort()
  ).filter((key) => !excludeSet.has(key));
  if (!include.length && !exclude.length) return undefined;
  return {
    ...(include.length ? { include } : {}),
    ...(exclude.length ? { exclude } : {}),
  };
}

/** Cycle one key: neutral -> include -> exclude -> neutral. */
export function cycleTri<K extends string>(
  list: NavigationTriList<K> | undefined,
  key: K,
  order?: readonly K[],
): NavigationTriList<K> | undefined {
  const current = triState(list, key);
  const include = (list?.include ?? []).filter((candidate) => candidate !== key);
  const exclude = (list?.exclude ?? []).filter((candidate) => candidate !== key);
  if (current === "neutral") include.push(key);
  else if (current === "include") exclude.push(key);
  return normalizeTri({ include, exclude }, order);
}

/** Remove one key from both include and exclude (e.g. Backspace/Delete on a chip). */
export function removeTri<K extends string>(
  list: NavigationTriList<K> | undefined,
  key: K,
  order?: readonly K[],
): NavigationTriList<K> | undefined {
  if (!list) return undefined;
  return normalizeTri(
    {
      include: (list.include ?? []).filter((candidate) => candidate !== key),
      exclude: (list.exclude ?? []).filter((candidate) => candidate !== key),
    },
    order,
  );
}

export function isTriActive<K extends string>(list: NavigationTriList<K> | undefined): boolean {
  return Boolean(list?.include?.length || list?.exclude?.length);
}

/**
 * Evaluate a single facet against the keys a thread carries.
 *
 * When `carried === undefined` the thread's value for this facet is unknown
 * (e.g. no Git working-tree state has been probed): an include fails because
 * it cannot be proved, while an exclude passes so unknown threads are not
 * hidden by `-has:unpushed`.
 */
export function passesFacet<K extends string>(
  carried: readonly K[] | undefined,
  list: NavigationTriList<K> | undefined,
): boolean {
  if (!list) return true;
  const include = list.include ?? [];
  const exclude = list.exclude ?? [];
  if (!include.length && !exclude.length) return true;
  if (carried === undefined) return include.length === 0;
  for (const key of exclude) {
    if (carried.includes(key)) return false;
  }
  return include.length === 0 || include.some((key) => carried.includes(key));
}
