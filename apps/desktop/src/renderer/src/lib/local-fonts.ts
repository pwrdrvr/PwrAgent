import { normalizeDesktopFontFamily } from "@pwragent/shared/contracts/settings";

/**
 * The font families installed on this machine, from the Local Font Access
 * API. PwrAgent ships no fonts for the operator to choose from: Settings →
 * General → Appearance offers these.
 *
 * `queryLocalFonts()` took 1.5s with 600 faces installed, so it runs at
 * most once per window and every picker shares the one answer. The main
 * process grants the `local-fonts` permission to the app's own top-level
 * document only (`main/shell/permission-policy.ts`); a frame it refuses, or
 * a runtime without the API, gets `undefined`, and each caller keeps its
 * bundled default.
 */

type LocalFontData = { family: string };
type LocalFontWindow = Window & {
  queryLocalFonts?: () => Promise<LocalFontData[]>;
};

let discovery: Promise<readonly string[] | undefined> | undefined;

/** Whether this runtime has the API at all. It can still be refused, so a
 *  `true` here is a reason to ask, not an answer. */
export function canListInstalledFonts(): boolean {
  return typeof (window as LocalFontWindow).queryLocalFonts === "function";
}

/** Every installed family a font picker can offer, or `undefined` when the
 *  fonts cannot be listed here. */
export function installedFontFamilies(): Promise<readonly string[] | undefined> {
  discovery ??= queryInstalledFontFamilies();
  return discovery;
}

async function queryInstalledFontFamilies(): Promise<readonly string[] | undefined> {
  const target = window as LocalFontWindow;
  if (typeof target.queryLocalFonts !== "function") return undefined;
  try {
    const fonts = await target.queryLocalFonts();
    return listFontFamilies(fonts.map((font) => font.family));
  } catch {
    // Denied, or not a secure context.
    return undefined;
  }
}

/**
 * One entry per family, in reading order. `queryLocalFonts()` lists every
 * face, so a family repeats once per weight and style. A family the shared
 * gate refuses is left out: Chromium will not match macOS's private `.`
 * faces by name, and a name CSS cannot quote safely cannot be applied.
 */
export function listFontFamilies(families: Iterable<string>): string[] {
  const distinct = new Set<string>();
  for (const family of families) {
    const normalized = normalizeDesktopFontFamily(family);
    if (normalized) distinct.add(normalized);
  }
  return [...distinct].sort((left, right) =>
    left.localeCompare(right, undefined, { sensitivity: "base" })
    || (left < right ? -1 : left > right ? 1 : 0),
  );
}
