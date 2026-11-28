import { execFileSync } from "node:child_process";
import { playwrightListPath } from "./pr-test-impact.mjs";

// Frozen, isolated experiment for one behavior-preserving product patch.
const audited = "a08a747d47a8a8f2bd2bbfb303a5f4fa60c6bb2d";
const product = "apps/desktop/src/renderer/src/features/composer/composer-image-files.ts";
const plumbing = [
  ".github/workflows/ci.yml",
  "scripts/ci/linux-image-pilot.mjs",
  "scripts/ci/pr-test-impact.mjs",
  "scripts/ci/write-pr-test-impact.mjs",
];
const specs = [
  "composer-draft-persistence-regression.spec.ts",
  "composer-image-normalization.spec.ts",
  "composer-image-thread-switch.spec.ts",
  "launchpad-composer-bounds.spec.ts",
  "star-map-composer-attachments.spec.ts",
].map((file) => `apps/desktop/e2e/${file}`);

export function selectLinuxImagePilot({ enabled, root, diff, plan, inventory }) {
  const files = diff.mergeFiles ?? [];
  if (!enabled || diff.fallback || diff.testedBase !== diff.base || diff.mergeBase !== diff.base
    || plan.unit.mode !== "selected" || plan.e2e.mode !== "full" || plan.e2e.file !== product
    || files.length !== 1 || files[0].status !== "M" || files[0].file !== product) return undefined;

  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  try {
    if (git("rev-parse", `${diff.base}^`).trim() !== audited) return undefined;
    const baseChanges = git("diff", "--no-renames", "--name-only", "-z", audited, diff.base).split("\0").slice(0, -1);
    if (baseChanges.length !== plumbing.length || !plumbing.every((file) => baseChanges.includes(file))) return undefined;
    const original = git("show", `${audited}:${product}`);
    const previous = "(header[20]! & 0x02) !== 0";
    if (original.split(previous).length !== 2) return undefined;
    const expected = original.replace(previous, "(header[20]! & 0x02) === 0x02");
    if (git("show", `${diff.merge}:${product}`) !== expected) return undefined;
    const collected = inventory();
    if (new Set(collected).size !== collected.length || specs.length > Math.ceil(collected.length / 4)
      || !specs.every((file) => collected.includes(file) && playwrightListPath(file))) return undefined;
    return {
      mode: "selected",
      total: collected.length,
      selected: specs.map((file) => ({ file, reasons: ["audited renderer image-attachment replay input"] })),
    };
  } catch {
    return undefined;
  }
}
