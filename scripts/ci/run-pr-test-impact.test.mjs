import path from "node:path";
import fc from "fast-check";
import { expect, it } from "vitest";
import { BaseSequencer } from "vitest/node";
import LinuxUnitSequencer from "./linux-unit-sequencer.mjs";
import { unitLaneCount } from "./pr-test-impact.mjs";
import { runUnitImpact } from "./run-pr-test-impact.mjs";

const root = "/fixture/repository";

function makeFakeVitestFactory(allSpecs, sequencer, recordedRuns) {
  return async (_mode, options) => {
    const shard = options.shard
      ? (() => {
        const [index, count] = options.shard.split("/").map(Number);
        return { index, count };
      })()
      : undefined;
    return {
      config: {
        root,
        shard,
        sequence: { sequencer },
      },
      async globTestSpecifications() {
        return allSpecs;
      },
      async standalone() {},
      async runTestSpecifications(specs) {
        recordedRuns.push(specs.map((spec) => `${spec.project.name}:${path.posix.relative(root, spec.moduleId)}`));
        return { testModules: [], unhandledErrors: [] };
      },
      async close() {},
    };
  };
}

// Rule: when a narrowed unit plan fans out across multiple lanes, `runUnitImpact`
// must shard the collected specifications with the configured sequencer BEFORE
// passing them to `ctx.runTestSpecifications(...)` (which runs every spec it
// receives without sharding). Across lanes 1..N, every selected file must run
// in exactly one lane — zero duplicates and zero omissions.
it("partitions narrowed multi-lane selections into disjoint shards matching the configured sequencer", async () => {
  await fc.assert(fc.asyncProperty(
    fc.constantFrom(
      { group: "linux", sequencer: LinuxUnitSequencer, countRange: { min: 151, max: 350 } },
      { group: "windows-main", sequencer: BaseSequencer, countRange: { min: 26, max: 90 } },
    ),
    fc.integer({ min: 0, max: 10_000 }),
    async ({ group, sequencer, countRange }, seedOffset) => {
      const fileCount = countRange.min + (seedOffset % (countRange.max - countRange.min + 1));
      const lanes = unitLaneCount(fileCount, group);
      expect(lanes).toBeGreaterThan(1);

      const selected = Array.from({ length: fileCount }, (_, index) => ({
        project: group === "windows-main" ? "desktop-main" : (index % 3 === 0 ? "desktop-renderer" : "desktop-main"),
        file: `apps/desktop/src/__tests__/case-${index}.test.ts`,
      }));
      const allSpecs = selected.map(({ project, file }) => ({
        project: { name: project },
        moduleId: `${root}/${file}`,
      }));
      const plan = {
        unit: {
          mode: "selected",
          total: fileCount + 100,
          selected,
          ...(group === "windows-main" ? { windowsMainSelected: selected } : {}),
        },
      };

      const runs = [];
      for (let lane = 1; lane <= lanes; lane++) {
        await runUnitImpact({
          plan,
          group,
          lane: String(lane),
          cwd: root,
          createVitestImpl: makeFakeVitestFactory(allSpecs, sequencer, runs),
          summary: () => {},
        });
      }

      const expectedKeys = selected.map(({ project, file }) => `${project}:${file}`).sort();
      const observedKeys = runs.flat().sort();
      expect(observedKeys).toEqual(expectedKeys);
      for (const laneRun of runs) {
        expect(laneRun.length).toBeGreaterThan(0);
        expect(laneRun.length).toBeLessThan(fileCount);
      }
    },
  ), { numRuns: 10 });
});

it("runs all selected specs without sharding when the narrowed plan fits in a single lane", async () => {
  const selected = Array.from({ length: 5 }, (_, index) => ({
    project: "desktop-main",
    file: `apps/desktop/src/__tests__/single-${index}.test.ts`,
  }));
  const allSpecs = selected.map(({ project, file }) => ({
    project: { name: project },
    moduleId: `${root}/${file}`,
  }));
  const plan = { unit: { mode: "selected", total: 100, selected } };
  const runs = [];
  await runUnitImpact({
    plan,
    group: "linux",
    lane: "1",
    cwd: root,
    createVitestImpl: makeFakeVitestFactory(allSpecs, LinuxUnitSequencer, runs),
    summary: () => {},
  });
  expect(runs).toEqual([selected.map(({ project, file }) => `${project}:${file}`)]);
});
