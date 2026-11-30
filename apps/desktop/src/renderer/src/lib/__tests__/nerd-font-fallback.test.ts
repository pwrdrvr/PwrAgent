import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUNDLED_NERD_FONT_FAMILY,
  NERD_FONT_FALLBACK_FAMILIES,
  pickNerdFontFamily,
  withNerdFontFallback,
} from "../nerd-font-fallback";

const MONO_STACK =
  '"Geist Mono", "SF Mono", "JetBrains Mono", Consolas, monospace';

describe("pickNerdFontFamily", () => {
  it("prefers the symbols-only font made for fallback", () => {
    expect(pickNerdFontFamily([
      "MesloLGS NF",
      "MesloLGL Nerd Font Mono",
      "Symbols Nerd Font",
      "Symbols Nerd Font Mono",
    ])).toBe("Symbols Nerd Font Mono");
  });

  it("takes a single-width Mono variant over the others", () => {
    expect(pickNerdFontFamily([
      "MesloLGM Nerd Font",
      "MesloLGM Nerd Font Propo",
      "MesloLGM Nerd Font Mono",
      "MesloLGL Nerd Font Mono",
      "MesloLGL Nerd Font Mono",
    ])).toBe("MesloLGL Nerd Font Mono");
  });

  it("recognizes the abbreviated names powerlevel10k and v3 install", () => {
    expect(pickNerdFontFamily(["Menlo", "MesloLGS NF"])).toBe("MesloLGS NF");
    expect(pickNerdFontFamily(["MesloLGS NF", "Hack NFM"])).toBe("Hack NFM");
  });

  it("never picks a proportional variant or an ordinary font", () => {
    expect(pickNerdFontFamily([
      "Hack Nerd Font Propo",
      "Hack NFP",
      "Menlo",
      "SF Mono",
    ])).toBeUndefined();
  });
});

