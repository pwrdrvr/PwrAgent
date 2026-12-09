import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DESKTOP_APPEARANCE_FONTS_DEFAULT,
  DESKTOP_FONT_FAMILY_MAX_LENGTH,
  DESKTOP_FONT_WEIGHTS,
  DESKTOP_TEXT_SIZES,
  normalizeDesktopAppearanceFonts,
  normalizeDesktopFontFamily,
  sameDesktopAppearanceFonts,
} from "../settings";

/**
 * A saved family name is written into CSS as a quoted string, on <html> and
 * in the pre-paint bootstrap. The gate is what makes that safe, so the rule
 * is stated over every string, not over a few names: a value the gate passes
 * can never end its CSS string or rule, and a real family name passes intact.
 */

// Characters that would end a CSS string, escape out of it, or end the rule.
const UNSAFE = /["'\\;{}<>\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

// Mostly ordinary name characters, with every unsafe class mixed in often
// enough that the shrinker has something to find.
const nameChar = fc.oneof(
  { weight: 6, arbitrary: fc.constantFrom(..."AaBbFfMmOoSsZz019 -_&+.") },
  { weight: 1, arbitrary: fc.constantFrom(..."\"'\\;{}<>\n\r\t\u0000\u007f\u0085\u2028\u2029") },
  { weight: 1, arbitrary: fc.string({ unit: "grapheme", minLength: 1, maxLength: 1 }) },
);
const anyName = fc.oneof(
  fc.string({ unit: nameChar, maxLength: DESKTOP_FONT_FAMILY_MAX_LENGTH + 8 }),
  fc.string({ unit: "binary", maxLength: 40 }),
);
// What OSes actually ship: letters, digits, spaces, a little punctuation, and
// non-Latin names such as "ヒラギノ角ゴシック".
const familyName = fc
  .tuple(
    fc.constantFrom(..."AFMSZaz", "ヒ", "宋"),
    fc.string({
      unit: fc.constantFrom(..."AaBbMmOoSsZz019 -_&+.", "ラ", "体"),
      maxLength: 40,
    }),
  )
  .map(([first, rest]) => `${first}${rest}`.trimEnd());

describe("desktop font family gate", () => {
  it("never passes a value that could end its CSS string or rule", () => {
    fc.assert(
      fc.property(anyName, (value) => {
        const family = normalizeDesktopFontFamily(value);
        if (family === "") return;
        expect(family).toBe(value.trim());
        expect(family).not.toMatch(UNSAFE);
        expect(family.startsWith(".")).toBe(false);
        expect(family.length).toBeLessThanOrEqual(DESKTOP_FONT_FAMILY_MAX_LENGTH);
        expect(normalizeDesktopFontFamily(family)).toBe(family);
      }),
      { numRuns: 500 },
    );
  });

  it("passes every real family name intact, surrounding space aside", () => {
    fc.assert(
      fc.property(familyName, fc.constantFrom("", " ", "  "), (name, pad) => {
        expect(normalizeDesktopFontFamily(`${pad}${name}${pad}`)).toBe(name);
      }),
    );
  });

  it("refuses macOS's private faces and anything that is not a string", () => {
    expect(normalizeDesktopFontFamily(".SF NS")).toBe("");
    expect(normalizeDesktopFontFamily(".AppleSystemUIFont")).toBe("");
    expect(normalizeDesktopFontFamily(undefined)).toBe("");
    expect(normalizeDesktopFontFamily(42)).toBe("");
    expect(normalizeDesktopFontFamily("x".repeat(DESKTOP_FONT_FAMILY_MAX_LENGTH + 1))).toBe("");
  });
});

describe("desktop appearance fonts", () => {
  it("fills every field from any value, keeping only what each accepts", () => {
    const field = fc.oneof(
      anyName,
      fc.constantFrom(...DESKTOP_FONT_WEIGHTS, ...DESKTOP_TEXT_SIZES),
      fc.anything(),
    );
    const raw = fc.oneof(
      fc.anything(),
      fc.record(
        {
          interfaceFamily: field,
          interfaceWeight: field,
          interfaceTextSize: field,
          editorFamily: field,
          editorWeight: field,
          editorTextSize: field,
        },
        { requiredKeys: [] },
      ),
    );
    fc.assert(
      fc.property(raw, (value) => {
        const fonts = normalizeDesktopAppearanceFonts(value);
        expect(Object.keys(fonts).sort()).toEqual(
          Object.keys(DESKTOP_APPEARANCE_FONTS_DEFAULT).sort(),
        );
        expect(fonts.interfaceFamily).toBe(normalizeDesktopFontFamily(fonts.interfaceFamily));
        expect(fonts.editorFamily).toBe(normalizeDesktopFontFamily(fonts.editorFamily));
        expect(DESKTOP_FONT_WEIGHTS).toContain(fonts.interfaceWeight);
        expect(DESKTOP_FONT_WEIGHTS).toContain(fonts.editorWeight);
        expect(DESKTOP_TEXT_SIZES).toContain(fonts.interfaceTextSize);
        expect(DESKTOP_TEXT_SIZES).toContain(fonts.editorTextSize);

        // A normalized value is its own normalization, and compares equal to
        // it: the renderer adopts a bridged value only when it differs.
        const again = normalizeDesktopAppearanceFonts(fonts);
        expect(again).toEqual(fonts);
        expect(sameDesktopAppearanceFonts(again, fonts)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it("tells any two different values apart", () => {
    const fonts = fc.record({
      interfaceFamily: fc.constantFrom("", "Inter", "Fira Sans"),
      interfaceWeight: fc.constantFrom(...DESKTOP_FONT_WEIGHTS),
      interfaceTextSize: fc.constantFrom(...DESKTOP_TEXT_SIZES),
      editorFamily: fc.constantFrom("", "Inter", "JetBrains Mono"),
      editorWeight: fc.constantFrom(...DESKTOP_FONT_WEIGHTS),
      editorTextSize: fc.constantFrom(...DESKTOP_TEXT_SIZES),
    });
    fc.assert(
      fc.property(fonts, fonts, (left, right) => {
        expect(sameDesktopAppearanceFonts(left, right)).toBe(
          JSON.stringify(left) === JSON.stringify(right),
        );
      }),
    );
  });
});
