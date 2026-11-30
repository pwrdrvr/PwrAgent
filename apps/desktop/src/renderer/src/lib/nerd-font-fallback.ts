/**
 * Shell prompts (Starship, Powerlevel10k, Oh My Posh) draw their icons and
 * segment separators from Nerd Font private-use codepoints. Geist Mono and
 * standard system monospace fonts carry none of them, and Chromium does not
 * synthesize or fall back to an unnamed font for private-use glyphs.
 *
 * Previously this module called `window.queryLocalFonts()` passively on mount,
 * which silently failed in Electron (no `local-fonts` permission handler and no
 * user activation), leaving prompts rendered as tofu boxes.
 *
 * Instead, PwrAgent lazily registers the bundled MIT-licensed `Symbols Nerd
 * Font Mono` face on first terminal open (zero startup cost when no terminal is
 * opened, zero permission prompts) and always places it plus an explicit
 * cross-platform Nerd Font fallback stack after the primary `--font-mono`
 * families and ahead of the trailing generic `monospace`. Geist Mono still
 * draws every ASCII/Latin glyph and sets the terminal cell size; the symbol
 * font only supplies private-use icons and Powerline glyphs.
 */

export const BUNDLED_NERD_FONT_FAMILY = "Symbols Nerd Font Mono";

/**
 * Explicit cross-platform Nerd Font fallback stack. `Symbols Nerd Font Mono`
 * leads so the lazily bundled face always resolves even on machines with no
 * locally installed Nerd Font; common installed mono Nerd Font names follow
 * across macOS, Linux, and Windows.
 */
export const NERD_FONT_FALLBACK_FAMILIES: readonly string[] = [
  BUNDLED_NERD_FONT_FAMILY,
  "Symbols Nerd Font",
  "MesloLGS Nerd Font Mono",
  "MesloLGS NF",
  "JetBrainsMono Nerd Font Mono",
  "JetBrainsMono Nerd Font",
  "Hack Nerd Font Mono",
  "Hack Nerd Font",
  "FiraCode Nerd Font Mono",
  "CaskaydiaCove Nerd Font Mono",
];

type FontFaceSetWithAdd = FontFaceSet & {
  add?: (font: FontFace) => unknown;
};

let bundledFontLoad: Promise<boolean> | undefined;
let bundledFontReady = false;

/** Whether the bundled Symbols Nerd Font Mono face has finished registering. */
export function isBundledNerdFontLoaded(): boolean {
  return bundledFontReady;
}

/**
 * Lazily loads and registers the bundled `Symbols Nerd Font Mono` webfont into
 * `document.fonts`. Runs at most once per window and never throws.
 */
export function ensureBundledNerdFontLoaded(): Promise<boolean> {
  bundledFontLoad ??= loadBundledNerdFontFace().then((loaded) => {
    bundledFontReady = loaded;
    return loaded;
  });
  return bundledFontLoad;
}

async function loadBundledNerdFontFace(): Promise<boolean> {
  if (typeof document === "undefined" || typeof FontFace === "undefined") {
    return false;
  }
  const fonts = (document as Document & { fonts?: FontFaceSetWithAdd }).fonts;
  if (!fonts || typeof fonts.add !== "function") {
    return false;
  }
  try {
    const assetModule = await import(
      "../assets/fonts/SymbolsNerdFontMono-Regular.ttf?url"
    );
    const url = assetModule.default;
    if (!url) return false;
    const face = new FontFace(
      BUNDLED_NERD_FONT_FAMILY,
      `url("${url}") format("truetype")`,
      { style: "normal", weight: "100 900" },
    );
    const loaded = await face.load();
    fonts.add(loaded);
    return true;
  } catch {
    return false;
  }
}

/**
 * Ranked so the cell grid stays even: the symbols-only font made for this
 * job first, then single-width "Mono" variants, then the rest. "Propo"
 * variants draw icons wider than a cell and are never picked. "NF" is the
 * v2 abbreviation powerlevel10k's "MesloLGS NF" still uses; "NFM" is v3's
 * for Mono.
 */
const NERD_FONT_RANKS: readonly RegExp[] = [
  /^Symbols Nerd Font Mono$/,
  /^Symbols Nerd Font$/,
  / Nerd Font Mono$/,
  / NFM$/,
  / Nerd Font$/,
  / NF$/,
];

export function pickNerdFontFamily(
  families: Iterable<string>,
): string | undefined {
  let best: { family: string; rank: number } | undefined;
  for (const family of new Set(families)) {
    const rank = NERD_FONT_RANKS.findIndex((pattern) => pattern.test(family));
    if (rank < 0) continue;
    if (
      !best
      || rank < best.rank
      || (rank === best.rank && family < best.family)
    ) {
      best = { family, rank };
    }
  }
  return best?.family;
}

/**
 * Returns `stack` with an optional preferred Nerd Font and the explicit
 * cross-platform Nerd Font fallback stack inserted just ahead of a trailing
 * generic family (`monospace` / `ui-monospace`), deduplicating any family
 * already named in `stack`.
 */
export function withNerdFontFallback(
  stack: string,
  preferredFamily?: string,
): string {
  const parts = stack.split(",").map((part) => part.trim()).filter(Boolean);
  const existing = new Set(parts.map((part) => stripQuotes(part).toLowerCase()));
  const candidates = [
    ...(preferredFamily ? [preferredFamily] : []),
    ...NERD_FONT_FALLBACK_FAMILIES,
  ];
  const additions: string[] = [];
  for (const family of candidates) {
    const cleaned = family.replace(/["\\]/g, "").trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (existing.has(key)) continue;
    existing.add(key);
    additions.push(`"${cleaned}"`);
  }
  if (additions.length === 0) return stack;
  const generic = parts.at(-1);
  if (generic && /^(monospace|ui-monospace)$/.test(generic)) {
    return [...parts.slice(0, -1), ...additions, generic].join(", ");
  }
  return [...parts, ...additions].join(", ");
}

function stripQuotes(family: string): string {
  return family.trim().replace(/^["']|["']$/g, "");
}
