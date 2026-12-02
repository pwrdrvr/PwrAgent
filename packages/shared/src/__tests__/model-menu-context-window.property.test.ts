import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { findModelOption, isOneMillionModelId } from "../model-menu";

/**
 * Rule: a saved Claude id selects the row of its 200k / 1M pair that runs the
 * window it names. `X[1m]` runs 1M and `X[200k]` runs 200k in any letter case
 * and whatever order the catalog lists the pair in; a bare `X` runs the
 * Default context window's row.
 */

const baseId = fc.stringMatching(/^[a-z][a-z0-9-]{0,20}$/u);
const mixCase = (suffix: string) =>
  fc.array(fc.boolean(), { minLength: suffix.length, maxLength: suffix.length })
    .map((upper) => [...suffix].map((char, index) => upper[index] ? char.toUpperCase() : char).join(""));

describe("findModelOption across a Claude context pair", () => {
  it("selects the row that runs the window the saved id names", () => {
    fc.assert(fc.property(
      baseId,
      fc.boolean(),
      fc.boolean(),
      fc.constantFrom("bare", "[1m]", "[200k]"),
      fc.option(fc.oneof(mixCase("[1m]"), mixCase("[200k]")), { nil: undefined }),
      (base, oneMillionFirst, oneMillionDefault, window, mixedSuffix) => {
        const standard = { id: `${base}[200k]`, ...(oneMillionDefault ? {} : { defaultContextVariant: true }) };
        const oneMillion = { id: `${base}[1m]`, ...(oneMillionDefault ? { defaultContextVariant: true } : {}) };
        const options = oneMillionFirst ? [oneMillion, standard] : [standard, oneMillion];
        const suffix = window === "bare" ? "" : mixedSuffix ?? window;
        const selected = findModelOption(options, `${base}${suffix}`);
        const wantsOneMillion = suffix === "" ? oneMillionDefault : isOneMillionModelId(suffix);
        expect(selected).toBe(wantsOneMillion ? oneMillion : standard);
      },
    ));
  });

  // Shrunk counterexample: a 1M id saved in another case found the 200k row.
  it("selects the 1M row for an upper-case [1M] id when the 200k row is listed first", () => {
    const options = [{ id: "a[200k]" }, { id: "a[1m]", defaultContextVariant: true }];
    expect(findModelOption(options, "a[1M]")).toBe(options[1]);
  });
});
