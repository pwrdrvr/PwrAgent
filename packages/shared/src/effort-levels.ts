// How every model picker, on a computer or a phone, draws a catalog's effort list.

/**
 * A catalog's `default` entry (Claude lists it before its levels) means "the
 * model's own default". It is not a level, so the effort bar draws it as a
 * separate chip before the stops instead of as the bar's lowest step.
 */
export const MODEL_DEFAULT_EFFORT = "default";

/**
 * A catalog's `persistent` entry (Codex's Astra lists it) is a way of
 * working, not a level: the model keeps working toward the goal in the same
 * turn. The picker offers it as its own control, never as a bar stop.
 */
export const PERSISTENT_EFFORT = "persistent";

/** Shown with the Persistent control. It promises no duration or price. */
export const PERSISTENT_EFFORT_DESCRIPTION =
  "Works toward your goal in this same turn, possibly for hours, and may use substantially more tokens. It can finish early.";

/** Added when the catalog lists no fixed level and no default to switch to. */
export const PERSISTENT_ONLY_EFFORT_NOTE = "It is the only effort this model offers.";

/** The effort levels providers name, least to most. */
const EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * Split a catalog's effort list into the bar's stops and its default entry.
 * The bar always rises left to right, so known levels are put in that order:
 * Grok lists its levels most-first. A list with a level this table does not
 * know keeps the catalog's order, which is the only order it has. A
 * `persistent` entry goes last, where `effortBar` takes it off the bar.
 */
export function splitEffortChoices(efforts: readonly string[]): {
  stops: string[];
  hasModelDefault: boolean;
} {
  const listed = efforts.filter((effort) => effort !== MODEL_DEFAULT_EFFORT);
  const levels = listed.filter((effort) => effort !== PERSISTENT_EFFORT);
  const ordered = levels.every((effort) => EFFORT_LEVELS.includes(effort))
    ? [...levels].sort((left, right) => EFFORT_LEVELS.indexOf(left) - EFFORT_LEVELS.indexOf(right))
    : levels;
  return {
    stops: levels.length === listed.length ? ordered : [...ordered, PERSISTENT_EFFORT],
    hasModelDefault: listed.length !== efforts.length,
  };
}

/** The levels an effort bar draws, and whether the model offers Persistent. */
export function effortBar(stops: readonly string[]): { levels: string[]; persistent: boolean } {
  const levels = stops.filter((stop) => stop !== PERSISTENT_EFFORT);
  return { levels, persistent: levels.length !== stops.length };
}

/**
 * The fixed effort that turning Persistent off returns to: the last level
 * chosen in this picker, else the model's default, else Medium, else the
 * middle level. Undefined when the catalog lists nothing else.
 */
export function effortAfterPersistent(
  levels: readonly string[],
  lastLevel: string | undefined,
  defaultValue: string | undefined,
): string | undefined {
  if (lastLevel !== undefined && levels.includes(lastLevel)) return lastLevel;
  if (defaultValue !== undefined) return defaultValue;
  if (levels.includes("medium")) return "medium";
  return levels[Math.floor((levels.length - 1) / 2)];
}

/** The pill meter's tick heights in px, rising with the stop index. */
export function effortMeterHeights(count: number): number[] {
  return Array.from({ length: count }, (_, index) => 4 + Math.round((7 * (index + 1)) / count));
}
