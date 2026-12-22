import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import {
  DESKTOP_FONT_WEIGHTS,
  DESKTOP_TEXT_SIZES,
  normalizeDesktopAppearanceFonts,
} from "@pwragent/shared/contracts/settings";
import { afterEach, describe, expect, it } from "vitest";
import { applyFontAttributes } from "../appearance";

/**
 * Two code paths write the font choices onto <html>: the inline script in
 * index.html, before the first paint, and `applyFontAttributes`, once React
 * runs. They are written in different languages and cannot share code, so
 * the rule is stated here: for any bridged fonts, both leave <html> in the
 * same state. A field the inline script forgets paints the first frame at
 * its default and then jumps when React arrives.
 */

const indexHtml = readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../index.html"),
  "utf8",
);
const inlineScript = indexHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";

type BridgedWindow = Window & { __pwragentAppearance?: unknown };

function resetRoot(): void {
  const root = document.documentElement;
  for (const attribute of [...root.getAttributeNames()]) {
    if (attribute !== "lang") root.removeAttribute(attribute);
  }
}

/** The font state of <html>: its attributes (bar the scheme's own) and the
 *  inline custom properties. Under the default "system" theme the script
 *  resolves the scheme through matchMedia into `data-theme`, which
 *  `applyAppearanceAttributes` owns, not `applyFontAttributes`. */
function fontState(): Record<string, string> {
  const root = document.documentElement;
  const state: Record<string, string> = {};
  for (const name of root.getAttributeNames()) {
    if (name === "lang" || name === "style" || name === "data-theme") continue;
    state[name] = root.getAttribute(name) ?? "";
  }
  for (const property of ["--interface-font-family", "--editor-font-family"]) {
    state[property] = root.style.getPropertyValue(property);
  }
  return state;
}

afterEach(() => {
  resetRoot();
  delete (window as BridgedWindow).__pwragentAppearance;
});

const family = fc.constantFrom("", "Inter", "Fira Sans", "JetBrains Mono", "ヒラギノ角ゴシック");
const fonts = fc.record({
  interfaceFamily: family,
  interfaceWeight: fc.constantFrom(...DESKTOP_FONT_WEIGHTS),
  interfaceTextSize: fc.constantFrom(...DESKTOP_TEXT_SIZES),
  editorFamily: family,
  editorWeight: fc.constantFrom(...DESKTOP_FONT_WEIGHTS),
  editorTextSize: fc.constantFrom(...DESKTOP_TEXT_SIZES),
});

describe("pre-paint font bootstrap", () => {
  it("is the inline script index.html runs", () => {
    expect(inlineScript).toContain("__pwragentAppearance");
  });

  it("leaves <html> exactly as applyFontAttributes does, for any fonts", () => {
    fc.assert(
      fc.property(fonts, (value) => {
        // The preload hands the script a normalized value; so does React.
        const normalized = normalizeDesktopAppearanceFonts(value);

        resetRoot();
        (window as BridgedWindow).__pwragentAppearance = { fonts: normalized };
        new Function(inlineScript)();
        const painted = fontState();

        resetRoot();
        applyFontAttributes(normalized);
        expect(painted).toEqual(fontState());
      }),
    );
  });
});
