import { readFileSync } from "node:fs";
import path from "node:path";
import fc from "fast-check";
import { expect, it } from "vitest";
import { BaseSequencer } from "vitest/node";
import { shardMacosUnitSpecifications } from "./macos-unit-shards.mjs";

const { files: costs } = JSON.parse(readFileSync(new URL("./macos-unit-costs.json", import.meta.url), "utf8"));
const root = path.resolve("fixture", "checkout");
const specification = (directory, project, file) => ({
  moduleId: path.join(directory, file),
  project: { name: project },
});
const laneIds = (count) => Array.from({ length: count }, (_, index) => index + 1);
const partition = (specs, directory, count) => laneIds(count).map((index) =>
  shardMacosUnitSpecifications(specs, directory, { index, count }));
const keys = (specs, directory) => specs.map(({ moduleId, project }) =>
  JSON.stringify([project.name, path.relative(directory, moduleId)])).sort();

it("separates the measured macOS restart and conformance outliers packed together by the path hash", async () => {
  const main = "apps/desktop/src/main/__tests__";
  const renderer = "apps/desktop/src/renderer/src/features";
  const paths = [
    [`${main}/archive-worktree-restart.test.ts`, "desktop-main"],
    [`${main}/owner-conformance.test.ts`, "desktop-main"],
    [`${main}/checkout-hibernation.test.ts`, "desktop-main"],
    [`${renderer}/settings/__tests__/settings-screen.test.tsx`, "desktop-renderer"],
    [`${renderer}/composer/__tests__/composer.test.tsx`, "desktop-renderer"],
  ];
  const specs = paths.map(([file, project]) => specification(root, project, file));
  const weight = new Map(specs.map((spec, index) => [spec, costs[paths[index][0]]]));
  const peak = (lanes) => Math.max(...lanes.map((lane) => lane.reduce((sum, spec) => sum + weight.get(spec), 0)));
  const hashLanes = await Promise.all(laneIds(4).map((index) =>
    new BaseSequencer({ config: { root, shard: { index, count: 4 } } }).shard(specs)));

  // Five files on four lanes require a pair. The two shortest files
  // together give the smallest possible peak.
  const durations = [...weight.values()].sort((a, b) => a - b);
  const minimumPeak = Math.max(durations.at(-1), durations[0] + durations[1]);
  expect(peak(hashLanes)).toBeGreaterThan(minimumPeak);
  expect(peak(partition(specs, root, 4))).toBe(minimumPeak);
});

it("owns every measured and new project/file exactly once, independent of discovery order and checkout path", () => {
  fc.assert(fc.property(
    fc.uniqueArray(fc.integer({ min: 0, max: 2_000 }), { minLength: 1, maxLength: 40 }),
    fc.integer({ min: 1, max: 8 }),
    (files, count) => {
      const entries = [
        ["desktop-main", "apps/desktop/src/main/__tests__/owner-conformance.test.ts"],
        ...files.flatMap((id) => ["desktop-main", "desktop-renderer", "shared"].map((project) =>
          [project, `new/${id}.test.ts`])),
      ];
      const specs = entries.map(([project, file]) => specification(root, project, file));
      const lanes = partition(specs, root, count);
      expect(keys(lanes.flat(), root)).toEqual(keys(specs, root));

      const otherRoot = path.resolve("other", "checkout");
      const relocated = entries.toReversed().map(([project, file]) => specification(otherRoot, project, file));
      expect(partition(relocated, otherRoot, count).map((lane) => keys(lane, otherRoot)))
        .toEqual(lanes.map((lane) => keys(lane, root)));
    },
  ));
});
