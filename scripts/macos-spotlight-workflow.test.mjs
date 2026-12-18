import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parse } from "yaml";

test.each(["ci.yml", "release.yml", "unit-replay.yml"])("%s cannot gate tests on optional Spotlight tuning", (name) => {
  const workflow = readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
  const spotlightSteps = Object.values(parse(workflow).jobs)
    .flatMap((job) => job.steps ?? [])
    .flatMap((step) => step.parallel ?? [step])
    .filter((step) => /\bmdutil\b/.test(step.run ?? ""));
  expect(spotlightSteps.length).toBeGreaterThan(0);
  // Hosted volumes can be in kMDConfigSearchLevelTransitioning. Indexing is
  // only a performance optimization: every such step must be advisory and
  // bounded, as the unit-test and release lanes already require.
  for (const step of spotlightSteps) {
    expect(step["continue-on-error"]).toBe(true);
    const timeout = step["timeout-minutes"];
    expect(Number.isInteger(timeout)).toBe(true);
    expect(timeout).toBeGreaterThan(0);
    expect(timeout).toBeLessThanOrEqual(2);
  }
});
