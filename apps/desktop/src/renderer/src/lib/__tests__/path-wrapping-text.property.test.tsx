import { act, render } from "@testing-library/react";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { cssRuleBody } from "../../styles/__tests__/css-rule-body";
import { DataTooltipLayer } from "../DataTooltipLayer";
import { splitPathSegments, splitPathWrappingText } from "../path-wrapping-segments";
import { PathWrappingText } from "../path-wrapping-text";

/**
 * A path in a tooltip wraps only at a directory boundary.
 *
 * Browsers break a line after a hyphen and never after a slash, so the
 * transcript skill chip's tooltip broke
 * `…/.agents/skills/token-miser-live-test/SKILL.md` as `…/skills/token-` /
 * `miser-live-test/SKILL.md`, splitting a directory name in two. Every plain
 * tooltip renders through PathWrappingText, which cuts each path after its
 * separators into inline blocks (`.path-wrapping-text__segment`), so the only
 * places a line may end inside a path are between directories.
 *
 * jsdom has no line layout, so these tests pin the two halves the layout
 * depends on: where the cuts fall, and the stylesheet that turns each cut
 * into the only break opportunity. A headless Chromium model over real
 * app.css (random paths, prefixes and box widths) checked the combination:
 * the old single text node broke inside names, as in the report; the
 * segments never did, and no character left the box.
 */
const SCREENSHOT_PATH =
  "/Users/dev/.codex/worktrees/a1b2c3d4/Harbor/.agents/skills/token-miser-live-test/SKILL.md";

const isSeparator = (char: string): boolean => char === "/" || char === "\\";

const name = fc
  .array(fc.stringMatching(/^[A-Za-z0-9._~]{1,8}$/), { minLength: 1, maxLength: 4, size: "max" })
  .map((words) => words.join("-"));
const separators = fc.constantFrom("/", "\\", "//");
const pathArb = fc
  .tuple(
    fc.constantFrom("", "/", "~/", "https://", "C:\\", "./"),
    fc.array(fc.tuple(name, separators), { minLength: 1, maxLength: 10, size: "max" }),
    fc.option(name, { nil: undefined }),
  )
  .map(([lead, parts, tail]) => lead + parts.map(([part, sep]) => part + sep).join("") + (tail ?? ""));
const prose = fc.constantFrom("", "Open ", "Linked directory: ", "\n", " — ", "Click to view markdown");

function expectDirectoryCuts(path: string, segments: string[]): void {
  // Nothing added, dropped or reordered.
  expect(segments.join("")).toBe(path);
  segments.forEach((segment, index) => {
    expect(segment.length).toBeGreaterThan(0);
    const last = index === segments.length - 1;
    // A cut falls right after a separator run, so every segment but the last
    // ends on one, and no line can start on a bare separator.
    if (!last) expect(isSeparator(segment.at(-1) ?? "")).toBe(true);
    if (index > 0) expect(isSeparator(segment[0] ?? "")).toBe(false);
    // And never anywhere else: inside a segment, a separator is followed only
    // by another separator, or ends it.
    for (let i = 0; i < segment.length - 1; i++) {
      if (isSeparator(segment[i] ?? "") && i > 0 && !isSeparator(segment[i - 1] ?? "")) {
        expect(isSeparator(segment[i + 1] ?? "")).toBe(true);
      }
    }
  });
}

describe("path wrapping text", () => {
  it("cuts the reported skill path only at its slashes", () => {
    const segments = splitPathSegments(SCREENSHOT_PATH);
    expect(segments).toContain("token-miser-live-test/");
    expect(segments.at(-1)).toBe("SKILL.md");
    expect(segments[0]).toBe("/Users/");
    expectDirectoryCuts(SCREENSHOT_PATH, segments);
  });

  it("keeps a URL scheme and a drive root with the name after them", () => {
    expect(splitPathSegments("https://github.com/pwrdrvr/PwrAgent")).toEqual([
      "https://", "github.com/", "pwrdrvr/", "PwrAgent",
    ]);
    expect(splitPathSegments("C:\\Users\\dev\\repo-name")).toEqual(["C:\\", "Users\\", "dev\\", "repo-name"]);
    expect(splitPathSegments("//server/share")).toEqual(["//server/", "share"]);
  });

  it("cuts any path at directory boundaries and preserves the text", () => {
    fc.assert(
      fc.property(pathArb, (path) => expectDirectoryCuts(path, splitPathSegments(path))),
      { numRuns: 100 },
    );
  });

  it("finds every path in tooltip prose and changes no character", () => {
    fc.assert(
      fc.property(fc.array(fc.oneof(prose, pathArb), { maxLength: 6 }), (parts) => {
        const text = parts.join(" ");
        const pieces = splitPathWrappingText(text);
        expect(pieces.map((piece) => (piece.kind === "text" ? piece.text : piece.segments.join(""))).join(""))
          .toBe(text);
        for (const piece of pieces) {
          if (piece.kind === "text") {
            // Prose keeps no separator outside a path.
            expect(/[/\\]/.test(piece.text)).toBe(false);
          } else {
            expect(/\s/.test(piece.segments.join(""))).toBe(false);
            expectDirectoryCuts(piece.segments.join(""), piece.segments);
          }
        }
      }),
      { numRuns: 100 },
    );
  });

  it("renders prose without a path as the plain string", () => {
    const { container } = render(<div>{PathWrappingText({ text: "Plan mode is on" })}</div>);
    expect(container.innerHTML).toBe("<div>Plan mode is on</div>");
  });

  it("shows a data-tooltip path in directory segments with its text unchanged", async () => {
    const tooltip = `${SCREENSHOT_PATH}\nClick to view markdown · Right-click for skill actions`;
    const screen = render(<>
      <button type="button" className="tooltip-target" data-tooltip={tooltip}>Skill</button>
      <DataTooltipLayer />
    </>);
    await act(async () => {
      screen.getByRole("button", { name: "Skill" }).focus();
    });
    const shown = await screen.findByRole("tooltip");
    expect(shown.textContent).toBe(tooltip);
    const segments = [...shown.querySelectorAll(".path-wrapping-text__segment")].map((node) => node.textContent);
    expect(segments).toEqual(splitPathSegments(SCREENSHOT_PATH));
  });

  it("makes each segment the only place a path line can end, without overflow", () => {
    const segment = cssRuleBody(".path-wrapping-text__segment");
    expect(segment).toMatch(/display:\s*inline-block;/);
    expect(segment).toMatch(/max-width:\s*100%;/);
    expect(segment).toMatch(/overflow-wrap:\s*anywhere;/);
    // A word with no break opportunity at all (a hash, one long name) still
    // has to stay inside the tooltip's border.
    expect(cssRuleBody(".viewport-tooltip")).toMatch(/overflow-wrap:\s*break-word;/);
  });
});