describe("withNerdFontFallback", () => {
  it("always inserts Symbols Nerd Font Mono and explicit cross-platform fallbacks ahead of monospace", () => {
    const stack = withNerdFontFallback(MONO_STACK);
    const parts = stack.split(",").map((part) => part.trim());
    expect(parts[0]).toBe('"Geist Mono"');
    expect(parts[4]).toBe(`"${BUNDLED_NERD_FONT_FAMILY}"`);
    expect(parts).toContain('"MesloLGS NF"');
    expect(parts).toContain('"JetBrainsMono Nerd Font Mono"');
    expect(parts.at(-1)).toBe("monospace");
  });

  it("places a preferred Nerd Font ahead of the fallback list without duplicating", () => {
    const stack = withNerdFontFallback(MONO_STACK, "MesloLGS NF");
    const parts = stack.split(",").map((part) => part.trim());
    expect(parts[4]).toBe('"MesloLGS NF"');
    expect(parts[5]).toBe(`"${BUNDLED_NERD_FONT_FAMILY}"`);
    expect(parts.filter((part) => part === '"MesloLGS NF"')).toHaveLength(1);
    expect(parts.at(-1)).toBe("monospace");
  });

  it("appends fallbacks when the stack ends without a generic family", () => {
    const stack = withNerdFontFallback('"Geist Mono"', "Hack NFM");
    const parts = stack.split(",").map((part) => part.trim());
    expect(parts[0]).toBe('"Geist Mono"');
    expect(parts[1]).toBe('"Hack NFM"');
    expect(parts[2]).toBe(`"${BUNDLED_NERD_FONT_FAMILY}"`);
  });

  it("preserves leading fonts, trailing generic, and uniqueness for any stack (property)", () => {
    const familyArb = fc.stringMatching(/^[A-Za-z0-9 ]{1,20}$/)
      .map((name) => name.trim())
      .filter((name) => name.length > 0 && !/^(monospace|ui-monospace)$/i.test(name));
    fc.assert(
      fc.property(
        fc.array(familyArb, { minLength: 1, maxLength: 4 }),
        fc.boolean(),
        fc.option(familyArb, { nil: undefined }),
        (families, withGeneric, preferred) => {
          const base = [
            ...families.map((f) => `"${f}"`),
            ...(withGeneric ? ["monospace"] : []),
          ].join(", ");
          const result = withNerdFontFallback(base, preferred);
          const parts = result.split(",").map((part) => part.trim());
          const normalized = parts.map((part) => part.replace(/^["']|["']$/g, "").toLowerCase());
          // Primary font stays first so cell metrics never shift.
          expect(normalized[0]).toBe(families[0]!.toLowerCase());
          // Every explicit fallback family is present.
          for (const fallback of NERD_FONT_FALLBACK_FAMILIES) {
            expect(normalized).toContain(fallback.toLowerCase());
          }
          // Trailing generic remains last when present.
          if (withGeneric) {
            expect(parts.at(-1)).toBe("monospace");
          }
          // No duplicate entries added beyond any duplicates already in the input.
          const addedNormalized = normalized.slice(
            families.length,
            withGeneric ? -1 : undefined,
          );
          expect(new Set(addedNormalized).size).toBe(addedNormalized.length);
        },
      ),
      { numRuns: 50 },
    );
  });
});

describe("ensureBundledNerdFontLoaded", () => {
  const originalFontFace = globalThis.FontFace;
  const originalFonts = Object.getOwnPropertyDescriptor(document, "fonts");

  afterEach(() => {
    if (originalFontFace === undefined) {
      Reflect.deleteProperty(globalThis, "FontFace");
    } else {
      globalThis.FontFace = originalFontFace;
    }
    if (originalFonts) {
      Object.defineProperty(document, "fonts", originalFonts);
    } else {
      Reflect.deleteProperty(document, "fonts");
    }
    Reflect.deleteProperty(window, "queryLocalFonts");
    vi.resetModules();
  });

  it("lazily registers Symbols Nerd Font Mono once per window without calling queryLocalFonts", async () => {
    const queryLocalFonts = vi.fn();
    Object.defineProperty(window, "queryLocalFonts", {
      configurable: true,
      value: queryLocalFonts,
    });
    const add = vi.fn();
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: { add },
    });
    const load = vi.fn(async function (this: unknown) { return this; });
    const created: Array<{ family: string; source: string }> = [];
    globalThis.FontFace = class FakeFontFace {
      family: string;
      source: string;
      constructor(family: string, source: string) {
        this.family = family;
        this.source = source;
        created.push({ family, source });
      }
      load = load;
    } as unknown as typeof FontFace;

    const module = await import("../nerd-font-fallback");
    expect(module.isBundledNerdFontLoaded()).toBe(false);
    await expect(module.ensureBundledNerdFontLoaded()).resolves.toBe(true);
    await expect(module.ensureBundledNerdFontLoaded()).resolves.toBe(true);
    expect(module.isBundledNerdFontLoaded()).toBe(true);
    expect(created).toHaveLength(1);
    expect(created[0]!.family).toBe(BUNDLED_NERD_FONT_FAMILY);
    expect(created[0]!.source).toContain('format("truetype")');
    expect(add).toHaveBeenCalledTimes(1);
    expect(queryLocalFonts).not.toHaveBeenCalled();
  });

  it("resolves false gracefully when FontFace is unavailable or fails", async () => {
    Reflect.deleteProperty(globalThis, "FontFace");
    let module = await import("../nerd-font-fallback");
    await expect(module.ensureBundledNerdFontLoaded()).resolves.toBe(false);
    expect(module.isBundledNerdFontLoaded()).toBe(false);

    vi.resetModules();
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: { add: vi.fn() },
    });
    globalThis.FontFace = class FailingFontFace {
      load = vi.fn(async () => { throw new Error("decode failed"); });
    } as unknown as typeof FontFace;
    module = await import("../nerd-font-fallback");
    await expect(module.ensureBundledNerdFontLoaded()).resolves.toBe(false);
  });
});
