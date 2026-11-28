import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { unitGroupFiles } from "./pr-test-impact.mjs";

const taskName = (group) => `ci:turbo:${group}`;
const groups = ["windows-main", "windows-renderer", "linux-e2e-composer", "linux-e2e-rest", "scaling-audit"];
const auditPrefix = "scripts/scaling-audit/";
const sha = /^[a-f0-9]{40}$/;

export function auditInputExemptions(files, selected, reviewedInputs, outsideReferences) {
  const audit = files.filter(({ file }) => file.startsWith(auditPrefix));
  if (!audit.length || audit.length === files.length || !selected.includes("scaling-audit")
    || !selected.some((group) => group.startsWith("windows-"))
    || audit.some(({ file, status }) => !["A", "M"].includes(status) || !reviewedInputs.includes(file))
    || outsideReferences()) return new Set();
  return new Set(audit.map(({ file }) => file));
}

export function unitCoverageDisagreement(unit, selected) {
  return unit.mode === "selected" && ["windows-main", "windows-renderer"].some((group) =>
    unitGroupFiles(unit.selected, group).length > 0 && !selected.includes(group));
}

export function planTurboImpact(root, binary, diff) {
  const base = diff.testedBase ?? diff.before;
  const head = diff.merge ?? diff.after;
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", timeout: 30_000 }).trim();
  if (!sha.test(base) || !sha.test(head) || git("rev-parse", "HEAD") !== head
    || git("merge-base", base, head) !== base || git("status", "--porcelain")) {
    throw new Error("Turbo requires a clean checkout of the verified first-parent diff");
  }
  if (execFileSync(binary, ["--version"], { cwd: root, encoding: "utf8", timeout: 15_000 }).trim() !== "2.11.13") {
    throw new Error("Expected Turbo 2.11.13");
  }
  const output = JSON.parse(execFileSync(binary, ["run", ...groups.map(taskName), "--affected", "--dry=json", "--cache=local:,remote:"], {
    cwd: root, encoding: "utf8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, TURBO_SCM_BASE: base, TURBO_SCM_HEAD: head, TURBO_TELEMETRY_DISABLED: "1" },
  }));
  const taskGroups = new Map(groups.map((group) => [`//#${taskName(group)}`, group]));
  const tasks = output.tasks.map(({ taskId, command }) => command && taskGroups.get(taskId));
  if (tasks.some((group) => !group) || new Set(tasks).size !== tasks.length) throw new Error("Unexpected Turbo task output");

  const config = JSON.parse(readFileSync(path.join(root, "turbo.json"), "utf8"));
  const reviewedInputs = config.tasks[`//#${taskName("scaling-audit")}`].inputs;
  const outsideReferences = () => {
    const changed = diff.mergeFiles.filter(({ file }) => file.startsWith(auditPrefix)).map(({ file }) => file);
    const entries = git("ls-tree", "-z", "--full-tree", head, "--", ...changed).split("\0").filter(Boolean);
    if (entries.length !== changed.length || entries.some((entry) => !/^100(?:644|755) blob /.test(entry))) return true;
    return [base, head].some((revision) => {
      // The only ordinary-tree consumer allowed to name this directory is its
      // own opt-in workflow. Vitest still checks static and literal owners.
      const result = spawnSync("git", ["grep", "-Iil", "-e", "scaling-audit/", revision, "--", ".",
        ":(exclude)scripts/scaling-audit/**", ":(exclude).github/workflows/scaling-audit.yml",
        ":(exclude)scripts/ci/turbo-test-impact.mjs", ":(exclude)scripts/ci/turbo-test-impact.test.mjs",
        ":(exclude)scripts/ci/run-turbo-test-task.mjs", ":(exclude)turbo.json", ":(exclude).agents/**",
        ":(exclude)docs/**", ":(exclude)*.md"], { cwd: root, timeout: 30_000 });
      if (result.error || (result.status !== 0 && result.status !== 1)) throw new Error("Could not verify scaling audit boundary");
      return result.status === 0;
    });
  };
  return { base, head, tasks, auditInputs: [...auditInputExemptions(diff.mergeFiles, tasks, reviewedInputs, outsideReferences)] };
}
