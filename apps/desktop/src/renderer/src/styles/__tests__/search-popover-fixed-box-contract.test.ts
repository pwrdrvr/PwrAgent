import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { appStyleRules, parseStyleRules } from "./css-style-rules";

/**
 * A popover with its own search field keeps one box while the operator types.
 *
 * The branch picker sized itself from its results: `min-width`/`max-width`
 * with no `width`, `max-height` with no `height`. Typing narrowed the panel to
 * the longest surviving branch name and, because the panel is pinned by its
 * bottom edge above the trigger, dropped the search field toward the trigger
 * on every keystroke. The reaction picker did the same through its placement:
 * it measures its own box to choose above or below the anchor, so a shorter
 * result list moved it.
 *
 * The oracle: each panel below declares a definite `width` and `height` in
 * the rules that select it outright (no state, no media query), so its box
 * cannot depend on how many rows match. `max-*` caps stay allowed; they bound
 * the box by the viewport, not by the results. The messaging surface picker
 * sets its height inline from `placePanel`, and its own test checks that.
 *
 * Factory's panels live in its feature stylesheet, which is read alongside.
 */
const FIXED_BOX_PANELS: ReadonlyArray<readonly [string, string]> = [
  [".project-picker__pop", "directory picker (composer and to-do card)"],
  [".reference-picker__pop", "Add reference picker"],
  [".branch-picker__menu", "composer branch picker"],
  [".branch-picker--dialog .branch-picker__menu", "handoff dialog branch field"],
  [".branch-picker__menu--portal", "Details rail branch row"],
  [".review-branch-picker__menu", "review base-branch picker"],
  [".reaction-picker", "message reaction picker"],
  [".factory-linear-project-picker", "Factory Linear project field past 30 projects"],
];

const factoryCss = readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../features/factory/factory.css"),
  "utf8",
);
const STYLE_RULES = [...appStyleRules, ...parseStyleRules(factoryCss)];

const CONTENT_SIZED = /^(?:auto|fit-content|max-content|min-content)$/;

function effectiveDeclarations(selector: string): Map<string, string> {
  const declarations = new Map<string, string>();
  for (const rule of STYLE_RULES) {
    if (rule.atRules.length > 0 || !rule.selectors.includes(selector)) {
      continue;
    }
    for (const declaration of rule.body.split(";")) {
      const colon = declaration.indexOf(":");
      if (colon < 0) {
        continue;
      }
      declarations.set(
        declaration.slice(0, colon).trim(),
        declaration.slice(colon + 1).trim(),
      );
    }
  }
  return declarations;
}

/** The base selector a descendant-qualified variant inherits its box from. */
function baseSelector(selector: string): string {
  return selector.split(/\s+/).at(-1) ?? selector;
}

describe("search popovers keep a fixed box while filtering", () => {
  it.each(FIXED_BOX_PANELS)("%s (%s) declares a definite width and height", (selector) => {
    const inherited = effectiveDeclarations(baseSelector(selector));
    const own = effectiveDeclarations(selector);
    const width = own.get("width") ?? inherited.get("width");
    const height = own.get("height") ?? inherited.get("height");

    expect(width, `${selector} has no width; its results set it`).toBeDefined();
    expect(height, `${selector} has no height; its results set it`).toBeDefined();
    expect(width).not.toMatch(CONTENT_SIZED);
    expect(height).not.toMatch(CONTENT_SIZED);
  });
});
