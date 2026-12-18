import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  fontFamilyOptions,
  type InstalledFonts,
} from "../FontSettings";

/**
 * A font picker's list has to say the same thing Chromium does. CSS matches
 * a family name ASCII case-insensitively, and only that: `"avenir next"`
 * draws Avenir Next (measured in headless Chromium, the same width as
 * `"Avenir Next"`), while `"Avenir  Next"` with a doubled space draws the
 * fallback. A saved family is therefore installed exactly when some listed
 * family equals it ignoring ASCII case, and the picker must neither file a
 * drawing font under "Not installed" nor lose the saved value from its list.
 *
 * Names come from a tiny alphabet so case collisions, repeats and near
 * misses are common rather than rare.
 */

const MISSING_GROUP = "Not installed";
const INSTALLED_GROUP = "Installed on this computer";

const name = fc
  .array(fc.constantFrom("a", "A", "b", "B", " "), { minLength: 1, maxLength: 4 })
  .map((chars) => chars.join("").trim())
  .filter((family) => family.length > 0 && !family.includes("  "));

const installed: fc.Arbitrary<InstalledFonts> = fc.oneof(
  fc.constant({ status: "loading" } as const),
  fc.constant({ status: "unavailable" } as const),
  // The real list (`listFontFamilies`) is distinct by exact spelling only.
  fc.uniqueArray(name, { maxLength: 6 })
    .map((families) => ({ status: "ready", families }) as const),
);

const asciiLower = (value: string) =>
  value.replace(/[A-Z]/g, (char) => char.toLowerCase());

/** Chromium's answer: does this saved family draw on this machine? */
function draws(list: InstalledFonts, family: string): boolean | undefined {
  if (list.status !== "ready") return undefined;
  return list.families.some((listed) => asciiLower(listed) === asciiLower(family));
}

function check(list: InstalledFonts, current: string) {
  const options = fontFamilyOptions({
    defaultOption: { value: "", label: "Geist Sans" },
    installed: list,
    current,
  });
  const values = options.map((option) => option.value);

  // The default leads, and no two rows share a value.
  expect(options[0]?.value).toBe("");
  expect(new Set(values).size, `distinct values in ${JSON.stringify(values)}`).toBe(values.length);

  // The saved value is always choosable, so the closed picker names it.
  const selected = options.filter((option) => option.value === current);
  expect(selected, `one row holds ${JSON.stringify(current)}`).toHaveLength(1);

  if (current !== "") {
    const verdict = draws(list, current);
    expect(
      { current, group: selected[0]?.group },
      `${JSON.stringify(current)} among ${JSON.stringify(list)}`,
    ).toEqual({
      current,
      group: verdict === true
        ? INSTALLED_GROUP
        : verdict === false
          ? MISSING_GROUP
          : "Saved",
    });
  }

  // Every listed family is offered once, under its own spelling.
  if (list.status === "ready") {
    const installedLabels = options
      .filter((option) => option.group === INSTALLED_GROUP)
      .map((option) => option.label);
    expect([...installedLabels].sort()).toEqual([...list.families].sort());
  }
}

describe("font picker options agree with Chromium's family matching", () => {
  it("files a saved family Chromium draws under Installed, even in another case", () => {
    // Hand-edited `interface_font = "avenir next"`: it draws Avenir Next.
    check({ status: "ready", families: ["Avenir Next", "Charter"] }, "avenir next");
  });

  it("calls a family missing when only a spelling with other spaces is installed", () => {
    check({ status: "ready", families: ["Avenir Next"] }, "AvenirNext");
  });

  it("holds for any list and saved family", () => {
    fc.assert(
      fc.property(installed, fc.oneof(fc.constant(""), name), check),
      { numRuns: Number(process.env.MBT_RUNS ?? 200) },
    );
  });
});
