import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { listE2eFiles, playwrightListPath, unitGroups } from "./pr-test-impact.mjs";

const group = process.argv[2];
const run = (command, args) => {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
};

if (group === "windows-main" || group === "windows-renderer") {
  const { config, projects } = unitGroups[group];
  // The focused witness uses the exact Vitest plan and reporter CI uses.
  if (process.env.CI_TURBO_RUN_UNIT_PLAN === "1") {
    run(process.execPath, ["scripts/ci/run-pr-test-impact.mjs", "unit", group, "1"]);
  } else {
    run(process.execPath, ["scripts/run-vitest.mjs", "--config", config, ...projects.flatMap((project) => ["--project", project])]);
  }
} else if (group === "linux-e2e-composer" || group === "linux-e2e-rest") {
  process.env.PWRAGENT_E2E_SKIP_A11Y = "1";
  const composer = group === "linux-e2e-composer";
  const files = listE2eFiles().filter((file) => /^apps\/desktop\/e2e\/composer-.*\.spec\.ts$/.test(file) === composer);
  const specs = files.map(playwrightListPath);
  if (!specs.length || specs.some((spec) => !spec)) throw new Error(`Invalid Playwright collection for ${group}`);
  console.log(`${group}: ${specs.length} Playwright specs`);
  if (process.env.CI_TURBO_LIST_E2E !== "1") {
    const directory = mkdtempSync(path.join(os.tmpdir(), "ci-turbo-e2e-"));
    try {
      const list = path.join(directory, "specs.txt");
      writeFileSync(list, `${specs.join("\n")}\n`);
      run("xvfb-run", ["--auto-servernum", "--server-args=-screen 0 1920x1080x24 -noreset",
        "bash", ".github/scripts/run-linux-desktop-e2e.sh", "--test-list", list, "--retries=0"]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
} else if (group === "scaling-audit") {
  run("python3", ["scripts/scaling-audit/run.py", "--help"]);
} else {
  throw new Error(`Unknown Turbo test task: ${group}`);
}
