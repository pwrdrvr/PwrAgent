import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parse } from "yaml";

const shardArgument = /(--shard=\$\{\{ matrix\.lane \}\}\/)([0-9]+)(?=\s|$)/;

function unitSteps(workflow, job) {
  const source = readFileSync(new URL(`../.github/workflows/${workflow}`, import.meta.url), "utf8");
  const jobs = source.split(/^ {2}(?=[\w-]+:\n)/m);
  const steps = jobs.find((section) => section.startsWith(`${job}:\n`)).split(/^ {6}- /m);
  const ignored = workflow === "ci.yml"
    ? /^\s*(?:#|PWRAGENT_(?:NATIVE_ORACLE_PROFILE|GIT_BUNDLE_HANDOFF_TRACE_DIR):)/
    : /^\s*#/;
  const unit = steps.filter((step) => /^ {8}id: unit-(?:tests|completion|retry)$/m.test(step));
  if (workflow === "release.yml") {
    const releaseLanes = parse(source).jobs[job].strategy.matrix.lane;
    const testStep = unit.find((step) => /^ {8}id: unit-tests$/m.test(step));
    expect(testStep?.match(shardArgument)?.[2]).toBe(String(releaseLanes.length));
  }
  return unit.map((step) => step.split("\n").filter((line) => !ignored.test(line)).join("\n").trim()
    .replace(shardArgument, "$1<lanes>"));
}

test("release and full macOS CI use the same reporters, completion checks, and retry environment", () => {
  const ci = unitSteps("ci.yml", "test-macos");
  const release = unitSteps("release.yml", "test");
  expect(ci).toHaveLength(3);
  expect(release).toHaveLength(3);
  // PR tests and retries can reuse the unsigned fixture. Release builds it from source.
  const fixtureEnv = /\n +PWRAGENT_MCP_STDIO_TEST_ARTIFACT: \$\{\{ steps\.mcp-stdio\.outputs\.directory \}\}(?=\n)/;
  expect(ci[0]).toMatch(fixtureEnv);
  expect(ci[2]).toMatch(fixtureEnv);
  const full = ci[0].replace(fixtureEnv, "").replace(/\n\s+UNIT_MODE: [^\n]+/, "").replace(
    /run: \|\n\s+if [^\n]+\n\s+pnpm exec node scripts\/ci\/run-pr-test-impact\.mjs unit macos [^\n]+\n\s+else\n\s+([^\n]+)\n\s+fi$/,
    "run: $1",
  );
  expect([full, ci[1], ci[2].replace(fixtureEnv, "")]).toEqual(release);
});
