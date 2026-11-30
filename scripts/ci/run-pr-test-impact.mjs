// Runs one lane of a narrowed or native-scoped plan from `write-pr-test-impact.mjs`.
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createVitest } from "vitest/node";
import { unitGroupFiles, unitGroups, unitLaneCount } from "./pr-test-impact.mjs";

const posix = (file) => file.split(path.sep).join("/");

function selectGroupFiles(plan, group) {
  if (group === "macos" && Array.isArray(plan.unit.macosSelected)) {
    return plan.unit.macosSelected;
  }
  if (group === "windows-main" && Array.isArray(plan.unit.windowsMainSelected)) {
    return plan.unit.windowsMainSelected;
  }
  if (plan.unit.mode !== "selected") {
    throw new Error(`The plan does not narrow the unit tests for ${group}`);
  }
  return unitGroupFiles(plan.unit.selected, group);
}

export async function runUnitImpact({
  plan,
  group,
  lane,
  cwd = process.cwd(),
  createVitestImpl = createVitest,
  summary = (line) => {
    console.log(line);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
  },
}) {
  const selected = selectGroupFiles(plan, group);
  const lanes = unitLaneCount(selected.length, group);
  const key = ({ project, file }) => JSON.stringify([project, file]);
  const expected = new Set(selected.map(key));
  // Pass the shard to Vitest so the configured sequencer reads `ctx.config.shard`
  // when we shard `specs` below; the CI reporter writes the report that the
  // retry step reads.
  const ctx = await createVitestImpl("test", {
    config: unitGroups[group].config,
    watch: false,
    run: true,
    reporters: ["default", "./scripts/ci/vitest-ci-reporter.mjs"],
    ...(lanes > 1 ? { shard: `${lane}/${lanes}` } : {}),
  });
  try {
    const identify = ({ project, moduleId }) => ({ project: project.name, file: posix(path.relative(cwd, moduleId)) });
    const specs = (await ctx.globTestSpecifications()).filter((spec) => expected.has(key(identify(spec))));
    if (!selected.length || specs.length !== selected.length) {
      throw new Error(`Narrowed plan for ${group} expected ${selected.length} files; Vitest collected ${specs.length}`);
    }
    // Vitest's `runTestSpecifications` runs every specification it receives
    // without calling `shard()`, so shard with the configured sequencer before
    // handing the lane's slice to the pool and `CiRetryReporter`.
    const laneSpecs = lanes > 1
      ? await new ctx.config.sequence.sequencer(ctx).shard(specs)
      : specs;
    const totalLabel = plan.unit.total ? ` of ${plan.unit.total}` : "";
    const laneSummary = lanes > 1
      ? `${laneSpecs.length} of ${specs.length}${totalLabel} test files (lane ${lane}/${lanes})`
      : `${specs.length}${totalLabel} test files in ${lanes} lane(s)`;
    summary(`Narrowed plan (${group}): ${laneSummary}.`);
    await ctx.standalone();
    const { testModules, unhandledErrors } = await ctx.runTestSpecifications(laneSpecs);
    // Preserve the CI reporter's distinct test failure code until close.
    if (unhandledErrors.length || testModules.some((module) => !module.ok())) process.exitCode ||= 1;
  } finally {
    await ctx.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [kind, group, lane] = process.argv.slice(2);
  const { plan } = JSON.parse(readFileSync(".local/ci/pr-test-impact/plan.json", "utf8"));
  if (kind === "unit") {
    await runUnitImpact({ plan, group, lane });
  } else {
    throw new Error(`Unknown narrowed run: ${kind}`);
  }
}
