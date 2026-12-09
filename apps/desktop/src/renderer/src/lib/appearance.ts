/**
 * Appearance — theme + density runtime helpers (renderer side).
 *
 * Source of truth: per-profile `config.toml` `[general.appearance]`
 * block, owned by the main process. The desktop-settings-service
 * resolves it into `DesktopSettingsSnapshot.general.appearance`, the
 * renderer reads it through the existing settings IPC, and writes back
 * via `writeSettingsConfig({ general: { appearance: { theme, density } } })`.
 *
 * The flash-of-wrong-theme path is:
 *   main `readBootstrapAppearance` (sync file read)
 *     → BrowserWindow `additionalArguments`
 *     → preload `contextBridge.exposeInMainWorld("__pwragentAppearance", …)`
 *     → inline `<script>` in index.html sets `<html data-theme/data-density>`
 *     → React mounts with attributes already in place.
 *
 * This file only owns the *runtime* helpers that the React hook uses to
 * push appearance changes through to the DOM and to resolve "system" via
 * `matchMedia`. Persistence is handled by the parent App via writeConfig.
 */

import type {
  DesktopAppearanceDensity,
  DesktopAppearanceFonts,
  DesktopColorTheme,
  DesktopDarkTheme,
  DesktopLightTheme,
  DesktopAppearanceTheme,
  DesktopTextSize,
} from "@pwragent/shared/contracts/settings";
import {
  DESKTOP_APPEARANCE_DENSITY_DEFAULT,
  DESKTOP_APPEARANCE_FONTS_DEFAULT,
  DESKTOP_DARK_THEME_DEFAULT,
  DESKTOP_LIGHT_THEME_DEFAULT,
  DESKTOP_APPEARANCE_THEME_DEFAULT,
  DESKTOP_TEXT_SIZE_DEFAULT,
  isDesktopAppearanceDensity,
  isDesktopDarkTheme,
  isDesktopLightTheme,
  isDesktopTextSize,
  normalizeDesktopAppearanceFonts,
  normalizeDesktopFontFamily,
} from "@pwragent/shared/contracts/settings";

export type ThemePreference = DesktopAppearanceTheme;
export type DarkThemePreference = DesktopDarkTheme;
export type LightThemePreference = DesktopLightTheme;
export type DensityPreference = DesktopAppearanceDensity;
export type TextSizePreference = DesktopTextSize;
export type FontsPreference = DesktopAppearanceFonts;
export type ResolvedTheme = "dark" | "light";

export type AppearancePreference = {
  theme: ThemePreference;
  darkTheme: DarkThemePreference;
  lightTheme: LightThemePreference;
  density: DensityPreference;
  sidebarTextSize: TextSizePreference;
  transcriptTextSize: TextSizePreference;
  /** Looping status animations settle after two runs. */
  calmMotion: boolean;
  /** Installed fonts for the interface and the editor. */
  fonts: FontsPreference;
};

export const DEFAULT_APPEARANCE: AppearancePreference = {
  theme: DESKTOP_APPEARANCE_THEME_DEFAULT,
  darkTheme: DESKTOP_DARK_THEME_DEFAULT,
  lightTheme: DESKTOP_LIGHT_THEME_DEFAULT,
  density: DESKTOP_APPEARANCE_DENSITY_DEFAULT,
  sidebarTextSize: DESKTOP_TEXT_SIZE_DEFAULT,
  transcriptTextSize: DESKTOP_TEXT_SIZE_DEFAULT,
  calmMotion: false,
  fonts: { ...DESKTOP_APPEARANCE_FONTS_DEFAULT },
};

/** Resolve `"system"` to either `"dark"` or `"light"` by querying the
 *  OS preference. Explicit `"dark"` / `"light"` pass through. Returns
 *  `"dark"` in non-browser environments (e.g. SSR, tests without
 *  matchMedia). */
export function resolveTheme(preference: ThemePreference): ResolvedTheme {
  if (preference === "dark" || preference === "light") {
    return preference;
  }
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return "dark";
  }
  return window.matchMedia("(prefers-color-scheme: light)").matches
    ? "light"
    : "dark";
}

/** The color theme a window renders in: the dark or light theme the
 *  operator picked, chosen by the resolved scheme. */
export function resolveColorTheme(
  resolvedTheme: ResolvedTheme,
  darkTheme: DarkThemePreference,
  lightTheme: LightThemePreference,
): DesktopColorTheme {
  return resolvedTheme === "light" ? lightTheme : darkTheme;
}

/** Apply the resolved appearance to `<html>` via data-* attributes.
 *  CSS in app.css picks them up via attribute selectors. Removing the
 *  attribute (when the value is the default) keeps the cascade simple.
 *  `data-theme` stays the scheme (light or absent) whatever the color
 *  theme, so scheme-keyed consumers (brand marks, Mermaid) need no theme
 *  knowledge; `data-color-theme` only recolors the tokens. Tangerine is the
 *  bare `:root` / `:root[data-theme="light"]`, so it sets no attribute. */
