/**
 * An open Settled section folds itself once the user has left it alone: none
 * of its rows in view and nothing in it in use, continuously, for
 * `SETTLED_AUTO_FOLD_MS`. Settled threads take no work, so a section left
 * open only costs rows and pages the user is not looking at.
 *
 * This is the clock alone. The sidebar samples each open section and acts on
 * the keys it returns.
 */

export const SETTLED_AUTO_FOLD_MS = 2 * 60_000;
/** How often the sidebar samples open sections while any is open. */
export const SETTLED_AUTO_FOLD_SAMPLE_MS = 5_000;
/** A scroll this recent holds a fold back, so it never lands mid-gesture. */
export const SETTLED_AUTO_FOLD_SCROLL_QUIET_MS = 1_000;

export interface SettledAutoFoldSample {
  /** The project's directory key. Only projects whose Settled is open are sampled. */
  key: string;
  /** Any Settled row (not the divider, which sticks) intersects the list's viewport. */
  inView: boolean;
  /** Focus or the selected thread is inside the section, or its menu is open. */
  engaged: boolean;
}

export interface SettledAutoFoldStep {
  /** When each open section was first seen alone in its current run. */
  aloneSince: Map<string, number>;
  /** Sections to fold now. */
  fold: string[];
}

/**
 * Advances the clock by one sample. A section's run of being alone starts at
 * the first sample that finds it out of view and not engaged, and ends at
 * any sample that finds it in view or engaged, or that does not list it
 * (folded or gone). A run that has lasted `delayMs` folds at the first
 * sample taken while the list is not scrolling, then ends.
 */
export function stepSettledAutoFold(
  aloneSince: ReadonlyMap<string, number>,
  samples: readonly SettledAutoFoldSample[],
  now: number,
  options: { delayMs?: number; scrolling?: boolean } = {},
): SettledAutoFoldStep {
  const delayMs = options.delayMs ?? SETTLED_AUTO_FOLD_MS;
  const next = new Map<string, number>();
  const fold: string[] = [];
  for (const sample of samples) {
    if (sample.inView || sample.engaged) continue;
    const since = aloneSince.get(sample.key) ?? now;
    if (!options.scrolling && now - since >= delayMs) {
      fold.push(sample.key);
      continue;
    }
    next.set(sample.key, since);
  }
  return { aloneSince: next, fold };
}
