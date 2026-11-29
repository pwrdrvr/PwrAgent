import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { playwrightListPath } from "../../../scripts/ci/pr-test-impact.mjs";

const callers = ["composer", "compact", "intake"];
export const cases = {
  "shared-webp": {
    callers,
    regressions: [
      ["composer-image-thread-switch.spec.ts", "preserves and plays pasted animated webp frames"],
      ["star-map-intake-animated-images.spec.ts", "Star Map intake retains pasted animated webp bytes"],
    ],
  },
  "intake-gif-only": {
    callers: ["intake"],
    regressions: [["star-map-intake-animated-images.spec.ts", "Star Map intake retains pasted animated webp bytes"]],
  },
};
const full = (reason) => ({ mode: "full", reason, lists: {} });
const specName = (file) => file.replace(/^e2e\//, "");
const canonical = ({ id, file }) => JSON.stringify([id, specName(file)]);
const keys = (items) => items.map(canonical).sort();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function planFromEvidence({ revision, tree, inventory, lanes }) {
  if (!inventory?.length || !lanes || lanes.length !== 4) return full("missing inventory or Linux shard");
  if (!lanes.every(({ manifest, report }) => manifest?.version === 1
    && manifest.revision === revision && manifest.tree === tree && manifest.variant === "base"
    && manifest.platform === "linux" && same(manifest.callers, callers)
    && report?.status === "passed" && report.complete && report.errors === 0)) {
    return full("missing or changed coverage inputs, or incomplete baseline run");
  }
  const tests = lanes.flatMap(({ report }) => report.tests);
  if (!same(keys(tests), keys(inventory))) return full("Linux report inventory mismatch");
  if (!tests.every(({ id, file, completed, outcome }) => typeof id === "string"
    && typeof file === "string" && completed && ["expected", "skipped"].includes(outcome))
    || new Set(tests.map(({ id }) => id)).size !== tests.length) return full("invalid or ambiguous Linux cases");

  const testsById = new Map(tests.map((test) => [test.id, test]));
  const launches = new Map();
  const observedBySpec = new Map();
  for (const { events } of lanes) {
    if (!events?.length) return full("missing runtime coverage");
    for (const record of events) {
      const { event, launch, testId, retry, caller, stage, mime } = record;
      if (retry !== 0 || typeof launch !== "string" || !testsById.has(testId)) return full("unknown coverage event");
      if (event === "launch") {
        if (launches.has(launch)) return full("duplicate coverage launch");
        launches.set(launch, { testId, ready: false });
        continue;
      }
      const owner = launches.get(launch);
      if (!owner || owner.testId !== testId) return full("coverage launch identity mismatch");
      if (event === "ready" && record.installed === true && !owner.ready) {
        owner.ready = true;
        continue;
      }
      if (event !== "image" || !callers.includes(caller) || !["attachment", "normalize"].includes(stage)
        || typeof mime !== "string" || !/^image\/[a-z0-9.+-]+$/u.test(mime)) return full("invalid renderer coverage");
      const spec = specName(testsById.get(testId).file);
      if (!observedBySpec.has(spec)) observedBySpec.set(spec, new Set());
      observedBySpec.get(spec).add([caller, stage, mime].join(" "));
    }
  }
  if ([...launches.values()].some(({ ready }) => !ready)) return full("a replay launch missed its coverage canary");
  const seenIds = new Set([...launches.values()].map(({ testId }) => testId));
  const unobserved = tests.filter(({ id, outcome }) => outcome === "expected" && !seenIds.has(id));
  if (unobserved.length) return { ...full("executed cases lack runtime coverage"), unobserved };

  const specCoverage = Object.fromEntries([...new Set(tests.map(({ file }) => specName(file)))].sort().map((spec) =>
    [spec, [...observedBySpec.get(spec) ?? []].sort()]));
  if (!callers.every((caller) => Object.values(specCoverage).some((hits) =>
    hits.some((hit) => hit.startsWith(caller + " attachment "))))) return full("one or more image callers had no replay hit");
  const intake = specCoverage["star-map-intake-animated-images.spec.ts"];
  if (!intake?.includes("intake attachment image/gif") || !intake.includes("intake attachment image/webp")) {
    return full("missing intake animation coverage");
  }
  const lists = Object.fromEntries(Object.entries(cases).map(([variant, scope]) => [variant,
    Object.entries(specCoverage).filter(([, hits]) => hits.some((hit) => scope.callers.includes(hit.split(" ")[0])))
      .map(([spec]) => playwrightListPath("apps/desktop/e2e/" + spec))]));
  if (!Object.values(lists).every((list) => list.length && list.every(Boolean))) return full("unrepresentable shadow list");
  return { mode: "shadow", lists, specCoverage, executed: tests.filter(({ outcome }) => outcome === "expected").length,
    revision, tree };
}

const read = (file) => JSON.parse(readFileSync(file, "utf8"));

function analyze(directory, expected, output) {
  mkdirSync(output, { recursive: true });
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  let plan;
  try {
    if (git("status", "--porcelain", "--untracked-files=no")) throw new Error("changed checkout inputs");
    const lanes = [1, 2, 3, 4].map((lane) => {
      const location = path.join(directory, "image-base-" + lane);
      const events = readFileSync(path.join(location, "events.jsonl"), "utf8").trim().split("\n")
        .filter(Boolean).map((line) => JSON.parse(line));
      return { manifest: read(path.join(location, "manifest.json")), report: read(path.join(location, "report.json")), events };
    });
    plan = planFromEvidence({ revision: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}"),
      inventory: read(expected), lanes });
  } catch (error) {
    plan = full("could not verify coverage inputs: " + error.message);
  }
  writeFileSync(path.join(output, "plan.json"), JSON.stringify(plan, null, 2) + "\n");
  for (const [variant, specs] of Object.entries(plan.lists)) {
    writeFileSync(path.join(output, variant + ".txt"), specs.join("\n") + "\n");
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, "mode=" + plan.mode + "\n");
  console.log(plan.mode === "full" ? plan.reason : JSON.stringify(plan.lists));
}

if (import.meta.main) analyze(...process.argv.slice(2));