export function applyAppearanceAttributes(
  resolvedTheme: ResolvedTheme,
  darkTheme: DarkThemePreference,
  lightTheme: LightThemePreference,
  density: DensityPreference,
  sidebarTextSize: TextSizePreference,
  transcriptTextSize: TextSizePreference,
  calmMotion: boolean,
): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (resolvedTheme === "light") {
    root.setAttribute("data-theme", "light");
  } else {
    root.removeAttribute("data-theme");
  }
  const colorTheme = resolveColorTheme(resolvedTheme, darkTheme, lightTheme);
  if (
    colorTheme !== DESKTOP_DARK_THEME_DEFAULT
    && colorTheme !== DESKTOP_LIGHT_THEME_DEFAULT
  ) {
    root.setAttribute("data-color-theme", colorTheme);
  } else {
    root.removeAttribute("data-color-theme");
  }
  // Mission control is the bare :root; every other density sets the
  // attribute its CSS overrides key on.
  if (density !== "mission-control") {
    root.setAttribute("data-density", density);
  } else {
    root.removeAttribute("data-density");
  }
  if (sidebarTextSize !== DESKTOP_TEXT_SIZE_DEFAULT) {
    root.setAttribute("data-sidebar-text", sidebarTextSize);
  } else {
    root.removeAttribute("data-sidebar-text");
  }
  if (transcriptTextSize !== DESKTOP_TEXT_SIZE_DEFAULT) {
    root.setAttribute("data-transcript-text", transcriptTextSize);
  } else {
    root.removeAttribute("data-transcript-text");
  }
  // Full motion is the bare :root; calm motion is the only value written.
  if (calmMotion) {
    root.setAttribute("data-motion", "calm");
  } else {
    root.removeAttribute("data-motion");
  }
}

/**
 * The CSS string for an installed family: the name in double quotes, or
 * `""` when it is empty or fails the shared gate. The gate refuses quotes,
 * backslashes and control characters, so no escaping is needed.
 */
export function cssFontFamilyString(family: string): string {
  const normalized = normalizeDesktopFontFamily(family);
  return normalized ? `"${normalized}"` : "";
}

function applyFontFamily(
  root: HTMLElement,
  family: string,
  attribute: string,
  property: string,
): void {
  const css = cssFontFamilyString(family);
  if (css) {
    root.style.setProperty(property, css);
    root.setAttribute(attribute, "");
  } else {
    root.style.removeProperty(property);
    root.removeAttribute(attribute);
  }
}

function applyOptionalAttribute(
  root: HTMLElement,
  attribute: string,
  value: string | undefined,
): void {
  if (value === undefined) {
    root.removeAttribute(attribute);
  } else {
    root.setAttribute(attribute, value);
  }
}

/** Apply the font choices to `<html>`, the same way the pre-paint bootstrap
 *  in index.html does: a picked family is an inline custom property plus a
 *  marker attribute, and each default is the attribute's absence. The FONTS
 *  section of app.css reads them. */
export function applyFontAttributes(fonts: FontsPreference): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  applyFontFamily(
    root,
    fonts.interfaceFamily,
    "data-interface-font",
    "--interface-font-family",
  );
  applyFontFamily(
    root,
    fonts.editorFamily,
    "data-editor-font",
    "--editor-font-family",
  );
  applyOptionalAttribute(
    root,
    "data-interface-weight",
    fonts.interfaceWeight === "bold" ? "bold" : undefined,
  );
  applyOptionalAttribute(
    root,
    "data-editor-weight",
    fonts.editorWeight === "bold" ? "bold" : undefined,
  );
  applyOptionalAttribute(
    root,
    "data-editor-text",
    fonts.editorTextSize === DESKTOP_TEXT_SIZE_DEFAULT
      ? undefined
      : fonts.editorTextSize,
  );
  applyOptionalAttribute(
    root,
    "data-interface-text",
    fonts.interfaceTextSize === DESKTOP_TEXT_SIZE_DEFAULT
      ? undefined
      : fonts.interfaceTextSize,
  );
}

/** Whether `applyAppearanceAttributes` (or the pre-paint bootstrap) has
 *  turned Calm motion on for this window. */
export function isCalmMotion(): boolean {
  return document.documentElement.dataset.motion === "calm";
}

/**
 * Read the appearance hint that the preload bridged in from main. This
 * mirrors the inline bootstrap script in index.html and is used by the
 * React hook for its initial state before the IPC snapshot arrives. The
 * snapshot — read on settings load — is authoritative; this is just a
 * synchronous bootstrap value.
 */
export function readBridgedAppearance(): AppearancePreference {
  if (typeof window === "undefined") return DEFAULT_APPEARANCE;
  const bridged = (window as unknown as {
    __pwragentAppearance?: Partial<AppearancePreference>;
  }).__pwragentAppearance;
  return {
    theme: normalizeTheme(bridged?.theme),
    darkTheme: normalizeDarkTheme(bridged?.darkTheme),
    lightTheme: normalizeLightTheme(bridged?.lightTheme),
    density: normalizeDensity(bridged?.density),
    sidebarTextSize: normalizeTextSize(bridged?.sidebarTextSize),
    transcriptTextSize: normalizeTextSize(bridged?.transcriptTextSize),
    calmMotion: bridged?.calmMotion === true,
    fonts: normalizeDesktopAppearanceFonts(bridged?.fonts),
  };
}

function normalizeTheme(value: unknown): ThemePreference {
  return value === "dark" || value === "light" || value === "system"
    ? value
    : DEFAULT_APPEARANCE.theme;
}

function normalizeDarkTheme(value: unknown): DarkThemePreference {
  return typeof value === "string" && isDesktopDarkTheme(value)
    ? value
    : DEFAULT_APPEARANCE.darkTheme;
}

function normalizeLightTheme(value: unknown): LightThemePreference {
  return typeof value === "string" && isDesktopLightTheme(value)
    ? value
    : DEFAULT_APPEARANCE.lightTheme;
}

function normalizeDensity(value: unknown): DensityPreference {
  return typeof value === "string" && isDesktopAppearanceDensity(value)
    ? value
    : DEFAULT_APPEARANCE.density;
}

function normalizeTextSize(value: unknown): TextSizePreference {
  return typeof value === "string" && isDesktopTextSize(value)
    ? value
    : DEFAULT_APPEARANCE.sidebarTextSize;
}
