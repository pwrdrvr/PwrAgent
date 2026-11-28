import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

const CHECK_SCRIPT = fileURLToPath(new URL("./lint-staged-property-budget.mjs", import.meta.url));
const TEST_FILE = "packages/example/has a space.test.ts";
const BASELINE = "scripts/property-budget-baseline.json";
const SOURCE = [
  'import fc from "fast-check";',
  'import { StateDb } from "./state-db";',
  "fc.assert(fc.property(fc.integer(), () => true), { numRuns: RUNS });",
].join("\n");

it("checks the indexed test and baseline independently of working-copy edits", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pwragent-staged-budget-"));
  const options = { cwd, encoding: "utf8" };
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=.git/disabled-hooks", ...args,
  ], options);
  const check = () => spawnSync(process.execPath, [CHECK_SCRIPT], options);
  const write = (path, content) => writeFileSync(join(cwd, path), content, "utf8");
  const writeBaseline = (files) => write(BASELINE, JSON.stringify({ schemaVersion: 1, files }));

  try {
    git("init", "--quiet");
    mkdirSync(join(cwd, "packages", "example"), { recursive: true });
    mkdirSync(join(cwd, "scripts"));
    writeBaseline({});
    write(TEST_FILE, SOURCE.replace("RUNS", "5"));
    git("add", ".");
    git("commit", "--quiet", "-m", "fixture");

    const overBudget = SOURCE.replace("RUNS", "Number(process.env.MBT_RUNS ?? 5)");
    write(TEST_FILE, overBudget);
    write("README.md", "Unrelated change");
    git("add", "README.md");
    expect(check()).toMatchObject({ status: 0, stdout: "" });

    git("add", TEST_FILE);
    write(TEST_FILE, SOURCE.replace("RUNS", "5"));
    writeBaseline({ [TEST_FILE]: { heavyFixture: 1 } });
    expect(check()).toMatchObject({
      status: 1,
      stderr: expect.stringContaining("dynamic/unbounded numRuns exceeds 5"),
    });

    // A baseline-only change must scan tests outside the diff.
    git("add", BASELINE);
    write(TEST_FILE, overBudget);
    git("add", TEST_FILE);
    git("commit", "--quiet", "-m", "baselined fixture");
    writeBaseline({});
    git("add", BASELINE);
    expect(check()).toMatchObject({ status: 1, stderr: expect.stringContaining(TEST_FILE) });

    git("mv", TEST_FILE, "packages/example/renamed.test.ts");
    write("packages/example/renamed.test.ts", SOURCE.replace("RUNS", "5"));
    git("add", "packages/example/renamed.test.ts");
    expect(check()).toMatchObject({
      status: 0,
      stdout: expect.stringContaining("1 staged test files scanned"),
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
