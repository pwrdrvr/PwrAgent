import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

const CHECK_SCRIPT = fileURLToPath(new URL("./lint-staged-property-budget.mjs", import.meta.url));
const CHECKER_PATH = "scripts/lint-property-budget.mjs";
const CHECKER_SOURCE = readFileSync(new URL("./lint-property-budget.mjs", import.meta.url), "utf8");
const TEST_FILE = "packages/example/has a space.test.ts";
const BASELINE = "scripts/property-budget-baseline.json";
const SOURCE = [
  'import fc from "fast-check";',
  'import { StateDb } from "./state-db";',
  "fc.assert(fc.property(fc.integer(), () => true), { numRuns: RUNS });",
].join("\n");

function withFixture(replay) {
  const localVariables = execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" });
  const scratch = mkdtempSync(join(tmpdir(), "pwragent-staged-budget-"));
  const cwd = join(scratch, "fixture");
  // Model a hook caller with absolute Git paths in the disposable directory.
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: join(scratch, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_DIR: join(scratch, "caller.git"),
    GIT_INDEX_FILE: join(scratch, "caller.index"),
  };
  for (const key of localVariables.trim().split(/\r?\n/)) delete env[key];
  const options = { cwd, encoding: "utf8", env };
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=.git/disabled-hooks", ...args,
  ], options);
  const check = () => spawnSync(process.execPath, [CHECK_SCRIPT], options);
  const write = (path, content) => writeFileSync(join(cwd, path), content, "utf8");
  const writeBaseline = (files) => write(BASELINE, JSON.stringify({ schemaVersion: 1, files }));

  try {
    mkdirSync(cwd);
    git("init", "--quiet");
    expect(existsSync(join(cwd, ".git"))).toBe(true);
    mkdirSync(join(cwd, "packages", "example"), { recursive: true });
    mkdirSync(join(cwd, "scripts"));
    write(CHECKER_PATH, CHECKER_SOURCE);
    writeBaseline({});
    write(TEST_FILE, SOURCE.replace("RUNS", "5"));
    git("add", ".");
    git("commit", "--quiet", "-m", "fixture");
    replay({ check, git, write, writeBaseline });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

it("checks the fixture index and baseline independently of working-copy edits and caller Git paths", () => {
  withFixture(({ check, git, write, writeBaseline }) => {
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
  });
});

it("rejects a staged checker change when the loaded checker still has the old policy", () => {
  withFixture(({ check, git, write }) => {
    const stricter = CHECKER_SOURCE.replace("HEAVY_FIXTURE_MAX_NUM_RUNS = 5", "HEAVY_FIXTURE_MAX_NUM_RUNS = 4");
    expect(stricter).not.toBe(CHECKER_SOURCE);
    write(CHECKER_PATH, stricter);
    git("add", CHECKER_PATH);
    write(CHECKER_PATH, CHECKER_SOURCE);

    expect(check()).toMatchObject({
      status: 1,
      stderr: expect.stringContaining("does not match Git's index"),
    });
  });
});
