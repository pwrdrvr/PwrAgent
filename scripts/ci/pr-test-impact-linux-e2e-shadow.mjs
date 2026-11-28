import { execFileSync } from "node:child_process";
import ts from "typescript";
import { planE2e, playwrightListPath } from "./pr-test-impact.mjs";

const source = "apps/desktop/src/renderer/src/features/composer/composer-image-files.ts";
const boundary = "composer-image-animation";
const specs = [
  "composer-draft-persistence-regression.spec.ts",
  "composer-image-normalization.spec.ts",
  "composer-image-thread-switch.spec.ts",
  "launchpad-composer-bounds.spec.ts",
  "star-map-composer-attachments.spec.ts",
];

function outsideAnimationBody(text) {
  const parsed = ts.createSourceFile(source, text, ts.ScriptTarget.Latest, true);
  if (parsed.parseDiagnostics.length) return undefined;
  const functions = parsed.statements.filter((statement) =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "getAnimationPreservingImageType");
  if (functions.length !== 1 || !functions[0].body) return undefined;
  const { body } = functions[0];
  return text.slice(0, body.getStart(parsed) + 1) + text.slice(body.end - 1);
}

export async function planLinuxE2eShadow({ root, diff, pullNumber, testOnly, inventory, affected, harness, readSource }) {
  const { mergeFiles, testedBase, merge } = diff;
  if (diff.fallback || !Number.isSafeInteger(pullNumber) || !mergeFiles || !testedBase || !merge) return undefined;
  const change = mergeFiles.find(({ file }) => file === source);
  if (change?.status !== "M") return undefined;
  const read = readSource ?? ((revision) => execFileSync("git", ["show", `${revision}:${source}`], {
    cwd: root, encoding: "utf8",
  }));
  const before = read(testedBase);
  const after = read(merge);
  const signature = outsideAnimationBody(before);
  if (before === after || signature === undefined || signature !== outsideAnimationBody(after)) return undefined;
  const companions = mergeFiles.filter(({ file }) => file !== source);
  if (companions.length) {
    // String references can identify a companion directly. Playwright's
    // import scan sees the whole diff, so any reported impact is ambiguous.
    const companionPlan = await planE2e(companions, { testOnly, inventory, affected, harness });
    if (companionPlan.mode !== "selected" || companionPlan.selected.length) return undefined;
  }
  const collected = new Set(inventory());
  if (!specs.every((spec) => collected.has(`apps/desktop/e2e/${spec}`)
    && playwrightListPath(`apps/desktop/e2e/${spec}`) === spec)) return undefined;
  // This list is a hypothesis. Only the existing plan is passed to CI scheduling.
  return { version: 1, boundary, pullNumber, specs };
}
