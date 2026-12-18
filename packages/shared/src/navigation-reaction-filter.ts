import {
  NAVIGATION_REACTION_FACET_LIMIT,
  NAVIGATION_REACTION_FILTER_MAX_EMOJI,
  NAVIGATION_REACTION_MAX_LENGTH,
  type NavigationReactionFacet,
  type NavigationReactionFilter,
} from "./contracts/navigation";

/**
 * The sidebar's emoji filter: the rules the owner filters a lens with, the
 * viewer re-applies to a page from an older owner, and the chips cycle
 * through. One module, so the three cannot drift.
 *
 * Each emoji is tri-state, the same model as the Star Map chips: neutral →
 * include → exclude → neutral. Includes OR together. An exclude always
 * hides, whatever else the thread carries. Nothing selected shows every
 * thread.
 */
export type NavigationReactionFilterState = "neutral" | "include" | "exclude";

/**
 * Emoji compare without the variation selector, so "❤" and "❤️" (U+FE0F),
 * which render alike, are one emoji. Skin tones and ZWJ sequences stay
 * distinct: they are different emoji.
 */
export function navigationReactionKey(emoji: string): string {
  return emoji.replace(/️/g, "");
}

function usable(emoji: unknown): emoji is string {
  return typeof emoji === "string" && emoji.length > 0 && emoji.length <= NAVIGATION_REACTION_MAX_LENGTH
    && navigationReactionKey(emoji).length > 0;
}

/**
 * The one canonical shape: each emoji listed once (an exclude wins over an
 * include of the same emoji), both lists sorted, empty lists dropped, at most
 * NAVIGATION_REACTION_FILTER_MAX_EMOJI emoji. `undefined` when nothing is
 * selected, so an empty filter and no filter share one query key.
 */
export function normalizeNavigationReactionFilter(
  filter: NavigationReactionFilter | undefined,
): NavigationReactionFilter | undefined {
  if (!filter) return undefined;
  const exclude = new Map<string, string>();
  const include = new Map<string, string>();
  for (const emoji of Array.isArray(filter.exclude) ? filter.exclude : []) {
    if (usable(emoji) && !exclude.has(navigationReactionKey(emoji))) exclude.set(navigationReactionKey(emoji), emoji);
  }
  for (const emoji of Array.isArray(filter.include) ? filter.include : []) {
    const key = usable(emoji) ? navigationReactionKey(emoji) : undefined;
    if (key !== undefined && !exclude.has(key) && !include.has(key)) include.set(key, emoji);
  }
  const byKey = (left: [string, string], right: [string, string]) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0;
  const excluded = [...exclude].sort(byKey).slice(0, NAVIGATION_REACTION_FILTER_MAX_EMOJI);
  const included = [...include].sort(byKey).slice(0, NAVIGATION_REACTION_FILTER_MAX_EMOJI - excluded.length);
  if (!excluded.length && !included.length) return undefined;
  return {
    ...(included.length ? { include: included.map(([, emoji]) => emoji) } : {}),
    ...(excluded.length ? { exclude: excluded.map(([, emoji]) => emoji) } : {}),
  };
}

export function isNavigationReactionFilterActive(filter: NavigationReactionFilter | undefined): boolean {
  return Boolean(filter?.include?.length || filter?.exclude?.length);
}

/** Excludes veto; with any include, at least one must be on the thread. */
export function passesNavigationReactionFilter(
  reactions: readonly string[] | undefined,
  filter: NavigationReactionFilter | undefined,
): boolean {
  if (!filter) return true;
  const include = filter.include ?? [];
  const exclude = filter.exclude ?? [];
  if (!include.length && !exclude.length) return true;
  const carried = new Set((reactions ?? []).map(navigationReactionKey));
  for (const emoji of exclude) if (carried.has(navigationReactionKey(emoji))) return false;
  return include.length === 0 || include.some((emoji) => carried.has(navigationReactionKey(emoji)));
}

export function navigationReactionFilterState(
  filter: NavigationReactionFilter | undefined,
  emoji: string,
): NavigationReactionFilterState {
  const key = navigationReactionKey(emoji);
  if (filter?.exclude?.some((candidate) => navigationReactionKey(candidate) === key)) return "exclude";
  if (filter?.include?.some((candidate) => navigationReactionKey(candidate) === key)) return "include";
  return "neutral";
}

/** One click on a chip: neutral → include → exclude → neutral. */
export function cycleNavigationReactionFilter(
  filter: NavigationReactionFilter | undefined,
  emoji: string,
): NavigationReactionFilter | undefined {
  const state = navigationReactionFilterState(filter, emoji);
  const key = navigationReactionKey(emoji);
  const without = (list: string[] | undefined) => (list ?? []).filter((candidate) => navigationReactionKey(candidate) !== key);
  const include = without(filter?.include);
  const exclude = without(filter?.exclude);
  // Keep the form already listed, so a chip never changes face mid-cycle.
  if (state === "neutral") include.push(emoji);
  else if (state === "include") exclude.push(filter?.include?.find((candidate) => navigationReactionKey(candidate) === key) ?? emoji);
  return normalizeNavigationReactionFilter({ include, exclude });
}

/** The emoji a filter names, in a stable order: includes, then excludes. */
export function navigationReactionFilterEmoji(filter: NavigationReactionFilter | undefined): string[] {
  return [...(filter?.include ?? []), ...(filter?.exclude ?? [])];
}

/**
 * How many threads carry each emoji, each thread counted once per emoji,
 * most-used first and then by emoji so ties never reorder between reads.
 * The displayed form is the first one seen.
 */
export function countNavigationReactionFacets(
  reactionLists: Iterable<readonly string[] | undefined>,
  limit = NAVIGATION_REACTION_FACET_LIMIT,
): NavigationReactionFacet[] {
  const counts = new Map<string, NavigationReactionFacet>();
  for (const reactions of reactionLists) {
    if (!reactions?.length) continue;
    const seen = new Set<string>();
    for (const emoji of reactions) {
      if (!usable(emoji)) continue;
      const key = navigationReactionKey(emoji);
      if (seen.has(key)) continue;
      seen.add(key);
      const facet = counts.get(key);
      if (facet) facet.count += 1;
      else counts.set(key, { emoji, count: 1 });
    }
  }
  return [...counts].sort(([leftKey, left], [rightKey, right]) =>
    right.count - left.count || (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0))
    .slice(0, Math.max(0, limit))
    .map(([, facet]) => facet);
}

/**
 * Sum reaction facets across owners (local + connected peers), combining
 * variation-selector variants under one key and ordering most-used first
 * with the same deterministic tie-breaker as `countNavigationReactionFacets`.
 */
export function mergeNavigationReactionFacets(
  facetLists: Iterable<readonly NavigationReactionFacet[] | undefined>,
  limit = NAVIGATION_REACTION_FACET_LIMIT,
): NavigationReactionFacet[] {
  const counts = new Map<string, NavigationReactionFacet>();
  for (const facets of facetLists) {
    if (!facets?.length) continue;
    for (const entry of facets) {
      if (!usable(entry.emoji) || !Number.isFinite(entry.count) || entry.count <= 0) continue;
      const key = navigationReactionKey(entry.emoji);
      const existing = counts.get(key);
      if (existing) existing.count += entry.count;
      else counts.set(key, { emoji: entry.emoji, count: entry.count });
    }
  }
  return [...counts].sort(([leftKey, left], [rightKey, right]) =>
    right.count - left.count || (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0))
    .slice(0, Math.max(0, limit))
    .map(([, facet]) => facet);
}
