/**
 * Every shipped appearance, each color theme in the one scheme it renders
 * in, as e2e/a11y.spec.ts gates them. Tangerine is the plain dark/light pair.
 */
export type ThemeAppearance = { theme: "dark" | "light"; colorTheme?: string };

export const THEME_APPEARANCES: readonly ThemeAppearance[] = [
  { theme: "dark" },
  { theme: "light" },
  ...["catppuccin-mocha", "solarized-dark", "gray-dark", "blue-dark", "phosphor-dark"]
    .map((colorTheme) => ({ theme: "dark" as const, colorTheme })),
  ...["catppuccin-latte", "solarized-light", "gray-light", "blue-light"]
    .map((colorTheme) => ({ theme: "light" as const, colorTheme })),
];

export function appearanceName(appearance: ThemeAppearance): string {
  return appearance.colorTheme ?? `tangerine-${appearance.theme}`;
}
