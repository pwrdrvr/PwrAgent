import { DESKTOP_APPEARANCE_FONTS_DEFAULT } from "@pwragent/shared/contracts/settings";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyAppearanceAttributes,
  applyFontAttributes,
  readBridgedAppearance,
  resolveColorTheme,
} from "../appearance";

type BridgedWindow = Window & { __pwragentAppearance?: unknown };

afterEach(() => {
  const root = document.documentElement;
  for (const attribute of [
    "data-theme",
    "data-color-theme",
    "data-density",
    "data-sidebar-text",
    "data-transcript-text",
    "data-motion",
    "data-interface-font",
    "data-interface-weight",
    "data-interface-text",
    "data-editor-font",
    "data-editor-weight",
    "data-editor-text",
  ]) {
    root.removeAttribute(attribute);
  }
  root.removeAttribute("style");
  delete (window as BridgedWindow).__pwragentAppearance;
});

describe("resolveColorTheme", () => {
  it("picks the light theme in the light scheme and the dark theme otherwise", () => {
    expect(resolveColorTheme("light", "solarized-dark", "blue-light")).toBe("blue-light");
    expect(resolveColorTheme("dark", "solarized-dark", "blue-light")).toBe("solarized-dark");
  });
});

describe("applyAppearanceAttributes", () => {
  it("keeps data-theme as the scheme and recolors through data-color-theme", () => {
    const root = document.documentElement;

    applyAppearanceAttributes(
      "light",
      "gray-dark",
      "catppuccin-latte",
      "mission-control",
      "md",
      "md",
      false,
    );
    expect(root.dataset.theme).toBe("light");
    expect(root.dataset.colorTheme).toBe("catppuccin-latte");

    applyAppearanceAttributes(
      "dark",
      "gray-dark",
      "catppuccin-latte",
      "mission-control",
      "md",
      "md",
      false,
    );
    expect(root.hasAttribute("data-theme")).toBe(false);
    expect(root.dataset.colorTheme).toBe("gray-dark");

    // Tangerine is the bare :root pair, so the attribute goes away.
    applyAppearanceAttributes(
      "dark",
      "tangerine-dark",
      "catppuccin-latte",
      "mission-control",
      "md",
      "md",
      false,
    );
    expect(root.hasAttribute("data-color-theme")).toBe(false);
    applyAppearanceAttributes(
      "light",
      "gray-dark",
      "tangerine-light",
      "mission-control",
      "md",
      "md",
      false,
    );
    expect(root.hasAttribute("data-color-theme")).toBe(false);
  });
});

describe("applyAppearanceAttributes density", () => {
  it("sets data-density for each denser mode and clears it for Mission Control", () => {
    const root = document.documentElement;
    for (const density of ["compact", "minimal"] as const) {
      applyAppearanceAttributes("dark", "tangerine-dark", "tangerine-light", density, "md", "md", false);
      expect(root.dataset.density).toBe(density);
    }
    applyAppearanceAttributes("dark", "tangerine-dark", "tangerine-light", "mission-control", "md", "md", false);
    expect(root.hasAttribute("data-density")).toBe(false);
  });
});

describe("applyAppearanceAttributes motion", () => {
  it("sets data-motion=calm for calm motion and removes it for full motion", () => {
    const root = document.documentElement;
    applyAppearanceAttributes("dark", "tangerine-dark", "tangerine-light", "mission-control", "md", "md", true);
    expect(root.dataset.motion).toBe("calm");
    // Full motion is the bare :root: the attribute is absent, not "full".
    applyAppearanceAttributes("dark", "tangerine-dark", "tangerine-light", "mission-control", "md", "md", false);
    expect(root.hasAttribute("data-motion")).toBe(false);
  });
});

