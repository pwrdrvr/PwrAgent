import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { DESKTOP_APPEARANCE_FONTS_DEFAULT } from "@pwragent/shared/contracts/settings";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppearanceController } from "../../../lib/useAppearance";
import { chooseSelectOption, selectOptionLabels } from "../../../test/select";

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "queryLocalFonts");
  vi.resetModules();
});

function controller(
  fonts: Partial<AppearanceController["appearance"]["fonts"]> = {},
): AppearanceController {
  return {
    appearance: {
      theme: "dark",
      darkTheme: "tangerine-dark",
      lightTheme: "tangerine-light",
      density: "mission-control",
      sidebarTextSize: "md",
      transcriptTextSize: "md",
      calmMotion: false,
      fonts: { ...DESKTOP_APPEARANCE_FONTS_DEFAULT, ...fonts },
      resolvedTheme: "dark",
    },
    setTheme: vi.fn(),
    setDarkTheme: vi.fn(),
    setLightTheme: vi.fn(),
    setDensity: vi.fn(),
    setSidebarTextSize: vi.fn(),
    setTranscriptTextSize: vi.fn(),
    setCalmMotion: vi.fn(),
    setFonts: vi.fn(),
    setAppearance: vi.fn(),
  };
}

function installFonts(families: string[]) {
  Object.defineProperty(window, "queryLocalFonts", {
    configurable: true,
    value: vi.fn(async () => families.map((family) => ({ family }))),
  });
}

// local-fonts caches one answer per window, so each test loads it fresh.
// Renders the Appearance card's Fonts and Text size groups together.
async function loadFontSettings() {
  const { FontFields, TextSizeFields } = await import("../FontSettings");
  return function FontSettings(props: { appearanceController: AppearanceController }) {
    return (
      <div className="settings-fields">
        <FontFields appearanceController={props.appearanceController} />
        <TextSizeFields appearanceController={props.appearanceController} />
      </div>
    );
  };
}

describe("Appearance fonts and text sizes", () => {
  it("offers the installed fonts and sets only the field that moved", async () => {
    installFonts(["Menlo", "Fira Sans", "Menlo"]);
    const FontSettings = await loadFontSettings();
    const appearance = controller();
    render(<FontSettings appearanceController={appearance} />);

    const interfaceFont = screen.getByRole("combobox", { name: "Interface font" });
    await waitFor(() => {
      expect(selectOptionLabels(interfaceFont)).toEqual([
        "Geist Sans",
        "Fira Sans",
        "Menlo",
      ]);
    });
    chooseSelectOption(interfaceFont, /Fira Sans/);
    expect(appearance.setFonts).toHaveBeenLastCalledWith({ interfaceFamily: "Fira Sans" });

    const editorFont = screen.getByRole("combobox", { name: "Editor font" });
    expect(selectOptionLabels(editorFont)[0]).toBe("Same as interface");
    chooseSelectOption(editorFont, /Menlo/);
    expect(appearance.setFonts).toHaveBeenLastCalledWith({ editorFamily: "Menlo" });

    fireEvent.click(
      within(screen.getByRole("radiogroup", { name: "Editor weight" }))
        .getByRole("radio", { name: "Bold" }),
    );
    expect(appearance.setFonts).toHaveBeenLastCalledWith({ editorWeight: "bold" });
  });

  it("groups every text size together, each setting only its own axis", async () => {
    const FontSettings = await loadFontSettings();
    const appearance = controller();
    render(<FontSettings appearanceController={appearance} />);

    const sizes = screen
      .getAllByRole("radiogroup")
      .map((group) => group.getAttribute("aria-label"))
      .filter((label) => label?.endsWith("text size"));
    expect(sizes).toEqual([
      "Sidebar text size",
      "Transcript text size",
      "Menu text size",
      "Editor text size",
    ]);

    const pick = (name: string, notch: string) => {
      fireEvent.click(
        within(screen.getByRole("radiogroup", { name })).getByRole("radio", { name: notch }),
      );
    };
    pick("Sidebar text size", "L");
    expect(appearance.setSidebarTextSize).toHaveBeenLastCalledWith("lg");
    pick("Transcript text size", "XS");
    expect(appearance.setTranscriptTextSize).toHaveBeenLastCalledWith("xs");
    pick("Editor text size", "XL");
    expect(appearance.setFonts).toHaveBeenLastCalledWith({ editorTextSize: "xl" });
    expect(appearance.setFonts).toHaveBeenCalledTimes(1);
  });

  it("shows the saved menu text size and sets only that field", async () => {
    const FontSettings = await loadFontSettings();
    const appearance = controller({ interfaceTextSize: "lg" });
    render(<FontSettings appearanceController={appearance} />);

    const size = screen.getByRole("radiogroup", { name: "Menu text size" });
    expect(
      within(size).getByRole("radio", { name: "L" }).getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      within(size).getAllByRole("radio").map((radio) => radio.textContent),
    ).toEqual(["XS", "S", "M", "L", "XL"]);

    fireEvent.click(within(size).getByRole("radio", { name: "XL" }));
    expect(appearance.setFonts).toHaveBeenLastCalledWith({ interfaceTextSize: "xl" });
  });

  it("keeps naming a saved font that is no longer installed", async () => {
    installFonts(["Menlo"]);
    const FontSettings = await loadFontSettings();
    render(
      <FontSettings appearanceController={controller({ editorFamily: "Comic Code" })} />,
    );

    const editorFont = screen.getByRole("combobox", { name: "Editor font" });
    await waitFor(() => {
      expect(selectOptionLabels(editorFont)).toEqual([
        "Same as interface",
        "Comic Code",
        "Menlo",
      ]);
    });
    expect(editorFont.textContent).toContain("Comic Code");
  });

  it("says why only the default is offered when fonts cannot be listed", async () => {
    const FontSettings = await loadFontSettings();
    render(<FontSettings appearanceController={controller()} />);

    expect(
      screen.getAllByText(
        "This computer's fonts could not be listed, so only the default is offered.",
      ),
    ).not.toHaveLength(0);
    expect(
      selectOptionLabels(screen.getByRole("combobox", { name: "Interface font" })),
    ).toEqual(["Geist Sans"]);
  });

  it("captions the editor preview", async () => {
    const FontSettings = await loadFontSettings();
    render(<FontSettings appearanceController={controller()} />);
    // jsdom names no figure from its caption, so find it through the caption.
    const preview = screen.getByText("Editor preview").closest("figure");
    expect(preview?.className).toBe("font-preview");
    expect(preview?.querySelector(".font-preview__sample")?.textContent).toContain(
      "open a pull request",
    );
  });
});
