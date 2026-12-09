import { splitPathSegments } from "./path-wrapping-segments";

/**
 * Lines for an identifier tooltip: a branch name or a filesystem path, set in
 * the mono face (`.identifier-tooltip`), laid out here rather than by the
 * browser.
 *
 * A proportional tooltip wrapped by the browser broke
 * `fix/nightly-zig-0-15-linker-flags-for-cross-compiled-macos-arm64-targets`
 * as `fix/` alone, then the rest cut at hyphens. Path segments are atomic
 * there (`.path-wrapping-text__segment`), so a segment wider than the box
 * dropped to the next line whole and left the first segment stranded. Mono
 * glyphs are all one advance, so a line's width is its length in columns and
 * the layout can be decided exactly:
 *
 * - A line ends after a `/` or `\` where it can.
 * - A segment that does not fit the rest of the line starts the next line,
 *   unless that would leave the current line under a third full; then it
 *   fills the line and continues on the next, as a segment wider than a
 *   whole line always does.
 * - A name cut in two breaks after a `-`, `_` or `.` near the line's end when
 *   one is there, and at the line's end otherwise.
 * - A value longer than `maxLines` lines is elided in the middle, keeping its
 *   start and its end, which say where it is and what it is.
 */
export const IDENTIFIER_TOOLTIP_COLUMNS = 56;
export const IDENTIFIER_TOOLTIP_MAX_LINES = 3;
export const IDENTIFIER_ELLIPSIS = "…";

/** A name is cut no closer than this to the line's start. */
const MIN_CUT = 8;

const isNameBreak = (char: string | undefined): boolean => char === "-" || char === "_" || char === ".";

/** A line that ends before a segment, rather than cutting it, is at least this long. */
export function identifierMinFill(columns: number): number {
  return Math.ceil(columns / 3);
}

/** Where to cut `rest` to fill `room` columns: after a name break near the end, or at the end. */
function cutPoint(rest: string, room: number, columns: number): number {
  const slack = Math.floor(columns / 4);
  // Never closer than MIN_CUT to the name's start, so a cut does not leave a
  // lone `.` or `-` at the end of a line.
  for (let index = room; index >= Math.max(MIN_CUT, room - slack); index -= 1) {
    if (isNameBreak(rest[index - 1])) return index;
  }
  return room;
}

/** Pack path segments into lines of at most `columns` characters. */
export function packIdentifierSegments(segments: readonly string[], columns: number): string[] {
  const minFill = identifierMinFill(columns);
  const lines: string[] = [];
  let line = "";
  for (const segment of segments) {
    let rest = segment;
    while (rest.length > 0) {
      const room = columns - line.length;
      if (rest.length <= room) {
        line += rest;
        break;
      }
      const wrapWhole = rest.length <= columns ? line.length >= minFill : room < MIN_CUT;
      if (line.length > 0 && wrapWhole) {
        lines.push(line);
        line = "";
        continue;
      }
      const cut = cutPoint(rest, room, columns);
      lines.push(line + rest.slice(0, cut));
      line = "";
      rest = rest.slice(cut);
    }
  }
  if (line.length > 0 || lines.length === 0) lines.push(line);
  return lines;
}

/**
 * Shorten `text` to at most `budget` characters by replacing its middle with
 * an ellipsis. Whole path segments are kept at each end where they fit, so a
 * path reads `~/src/…/worktrees/PwrAgnt`; a name too long for that is cut
 * inside itself.
 */
export function elideIdentifierMiddle(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const segments = splitPathSegments(text);
  const room = Math.max(2, budget) - IDENTIFIER_ELLIPSIS.length;
  // The end names the thing; the start says where it is. Favour the end.
  const tailRoom = Math.ceil(room * 0.6);
  let tail = "";
  for (let index = segments.length - 1; index > 0; index -= 1) {
    const next = (segments[index] ?? "") + tail;
    if (next.length > tailRoom) break;
    tail = next;
  }
  if (tail.length === 0) {
    // The last name alone is too long to keep whole: both ends are cut
    // inside names, `fix/nightly-zig-0-15…macos-arm64-targets`.
    return `${text.slice(0, room - tailRoom)}${IDENTIFIER_ELLIPSIS}${text.slice(text.length - tailRoom)}`;
  }
  // Joining two whole-segment ends takes a separator after the ellipsis.
  const headRoom = Math.max(0, room - tail.length - 1);
  let head = "";
  for (const segment of segments) {
    if (head.length + segment.length > headRoom) break;
    head += segment;
  }
  if (head.length === 0) {
    // No whole leading segment fits: cut the first name, and the ellipsis
    // then needs no separator of its own.
    return `${text.slice(0, headRoom + 1)}${IDENTIFIER_ELLIPSIS}${tail}`;
  }
  return `${head}${IDENTIFIER_ELLIPSIS}${head.at(-1)}${tail}`;
}

export type IdentifierTooltipLayout = {
  /** Each `\n`-separated value's lines. */
  values: string[][];
  /** True when some value lost its middle to fit `maxLines`. */
  elided: boolean;
};

/**
 * Lay out an identifier tooltip. Each `\n`-separated value (a thread's
 * folders, one per line) is packed on its own and elided to `maxLines`.
 */
export function layoutIdentifierTooltip(
  text: string,
  columns = IDENTIFIER_TOOLTIP_COLUMNS,
  maxLines = IDENTIFIER_TOOLTIP_MAX_LINES,
): IdentifierTooltipLayout {
  const values: string[][] = [];
  let elided = false;
  for (const value of text.split("\n")) {
    let packed = packIdentifierSegments(splitPathSegments(value), columns);
    if (packed.length > maxLines) {
      elided = true;
      // A shorter value can still pack into more lines when a cut lands
      // badly, so walk the budget down until it fits.
      for (let budget = maxLines * columns; budget > 0; budget -= 1) {
        packed = packIdentifierSegments(splitPathSegments(elideIdentifierMiddle(value, budget)), columns);
        if (packed.length <= maxLines) break;
      }
    }
    values.push(packed);
  }
  return { values, elided };
}
