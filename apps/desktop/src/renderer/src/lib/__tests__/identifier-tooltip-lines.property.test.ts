import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  IDENTIFIER_ELLIPSIS,
  IDENTIFIER_TOOLTIP_MAX_LINES,
  elideIdentifierMiddle,
  identifierMinFill,
  layoutIdentifierTooltip,
  packIdentifierSegments,
} from "../identifier-tooltip-lines";
import { splitPathSegments } from "../path-wrapping-segments";

/**
 * A branch or path tooltip, laid out in mono columns.
 *
 * The plain tooltip drew
 * `fix/nightly-zig-0-15-linker-flags-for-cross-compiled-macos-arm64-targets`
 * as `fix/` alone on the first line, then the rest broken at hyphens: each
 * path segment was an unbreakable inline block, so a name wider than the
 * box dropped to the next line whole. The rules here:
 *
 * 1. Nothing is added, dropped or reordered unless the value is elided.
 * 2. No line is wider than the columns.
 * 3. Every line but the last is at least a third full: a short first
 *    segment never stands alone while the line has room.
 * 4. A line ends inside a name only when that name could not start the next
 *    line whole without breaking rule 3, or is wider than a whole line.
 * 5. A value past `maxLines` keeps its start and its end around an ellipsis
 *    and fits in `maxLines`.
 *
 * The headless Chromium spec (`renderer-layout/thread-info-card-tooltips`)
 * reads the lines the browser drew for the same rules.
 */
const REPORTED = "fix/nightly-zig-0-15-linker-flags-for-cross-compiled-macos-arm64-targets";

const isSeparator = (char: string | undefined): boolean => char === "/" || char === "\\";

const name = fc
  .array(fc.stringMatching(/^[A-Za-z0-9]{1,12}$/), { minLength: 1, maxLength: 9, size: "max" })
  .chain((words) => fc.constantFrom("-", "_", ".").map((joiner) => words.join(joiner)));
const pathArb = fc
  .tuple(
    fc.constantFrom("", "/", "~/", "C:\\", "./"),
    fc.array(fc.tuple(name, fc.constantFrom("/", "\\")), { minLength: 0, maxLength: 12, size: "max" }),
    name,
  )
  .map(([lead, parts, leaf]) => lead + parts.map(([part, sep]) => part + sep).join("") + leaf);
const columnsArb = fc.integer({ min: 24, max: 80 });

function expectPackingRules(segments: string[], lines: string[], columns: number): void {
  const minFill = identifierMinFill(columns);
  // Rule 1.
  expect(lines.join("")).toBe(segments.join(""));
  lines.forEach((line, index) => {
    // Rule 2.
    expect(line.length).toBeLessThanOrEqual(columns);
    // Rule 3.
    if (index < lines.length - 1) expect(line.length).toBeGreaterThanOrEqual(minFill);
  });
  // Rule 4: find each line end's place in the segments.
  let offset = 0;
  const ends = new Set<number>();
  for (const segment of segments) ends.add((offset += segment.length));
  offset = 0;
  let segmentStart = 0;
  let segmentIndex = 0;
  for (const line of lines.slice(0, -1)) {
    const lineStart = offset;
    offset += line.length;
    while (segmentStart + (segments[segmentIndex]?.length ?? 0) < offset) {
      segmentStart += segments[segmentIndex]!.length;
      segmentIndex += 1;
    }
    if (ends.has(offset)) continue;
    // A cut: the line held something before this name (or it is a
    // continuation of the name), and the name could not move down whole.
    const segment = segments[segmentIndex]!;
    const before = Math.max(0, segmentStart - lineStart);
    expect(segment.length > columns || before < minFill).toBe(true);
  }
}

