import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { NavigationDirectoryView } from "../../../lib/navigation-loaded-rows";
import { projectPickerRows } from "../ProjectPicker";

const LIMIT = 10;
const NAMES = ["PwrAgnt", "PwrGit", "orca", "t3code", "bb", "Legacy", "PwrSnap"];

function directory(index: number, name: string, latestUpdatedAt: number | undefined, kind: "directory" | "unlinked") {
  return {
    key: `directory:/code/${name}-${index}`,
    kind,
    label: `${name}-${index}`,
    path: `/code/${name}-${index}`,
    ...(latestUpdatedAt === undefined ? {} : { latestUpdatedAt }),
  } satisfies NavigationDirectoryView;
}

const directories = fc.array(
  fc.record({
    name: fc.constantFrom(...NAMES),
    latestUpdatedAt: fc.option(fc.integer({ min: 0, max: 50 }), { nil: undefined }),
    unlinked: fc.boolean(),
  }),
  { maxLength: 30, size: "max" },
).map((rows) => rows.map((row, index) =>
  directory(index, row.name, row.latestUpdatedAt, row.unlinked && index % 5 === 0 ? "unlinked" : "directory")));

function matches(row: NavigationDirectoryView, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return !needle || `${row.label}\n${row.path ?? ""}`.toLowerCase().includes(needle);
}

describe("projectPickerRows", () => {
  it("lists the most recent of every pickable directory matching the query, ten at most", () => {
    fc.assert(fc.property(directories, fc.constantFrom("", "pwr", "LEGACY", " orca ", "zzz"), (all, query) => {
      const rows = projectPickerRows(all, query);
      const eligible = all.filter((row) => row.kind !== "unlinked" && matches(row, query));
      const recency = (row: NavigationDirectoryView) => row.latestUpdatedAt ?? 0;

      expect(rows.length).toBe(Math.min(LIMIT, eligible.length));
      for (const row of rows) expect(eligible).toContain(row);
      for (let index = 1; index < rows.length; index += 1) {
        expect(recency(rows[index - 1]!)).toBeGreaterThanOrEqual(recency(rows[index]!));
      }
      const floor = rows.length ? recency(rows[rows.length - 1]!) : Infinity;
      for (const row of eligible) {
        if (!rows.includes(row)) expect(recency(row)).toBeLessThanOrEqual(floor);
      }
    }));
  });

  it("finds a project older than the ten recent ones", () => {
    // The shrunk counterexample: search filtered only the recent ten, so the
    // eleventh-most-recent project could never be found.
    const recent = Array.from({ length: LIMIT }, (_, index) => directory(index, "PwrAgnt", 100 + index, "directory"));
    const legacy = directory(LIMIT, "Legacy", 1, "directory");
    expect(projectPickerRows([...recent, legacy], "")).not.toContain(legacy);
    expect(projectPickerRows([...recent, legacy], "legacy")).toEqual([legacy]);
  });
});
