import "../src/renderer/src/styles/fonts.css";
import "../src/renderer/src/styles/app.css";

/**
 * Muted text inside a surface that paints an accent tint, in the real
 * stylesheet. Each case's markup copies its component's, so the stylesheet
 * resolves the same color and background it does in the app.
 */
const fixture = {
  render(html: string, theme: "dark" | "light", colorTheme?: string): void {
    const root = document.documentElement;
    root.dataset.theme = theme;
    if (colorTheme) root.dataset.colorTheme = colorTheme;
    else delete root.dataset.colorTheme;
    // A container of its own: app.css sizes #root to the window.
    const cases = document.createElement("div");
    cases.id = "cases";
    cases.style.cssText = "padding: 16px; width: 420px; background: var(--bg-app);";
    cases.innerHTML = html;
    document.getElementById("root")!.replaceChildren(cases);
  },
};

declare global {
  interface Window {
    accentTintText: typeof fixture;
  }
}

window.accentTintText = fixture;
