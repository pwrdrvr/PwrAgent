/**
 * Which tracked projects the Factory shows. Each project is tri-state, the
 * same model as the sidebar's emoji chips and the Star Map's filters:
 * neutral → include → exclude → neutral.
 *
 * - Nothing selected shows every project.
 * - One click on a project shows only it; clicking others adds them.
 * - A second click on a project hides it instead; with no includes, that
 *   shows everything but the hidden projects.
 *
 * A project belongs to one list at most, and keys of projects that are no
 * longer tracked are ignored rather than dropped, so a saved filter still
 * applies once the project list loads.
 */
export type FactoryScopeFilterState = "neutral" | "include" | "exclude";

export interface FactoryScopeFilter {
  readonly include: readonly string[];
  readonly exclude: readonly string[];
}

/**
 * Each key listed once, an exclude winning over an include of the same key,
 * and `undefined` when nothing is selected, so an empty filter and no filter
 * are one state.
 */
export function normalizeFactoryScopeFilter(
  filter: Partial<FactoryScopeFilter> | undefined,
): FactoryScopeFilter | undefined {
  if (!filter) return undefined;
  const usable = (key: unknown): key is string => typeof key === "string" && key.length > 0;
  const exclude = [...new Set((Array.isArray(filter.exclude) ? filter.exclude : []).filter(usable))];
  const excluded = new Set(exclude);
  const include = [...new Set((Array.isArray(filter.include) ? filter.include : []).filter(usable))]
    .filter((key) => !excluded.has(key));
  if (!include.length && !exclude.length) return undefined;
  return { include, exclude };
}

export function factoryScopeFilterState(
  filter: FactoryScopeFilter | undefined,
  projectKey: string,
): FactoryScopeFilterState {
  if (filter?.exclude.includes(projectKey)) return "exclude";
  if (filter?.include.includes(projectKey)) return "include";
  return "neutral";
}

/** One click on a project: neutral → include → exclude → neutral. */
export function cycleFactoryScopeFilter(
  filter: FactoryScopeFilter | undefined,
  projectKey: string,
): FactoryScopeFilter | undefined {
  const state = factoryScopeFilterState(filter, projectKey);
  const include = (filter?.include ?? []).filter((key) => key !== projectKey);
  const exclude = (filter?.exclude ?? []).filter((key) => key !== projectKey);
  if (state === "neutral") include.push(projectKey);
  else if (state === "include") exclude.push(projectKey);
  return normalizeFactoryScopeFilter({ include, exclude });
}

/**
 * The smallest change that makes `projectKey` visible: it stops being
 * hidden, and joins the includes when any of them is a tracked project.
 * (Includes that name only untracked projects select nothing, so joining
 * them would hide every other project.)
 */
export function revealFactoryScopeProject(
  filter: FactoryScopeFilter | undefined,
  projectKey: string,
  projectKeys: readonly string[],
): FactoryScopeFilter | undefined {
  if (!filter) return undefined;
  const known = new Set(projectKeys);
  const exclude = filter.exclude.filter((key) => key !== projectKey);
  const include = filter.include.some((key) => known.has(key)) && !filter.include.includes(projectKey)
    ? [...filter.include, projectKey]
    : [...filter.include];
  return normalizeFactoryScopeFilter({ include, exclude });
}

export interface FactoryScopeView {
  /**
   * The projects shown, or `null` when every project is. It can be empty:
   * hiding every project shows none.
   */
  visibleKeys: ReadonlySet<string> | null;
  /** The one project in view when the filter names exactly one, else "all". */
  scope: "all" | string;
}

export function factoryScopeView(
  filter: FactoryScopeFilter | undefined,
  projectKeys: readonly string[],
): FactoryScopeView {
  const known = new Set(projectKeys);
  const include = (filter?.include ?? []).filter((key) => known.has(key));
  const exclude = new Set((filter?.exclude ?? []).filter((key) => known.has(key)));
  let visible: Set<string> | null = null;
  if (include.length) visible = new Set(include);
  else if (exclude.size) visible = new Set(projectKeys.filter((key) => !exclude.has(key)));
  const scope = include.length === 1 ? include[0]! : visible?.size === 1 ? [...visible][0]! : "all";
  if (visible !== null && visible.size === known.size) visible = null;
  return { visibleKeys: visible, scope };
}
