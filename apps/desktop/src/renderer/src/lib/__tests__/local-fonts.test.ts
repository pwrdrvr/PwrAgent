import { afterEach, describe, expect, it, vi } from "vitest";
import { listFontFamilies } from "../local-fonts";

describe("listFontFamilies", () => {
  it("lists each family once, in reading order, without the private faces", () => {
    expect(
      listFontFamilies([
        "Menlo",
        "inter",
        "Inter",
        ".SF NS",
        "Fira Code",
        "Menlo",
        "  Andale Mono ",
        'Evil"Face',
        "",
      ]),
    ).toEqual(["Andale Mono", "Fira Code", "Inter", "inter", "Menlo"]);
  });
});

describe("installedFontFamilies", () => {
  afterEach(() => {
    Reflect.deleteProperty(window, "queryLocalFonts");
    vi.resetModules();
  });

  it("asks once per window and shares the answer", async () => {
    const queryLocalFonts = vi.fn(async () => [
      { family: "Menlo" },
      { family: "Menlo" },
      { family: "Fira Code" },
    ]);
    Object.defineProperty(window, "queryLocalFonts", {
      configurable: true,
      value: queryLocalFonts,
    });
    const module = await import("../local-fonts");

    expect(module.canListInstalledFonts()).toBe(true);
    await expect(module.installedFontFamilies()).resolves.toEqual(["Fira Code", "Menlo"]);
    await expect(module.installedFontFamilies()).resolves.toEqual(["Fira Code", "Menlo"]);
    expect(queryLocalFonts).toHaveBeenCalledTimes(1);
  });

  it("answers undefined where the API is missing or refused", async () => {
    let module = await import("../local-fonts");
    expect(module.canListInstalledFonts()).toBe(false);
    await expect(module.installedFontFamilies()).resolves.toBeUndefined();

    vi.resetModules();
    Object.defineProperty(window, "queryLocalFonts", {
      configurable: true,
      value: vi.fn(async () => {
        throw new DOMException("Permission denied", "NotAllowedError");
      }),
    });
    module = await import("../local-fonts");
    await expect(module.installedFontFamilies()).resolves.toBeUndefined();
  });
});
