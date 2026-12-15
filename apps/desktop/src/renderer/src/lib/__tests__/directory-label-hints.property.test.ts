import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { directoryLabelHints } from "../directory-label-hints";

const HOME = "/Users/fixture-user";

describe("directoryLabelHints", () => {
  it("names the differing parent of two same-named projects", () => {
    const hints = directoryLabelHints([
      { key: "a", label: "PwrSuiteLab", path: `${HOME}/pwrdrvr/PwrSuiteLab` },
      { key: "b", label: "PwrSuiteLab", path: `${HOME}/github/PwrSuiteLab` },
      { key: "c", label: "PwrAgnt", path: `${HOME}/pwrdrvr/PwrAgnt` },
    ], HOME);
    expect(Object.fromEntries(hints)).toEqual({ a: "pwrdrvr", b: "github" });
  });

  it("walks further up when the nearest parents match", () => {
    const hints = directoryLabelHints([
      { key: "a", label: "app", path: `${HOME}/work/src/app` },
      { key: "b", label: "App", path: `${HOME}/play/src/app` },
    ], HOME);
    expect(Object.fromEntries(hints)).toEqual({ a: "work", b: "play" });
  });

  it("keeps the root when one checkout sits directly under it", () => {
    const hints = directoryLabelHints([
      { key: "home", label: "lab", path: `${HOME}/lab` },
      { key: "nested", label: "lab", path: `${HOME}/github/lab` },
      { key: "outside", label: "lab", path: "/srv/lab" },
    ], HOME);
    expect(Object.fromEntries(hints)).toEqual({ home: "~", nested: "github", outside: "srv" });
  });

  it("gives no hint to a name used once, or twice at the same path", () => {
    const hints = directoryLabelHints([
      { key: "a", label: "PwrAgnt", path: `${HOME}/pwrdrvr/PwrAgnt` },
      { key: "b", label: "PwrAgnt", path: `${HOME}/pwrdrvr/PwrAgnt/` },
      { key: "c", label: "Other", path: `${HOME}/other` },
    ], HOME);
    expect(hints.size).toBe(0);
  });

  // The rule: within a group of same-named folders at different paths, every
  // folder has a hint, no two hints are equal, and each hint is a run of the
  // folder's own path segments, so it never names a folder it isn't in.
  it("gives same-named folders distinct hints drawn from their own paths", () => {
    const segment = fc.constantFrom("a", "b", "c", "src", "pwrdrvr", "github", "A");
    const parents = fc.uniqueArray(
      fc.oneof(
        fc.array(segment, { minLength: 0, maxLength: 4 }).map((parts) => [HOME, ...parts].join("/")),
        fc.array(segment, { minLength: 1, maxLength: 4 }).map((parts) => `/${parts.join("/")}`),
      ),
      { minLength: 2, maxLength: 6 },
    );
    fc.assert(
      fc.property(parents, fc.constantFrom("PwrSuiteLab", "lab"), (parentPaths, name) => {
        const entries = parentPaths.map((parent, index) => ({
          key: `k${index}`,
          label: name,
          path: `${parent}/${name}`,
        }));
        const hints = directoryLabelHints(entries, HOME);
        const values = entries.map((entry) => hints.get(entry.key));
        expect(values.every((value) => typeof value === "string" && value.length > 0)).toBe(true);
        expect(new Set(values).size).toBe(values.length);
        for (const entry of entries) {
          const display = entry.path.startsWith(HOME) ? `~${entry.path.slice(HOME.length)}` : entry.path;
          const hint = hints.get(entry.key)!;
          const trimmed = hint === "/" || hint === "~" ? hint : hint.replace(/^\/+/, "");
          expect(display.includes(trimmed)).toBe(true);
        }
      }),
      { numRuns: 100 },
    );
  });
});
