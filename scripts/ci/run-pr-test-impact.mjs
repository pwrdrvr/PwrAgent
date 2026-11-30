// Runs one lane of a narrowed or native-scoped plan from `write-pr-test-impact.mjs`.
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { createVitest } from "vitest/node";
import { unitGroupFiles, unitGroups, unitLaneCount } from "./pr-test-impact.mjs";

const [kind, group, lane] = process.argv.slice(2);
const { plan } = JSON.parse(readFileSync(".local/ci/pr-test-impact/plan.json", "utf8"));
const posix = (file) => file.split(path.sep).join("/");
const summary = (line) => {
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
};

function selectGroupFiles() {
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

if (kind === "unit") {
  const selected = selectGroupFiles();
  const lanes = unitLaneCount(selected.length, group);
  const key = ({ project, file }) => JSON.stringify([project, file]);
  const expected = new Set(selected.map(key));
  const ctx = await createVitest("test", {
    config: unitGroups[group].config,
    watch: false,
    run: true,
    reporters: ["default", "./scripts/ci/vitest-ci-reporter.mjs"],
    ...(lanes > 1 ? { shard: `${lane}/${lanes}` } : {}),
  });
  try {
    const identify = ({ project, moduleId }) => ({ project: project.name, file: posix(path.relative(process.cwd(), moduleId)) });
    const specs = (await ctx.globTestSpecifications()).filter((spec) => expected.has(key(identify(spec))));
    if (!selected.length || specs.length !== selected.length) {
      throw new Error(`Narrowed plan for ${group} expected ${selected.length} files; Vitest collected ${specs.length}`);
    }
    const totalLabel = plan.unit.total ? ` of ${plan.unit.total}` : "";
    summary(`Narrowed plan (${group}): ${specs.length}${totalLabel} test files in ${lanes} lane(s).`);
    await ctx.standalone();
    // Vitest 5.1.1 sorts explicit specs but leaves sharding to the caller.
    const Sequencer = ctx.config.sequence.sequencer;
    const laneSpecs = ctx.config.shard ? await new Sequencer(ctx).shard(specs) : specs;
    // An unsharded lane runs every lane's work and overruns the step timeout
    // (Vitest 5.1.1 stopped sharding explicit specs; see docs/pr-test-impact.md).
    if (lanes > 1 && laneSpecs.length >= specs.length) {
      throw new Error(`Lane ${lane} of ${lanes} received all ${specs.length} selected files; the plan was not sharded`);
    }
    if (lanes > 1) summary(`Lane ${lane} of ${lanes}: ${laneSpecs.length} test files.`);
    const { testModules, unhandledErrors } = await ctx.runTestSpecifications(laneSpecs);
    // A second shard inside Vitest would drop files without failing a test.
    if (testModules.length !== laneSpecs.length) {
      summary(`Lane ${lane} planned ${laneSpecs.length} test files, but Vitest ran ${testModules.length}.`);
      process.exitCode ||= 1;
    }
    // Preserve the CI reporter's distinct test failure code until close.
    if (unhandledErrors.length || testModules.some((module) => !module.ok())) process.exitCode ||= 1;
  } finally {
    await ctx.close();
  }
} else {
  throw new Error(`Unknown narrowed run: ${kind}`);
}