describe("applyFontAttributes", () => {
  it("names each chosen family as a quoted CSS string and marks it on <html>", () => {
    const root = document.documentElement;

    applyFontAttributes({
      interfaceFamily: "Fira Sans",
      interfaceWeight: "bold",
      interfaceTextSize: "xl",
      editorFamily: "JetBrains Mono",
      editorWeight: "bold",
      editorTextSize: "lg",
    });
    expect(root.style.getPropertyValue("--interface-font-family")).toBe('"Fira Sans"');
    expect(root.style.getPropertyValue("--editor-font-family")).toBe('"JetBrains Mono"');
    expect(root.hasAttribute("data-interface-font")).toBe(true);
    expect(root.hasAttribute("data-editor-font")).toBe(true);
    expect(root.dataset.interfaceWeight).toBe("bold");
    expect(root.dataset.editorWeight).toBe("bold");
    expect(root.dataset.editorText).toBe("lg");
    expect(root.dataset.interfaceText).toBe("xl");

    // The defaults are bare :root: every marker and property comes off.
    applyFontAttributes(DESKTOP_APPEARANCE_FONTS_DEFAULT);
    expect(root.style.getPropertyValue("--interface-font-family")).toBe("");
    expect(root.style.getPropertyValue("--editor-font-family")).toBe("");
    for (const attribute of [
      "data-interface-font",
      "data-interface-weight",
      "data-interface-text",
      "data-editor-font",
      "data-editor-weight",
      "data-editor-text",
    ]) {
      expect(root.hasAttribute(attribute), attribute).toBe(false);
    }
  });

  it("draws the default for a family CSS cannot quote safely", () => {
    const root = document.documentElement;
    applyFontAttributes({
      ...DESKTOP_APPEARANCE_FONTS_DEFAULT,
      interfaceFamily: 'Evil"; } body { display: none',
    });
    expect(root.style.getPropertyValue("--interface-font-family")).toBe("");
    expect(root.hasAttribute("data-interface-font")).toBe(false);
  });
});

describe("readBridgedAppearance", () => {
  it("reads bridged themes and falls back to Tangerine on anything else", () => {
    (window as BridgedWindow).__pwragentAppearance = {
      darkTheme: "solarized-dark",
      lightTheme: "blue-light",
    };
    expect(readBridgedAppearance()).toMatchObject({
      darkTheme: "solarized-dark",
      lightTheme: "blue-light",
    });

    // A dark theme in the light slot (or the reverse) is not a valid choice.
    (window as BridgedWindow).__pwragentAppearance = {
      darkTheme: "solarized-light",
      lightTheme: "dracula",
    };
    expect(readBridgedAppearance()).toMatchObject({
      darkTheme: "tangerine-dark",
      lightTheme: "tangerine-light",
    });
  });

  it("reads the bridged fonts through the shared gate", () => {
    (window as BridgedWindow).__pwragentAppearance = {
      fonts: {
        interfaceFamily: "Inter",
        interfaceWeight: "heavy",
        interfaceTextSize: "sm",
        editorFamily: ".SF NS",
        editorWeight: "bold",
        editorTextSize: "xl",
      },
    };
    expect(readBridgedAppearance().fonts).toEqual({
      interfaceFamily: "Inter",
      interfaceWeight: "regular",
      interfaceTextSize: "sm",
      editorFamily: "",
      editorWeight: "bold",
      editorTextSize: "xl",
    });

    delete (window as BridgedWindow).__pwragentAppearance;
    expect(readBridgedAppearance().fonts).toEqual(DESKTOP_APPEARANCE_FONTS_DEFAULT);
  });

  it("reads calm motion only from a literal true", () => {
    (window as BridgedWindow).__pwragentAppearance = { calmMotion: true };
    expect(readBridgedAppearance().calmMotion).toBe(true);

    (window as BridgedWindow).__pwragentAppearance = { calmMotion: "true" };
    expect(readBridgedAppearance().calmMotion).toBe(false);

    delete (window as BridgedWindow).__pwragentAppearance;
    expect(readBridgedAppearance().calmMotion).toBe(false);
  });
});
