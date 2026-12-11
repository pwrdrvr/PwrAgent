import {
  act,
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
  vi.unstubAllGlobals();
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
// Renders the Appearance card's Interface and Editor groups.
async function loadFontSettings() {
  const { TypeSettingsGroups } = await import("../FontSettings");
  return function FontSettings(props: { appearanceController: AppearanceController }) {
    return (
      <div className="settings-fields">
        <TypeSettingsGroups appearanceController={props.appearanceController} />
      </div>
    );
  };
}

/** The group labels and field labels in document order, so a test can say
 *  which group a field sits under. */
function groupedFieldLabels(container: HTMLElement): string[] {
  return [
    ...container.querySelectorAll(
      ".settings-group-label, [role='radiogroup'], [role='combobox'], figcaption",
    ),
  ].map((node) =>
    node.classList.contains("settings-group-label")
      ? `# ${node.textContent}`
      : node.getAttribute("aria-label") ?? node.textContent ?? "",
  );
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

  it("groups each surface's font, weight and text size, with the preview under the editor's", async () => {
    const FontSettings = await loadFontSettings();
    const { container } = render(<FontSettings appearanceController={controller()} />);
    expect(groupedFieldLabels(container)).toEqual([
      "# Interface",
      "Interface font",
      "Interface weight",
      "Sidebar text size",
      "Transcript text size",
      "Menu text size",
      "# Editor",
      "Editor font",
      "Editor weight",
      "Editor text size",
      "Editor preview",
    ]);
  });

  it("sets only the text-size axis that moved", async () => {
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
    // The closed picker names the saved family, so the note says what draws.
    expect(
      screen.getByText(
        "Comic Code isn't installed on this computer, so Geist Sans draws instead.",
      ),
    ).toBeTruthy();
  });

  it("names the interface font as the editor's stand-in only while it is installed", async () => {
    installFonts(["Menlo", "Fira Sans"]);
    const FontSettings = await loadFontSettings();
    const { rerender } = render(
      <FontSettings
        appearanceController={controller({
          interfaceFamily: "Fira Sans",
          editorFamily: "Comic Code",
        })}
      />,
    );
    await screen.findByText(
      "Comic Code isn't installed on this computer, so Fira Sans draws instead.",
    );

    rerender(
      <FontSettings
        appearanceController={controller({
          interfaceFamily: "Avenir Next",
          editorFamily: "Comic Code",
        })}
      />,
    );
    expect(
      screen.getByText(
        "Avenir Next isn't installed on this computer, so Geist Sans draws instead.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "Comic Code isn't installed on this computer, so Geist Sans draws instead.",
      ),
    ).toBeTruthy();
  });

  it("treats a saved font in another case as installed, as CSS does", async () => {
    // A hand-edited `editor_font = "menlo"` draws Menlo: family names match
    // case-insensitively. The picker shows the Menlo row as chosen.
    installFonts(["Menlo", "Fira Sans"]);
    const FontSettings = await loadFontSettings();
    render(<FontSettings appearanceController={controller({ editorFamily: "menlo" })} />);
    const editorFont = screen.getByRole("combobox", { name: "Editor font" });
    await waitFor(() => {
      expect(selectOptionLabels(editorFont)).toEqual(["Same as interface", "Fira Sans", "Menlo"]);
    });
    expect(screen.queryByText(/isn't installed/)).toBeNull();
  });

  it("says nothing about a missing font while the list is still loading", async () => {
    Object.defineProperty(window, "queryLocalFonts", {
      configurable: true,
      value: vi.fn(() => new Promise(() => {})),
    });
    const FontSettings = await loadFontSettings();
    render(
      <FontSettings appearanceController={controller({ interfaceFamily: "Comic Code" })} />,
    );
    expect(screen.queryByText(/isn't installed/)).toBeNull();
    expect(
      screen.getAllByText("Listing the fonts installed on this computer…"),
    ).not.toHaveLength(0);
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

  it("files a saved font under Saved, not Installed, when the list can't be read", async () => {
    const { fontFamilyOptions } = await import("../FontSettings");
    const defaultOption = { value: "", label: "Geist Sans" };
    for (const installed of [
      { status: "unavailable" as const },
      { status: "loading" as const },
    ]) {
      expect(
        fontFamilyOptions({ defaultOption, installed, current: "Comic Neue" })
          .map((option) => [option.label, option.group]),
      ).toEqual([
        ["Geist Sans", "PwrAgent"],
        ["Comic Neue", "Saved"],
      ]);
    }

    const FontSettings = await loadFontSettings();
    render(
      <FontSettings appearanceController={controller({ interfaceFamily: "Comic Neue" })} />,
    );
    expect(
      screen.getByText(
        "This computer's fonts could not be listed, so only the default and the saved font are offered.",
      ),
    ).toBeTruthy();
  });

  it("samples each listed face, but not a missing one", async () => {
    const { fontFamilyOptions } = await import("../FontSettings");
    const options = fontFamilyOptions({
      defaultOption: { value: "", label: "Geist Sans" },
      installed: { status: "ready", families: ["Menlo", "Fira Sans"] },
      current: "Comic Neue",
    });
    const sampled = (option: (typeof options)[number]) => {
      const { container } = render(<>{option.leading}</>);
      const sample = container.querySelector(".font-sample");
      const kind = !sample ? "none"
        : sample.classList.contains("font-sample--missing") ? "missing"
        : "face";
      cleanup();
      return kind;
    };
    expect(options.map((option) => [option.label, sampled(option)])).toEqual([
      ["Geist Sans", "none"],
      ["Comic Neue", "missing"],
      ["Menlo", "face"],
      ["Fira Sans", "face"],
    ]);
    // A saved family the list could not confirm may still draw: sample it.
    expect(
      fontFamilyOptions({
        defaultOption: { value: "", label: "Geist Sans" },
        installed: { status: "unavailable" },
        current: "Comic Neue",
      })[1]?.leading,
    ).toBeTruthy();
  });

  it("gives a sample its face only once it nears the visible list", async () => {
    let reveal: ((entries: Partial<IntersectionObserverEntry>[]) => void) | undefined;
    const disconnect = vi.fn();
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: (entries: Partial<IntersectionObserverEntry>[]) => void) {
        reveal = callback;
      }
      observe() {}
      disconnect = disconnect;
    });
    const { FontSample } = await import("../FontSettings");
    const { container } = render(<FontSample family={'"Menlo"'} />);
    const sample = container.querySelector<HTMLElement>(".font-sample")!;
    expect(sample.style.getPropertyValue("--font-sample-family")).toBe("");

    act(() => reveal?.([{ isIntersecting: false }]));
    expect(sample.style.getPropertyValue("--font-sample-family")).toBe("");

    act(() => reveal?.([{ isIntersecting: true }]));
    expect(sample.style.getPropertyValue("--font-sample-family")).toBe('"Menlo"');
    expect(disconnect).toHaveBeenCalled();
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
