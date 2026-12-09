import { act, cleanup, renderHook } from "@testing-library/react";
import { DESKTOP_TEXT_SIZES } from "@pwragent/shared/contracts/settings";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_APPEARANCE, type AppearancePreference } from "../appearance";
import { useAppearance } from "../useAppearance";

afterEach(() => {
  cleanup();
  const root = document.documentElement;
  for (const attribute of [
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
});

function mount(snapshotPreference: AppearancePreference | undefined) {
  const writeConfig = vi.fn(async () => true);
  const hook = renderHook(
    (props: { snapshotPreference: AppearancePreference | undefined }) =>
      useAppearance({
        snapshotPreference: props.snapshotPreference,
        writeConfig,
      }),
    { initialProps: { snapshotPreference } },
  );
  return { ...hook, writeConfig };
}

describe("useAppearance calm motion", () => {
  it("applies data-motion=calm, removes it again, and writes only the axis", () => {
    const { result, writeConfig } = mount(DEFAULT_APPEARANCE);
    expect(document.documentElement.hasAttribute("data-motion")).toBe(false);

    act(() => {
      result.current.setCalmMotion(true);
    });
    expect(result.current.appearance.calmMotion).toBe(true);
    expect(document.documentElement.dataset.motion).toBe("calm");
    expect(writeConfig).toHaveBeenLastCalledWith({
      general: { appearance: { calmMotion: true } },
    });

    act(() => {
      result.current.setCalmMotion(false);
    });
    expect(document.documentElement.hasAttribute("data-motion")).toBe(false);
    expect(writeConfig).toHaveBeenLastCalledWith({
      general: { appearance: { calmMotion: false } },
    });
  });

  it("adopts calm motion from a snapshot another window wrote", () => {
    const { result, rerender, writeConfig } = mount(DEFAULT_APPEARANCE);

    rerender({ snapshotPreference: { ...DEFAULT_APPEARANCE, calmMotion: true } });
    expect(result.current.appearance.calmMotion).toBe(true);
    expect(document.documentElement.dataset.motion).toBe("calm");
    // Adopting a snapshot is a read, never a write back.
    expect(writeConfig).not.toHaveBeenCalled();
  });
});

describe("useAppearance fonts", () => {
  it("applies a font change and writes only the fields that changed", () => {
    const { result, writeConfig } = mount(DEFAULT_APPEARANCE);
    const root = document.documentElement;

    act(() => {
      result.current.setFonts({ editorFamily: "JetBrains Mono", editorTextSize: "lg" });
    });
    expect(result.current.appearance.fonts).toEqual({
      ...DEFAULT_APPEARANCE.fonts,
      editorFamily: "JetBrains Mono",
      editorTextSize: "lg",
    });
    expect(root.style.getPropertyValue("--editor-font-family")).toBe('"JetBrains Mono"');
    expect(root.dataset.editorText).toBe("lg");
    expect(writeConfig).toHaveBeenLastCalledWith({
      general: {
        appearance: { fonts: { editorFamily: "JetBrains Mono", editorTextSize: "lg" } },
      },
    });

    // A field already at its value is not a change, and writes nothing.
    writeConfig.mockClear();
    act(() => {
      result.current.setFonts({ editorFamily: "JetBrains Mono", interfaceWeight: "bold" });
    });
    expect(writeConfig).toHaveBeenCalledTimes(1);
    expect(writeConfig).toHaveBeenLastCalledWith({
      general: { appearance: { fonts: { interfaceWeight: "bold" } } },
    });
    expect(root.dataset.interfaceWeight).toBe("bold");

    writeConfig.mockClear();
    act(() => {
      result.current.setFonts({ interfaceWeight: "bold" });
    });
    expect(writeConfig).not.toHaveBeenCalled();
  });

  it("adopts fonts from a snapshot another window wrote", () => {
    const { result, rerender, writeConfig } = mount(DEFAULT_APPEARANCE);
    const fonts = { ...DEFAULT_APPEARANCE.fonts, interfaceFamily: "Inter" };

    rerender({ snapshotPreference: { ...DEFAULT_APPEARANCE, fonts } });
    expect(result.current.appearance.fonts).toEqual(fonts);
    expect(document.documentElement.style.getPropertyValue("--interface-font-family"))
      .toBe('"Inter"');
    expect(writeConfig).not.toHaveBeenCalled();
  });

  it("adopts every interface text-size notch another window wrote", () => {
    const { result, rerender, writeConfig } = mount(DEFAULT_APPEARANCE);
    const root = document.documentElement;

    // Through every notch and back to "md" from each end: the adoption
    // effect names each font field, and a field it misses stays stale.
    for (const notch of [...DESKTOP_TEXT_SIZES, "md", "xl", "md"] as const) {
      const fonts = { ...DEFAULT_APPEARANCE.fonts, interfaceTextSize: notch };
      rerender({ snapshotPreference: { ...DEFAULT_APPEARANCE, fonts } });
      expect(result.current.appearance.fonts, notch).toEqual(fonts);
      expect(root.getAttribute("data-interface-text"), notch)
        .toBe(notch === "md" ? null : notch);
    }
    expect(writeConfig).not.toHaveBeenCalled();
  });

  it("applies and persists the interface text size alone", () => {
    const { result, writeConfig } = mount(DEFAULT_APPEARANCE);

    act(() => {
      result.current.setFonts({ interfaceTextSize: "lg" });
    });
    expect(document.documentElement.dataset.interfaceText).toBe("lg");
    expect(writeConfig).toHaveBeenLastCalledWith({
      general: { appearance: { fonts: { interfaceTextSize: "lg" } } },
    });
  });
});
