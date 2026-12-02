import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { findModelOption, findOfferedModelOption, isOneMillionModelId } from "../model-menu";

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

/**
 * Rule: the id a backend can run is the catalog's own id, or a bare `X` whose
 * pair the catalog lists, which runs the Default context window's row. A
 * suffixed id the catalog does not list exactly is not offered: admission
 * never trades one window for the other or folds the suffix's case.
 */
describe("findOfferedModelOption across a Claude context pair", () => {
  it("offers exact ids and a bare id's Default-window row, nothing else", () => {
    fc.assert(fc.property(
      baseId,
      fc.boolean(),
      fc.boolean(),
      fc.constantFrom("[1m]", "[200k]", "both"),
      fc.oneof(fc.constant(""), mixCase("[1m]"), mixCase("[200k]")),
      (base, oneMillionFirst, oneMillionDefault, listed, suffix) => {
        const standard = { id: `${base}[200k]`, ...(oneMillionDefault ? {} : { defaultContextVariant: true }) };
        const oneMillion = { id: `${base}[1m]`, ...(oneMillionDefault ? { defaultContextVariant: true } : {}) };
        const pair = oneMillionFirst ? [oneMillion, standard] : [standard, oneMillion];
        // A catalog can list only one window of a model.
        const options = pair.filter((option) => listed === "both" || option.id.endsWith(listed));
        const id = `${base}${suffix}`;
        const expected = suffix === ""
          ? options.find((option) => option.defaultContextVariant)
          : options.find((option) => option.id === id);
        expect(findOfferedModelOption(options, id)).toBe(expected);
      },
    ));
  });

  // Shrunk counterexample: the lenient lookup offered the 200k row for a
  // 1M id the catalog does not list.
  it("does not offer the 200k row for an unlisted 1M id", () => {
    const options = [{ id: "a[200k]", defaultContextVariant: true }];
    expect(findModelOption(options, "a[1m]")).toBe(options[0]);
    expect(findOfferedModelOption(options, "a[1m]")).toBeUndefined();
  });
});