describe("identifier tooltip lines", () => {
  it("fills the first line of the reported branch instead of stranding fix/", () => {
    const { values, elided } = layoutIdentifierTooltip(REPORTED);
    expect(elided).toBe(false);
    expect(values).toEqual([[
      "fix/nightly-zig-0-15-linker-flags-for-cross-compiled-",
      "macos-arm64-targets",
    ]]);
  });

  it("ends lines between directories when the names fit", () => {
    const path = "/Users/avery/.pwragent/worktrees/q7k2m9xp/harbor-build/packages/cross-toolchain/zig-linker-flags";
    expect(layoutIdentifierTooltip(path).values).toEqual([[
      "/Users/avery/.pwragent/worktrees/q7k2m9xp/harbor-build/",
      "packages/cross-toolchain/zig-linker-flags",
    ]]);
  });

  it("elides a very long path in the middle, at directory boundaries", () => {
    const path = "/Volumes/Archive/clients/northwind-logistics/monorepo-snapshots/2026-11-30/services/"
      + "route-optimizer/vendor/third_party/zig-cross-toolchain-patches/darwin-arm64/linker-scripts";
    const { values, elided } = layoutIdentifierTooltip(path);
    expect(elided).toBe(true);
    expect(values).toHaveLength(1);
    expect(values[0]!.length).toBeLessThanOrEqual(IDENTIFIER_TOOLTIP_MAX_LINES);
    const shown = values[0]!.join("");
    expect(shown).toMatch(/^\/Volumes\/Archive\/.*\/…\/.*\/darwin-arm64\/linker-scripts$/);
  });

  it("packs any path by the rules", () => {
    fc.assert(
      fc.property(pathArb, columnsArb, (path, columns) => {
        const segments = splitPathSegments(path);
        expectPackingRules(segments, packIdentifierSegments(segments, columns), columns);
      }),
      { numRuns: 100 },
    );
  });

  it("elides only past the line limit, keeping both ends", () => {
    fc.assert(
      fc.property(
        fc.array(pathArb, { minLength: 1, maxLength: 3 }),
        columnsArb,
        fc.integer({ min: 1, max: 4 }),
        (values, columns, maxLines) => {
          const layout = layoutIdentifierTooltip(values.join("\n"), columns, maxLines);
          const packed = values.map((value) => packIdentifierSegments(splitPathSegments(value), columns));
          expect(layout.elided).toBe(packed.some((value) => value.length > maxLines));
          expect(layout.values).toHaveLength(values.length);
          layout.values.forEach((lines, index) => {
            // Rule 5, value by value: a value that fits is packed unchanged,
            // and one that does not takes at most maxLines.
            if (packed[index]!.length <= maxLines) expect(lines).toEqual(packed[index]);
            else expect(lines.length).toBeLessThanOrEqual(maxLines);
          });
        },
      ),
      { numRuns: 100 },
    );
  });

  it("elides to the budget around one ellipsis, keeping a prefix and a suffix", () => {
    fc.assert(
      fc.property(pathArb, fc.integer({ min: 4, max: 200 }), (path, budget) => {
        const shown = elideIdentifierMiddle(path, budget);
        if (path.length <= budget) {
          expect(shown).toBe(path);
          return;
        }
        expect(shown.length).toBeLessThanOrEqual(budget);
        const at = shown.indexOf(IDENTIFIER_ELLIPSIS);
        expect(at).toBeGreaterThanOrEqual(0);
        expect(shown.indexOf(IDENTIFIER_ELLIPSIS, at + 1)).toBe(-1);
        const head = shown.slice(0, at);
        // A separator after the ellipsis stands for the dropped directories.
        const tail = shown.slice(at + 1).replace(/^[/\\](?=.)/, (sep) => (isSeparator(head.at(-1)) ? "" : sep));
        expect(path.startsWith(head)).toBe(true);
        expect(path.endsWith(tail)).toBe(true);
        expect(head.length + tail.length).toBeLessThan(path.length);
      }),
      { numRuns: 100 },
    );
  });

  it("never cuts a name closer than eight characters to its start", () => {
    // 45 of 56 columns used, then a name wider than a line that opens with a
    // `.`: the only break in reach is that dot, one character in. Cutting
    // there would end the line on a lone `.`; it fills the line instead.
    const lines = packIdentifierSegments(
      ["/Users/avery/.pwragent/worktrees/q7k2m9xp/ab/", ".crosscompiledtoolchainpatchesdarwinarm64linkerscriptsextra"],
      56,
    );
    expect(lines).toEqual([
      "/Users/avery/.pwragent/worktrees/q7k2m9xp/ab/.crosscompi",
      "ledtoolchainpatchesdarwinarm64linkerscriptsextra",
    ]);
  });
});
