// Plans which tests a pull request or main push affects. The test lanes in
// ci.yml run that plan, or the full suite when it says `full`.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import {
  classifyNativeImpact,
  isDarwinOnlyRuntimeUnitFile,
  isMacosNativeUnitFile,
  isWindowsSensitiveUnitFile,
} from "./platform-test-scope.mjs";
import {
  getPrDiff,
  getPushDiff,
  harnessReferences,
  listAffectedE2eFiles,
  listE2eFiles,
  planImpact,
  playwrightListPath,
  scheduleImpact,
  wholeSuiteReason,
} from "./pr-test-impact.mjs";
import { listVitestSpecs, withVitestImpact } from "./pr-test-impact-vitest.mjs";
import { planLinuxE2eShadow } from "./pr-test-impact-linux-e2e-shadow.mjs";

const directory = ".local/ci/pr-test-impact";
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const root = process.cwd();
const size = (suite) => suite.mode === "full"
  ? `full — ${suite.reason}${suite.file ? ` (\`${suite.file}\`)` : ""}`
  : `${suite.selected.length} of ${suite.total} files`;

const event = read(process.env.GITHUB_EVENT_PATH);
const started = performance.now();
let diff;
try {
  const pr = event.pull_request;
  diff = pr
    ? getPrDiff(root, { base: pr.base.sha, head: pr.head.sha, changedFiles: pr.changed_files },
      read(".local/ci/pr-test-impact-files.json"))
    : getPushDiff(root, event);
} catch (error) {
  diff = { fallback: "could not read or verify changed files", detail: error.message };
}

const allPlatforms = process.env.FULL_PLATFORMS === "true";
const macosNative = process.env.MACOS_NATIVE === "true";
const windowsNative = process.env.WINDOWS_NATIVE === "true";
const mainPush = process.env.MAIN_PUSH === "true";

let plan;
let plannerError;
let linuxE2eShadow;
let shadowError;
let allSpecs;
try {
  const files = diff.mergeFiles ?? [];
  const fallback = diff.fallback ?? wholeSuiteReason(files);
  if (fallback) {
    plan = await planImpact(files, { fallback });
    // Even when `wholeSuiteReason` widens Linux to full (for example native
    // helpers or lockfile updates), a verified diff outside `full_platforms`
    // can still scope macOS and Windows unit runs to platform-relevant files.
    if (!diff.fallback && !allPlatforms) {
      allSpecs = await listVitestSpecs(root);
    }
  } else {
    await withVitestImpact(root, async (unit) => {
      allSpecs = unit.allSpecs();
      let inventory;
      const e2eInputs = {
        inventory: () => inventory ??= listE2eFiles(root),
        affected: () => listAffectedE2eFiles(root, diff.testedBase ?? diff.before),
        testOnly: unit.testOnly,
        harness: harnessReferences(root),
      };
      plan = await planImpact(files, { unit: (changes) => unit(changes, diff), e2e: e2eInputs });
      if (process.env.LINUX_E2E_SHADOW === "true" && plan.unit.mode === "selected" && plan.e2e.mode === "full") {
        try {
          linuxE2eShadow = await planLinuxE2eShadow({
            root, diff, pullNumber: event.pull_request?.number, ...e2eInputs,
          });
        } catch (error) {
          shadowError = String(error.message ?? error);
        }
      }
    });
  }
} catch (error) {
  plannerError = String(error.stack ?? error);
  plan = await planImpact([], { fallback: "Vitest or inventory initialization error" });
}

// Compute verified per-platform native unit sets when the diff is trusted and
// full_platforms is not requested. Any untrusted diff or planner error leaves
// these unset so CI fails closed to full platform suites.
const verifiedFiles = !diff.fallback && !plannerError && Array.isArray(diff.mergeFiles)
  ? diff.mergeFiles
  : undefined;
const nativeImpact = verifiedFiles ? classifyNativeImpact(verifiedFiles) : undefined;
const docsOnlyMainPush = mainPush && nativeImpact && nativeImpact.productCount === 0;

const isDirectSelection = (entry) =>
  !Array.isArray(entry.reasons)
  || entry.reasons.some(({ reason }) =>
    !reason.startsWith("always run:") && !reason.startsWith("runs on product changes:"));

if (!allPlatforms && verifiedFiles && allSpecs?.length) {
  const sourceCache = new Map();
  const baseUnitPool = plan.unit.mode === "selected" ? plan.unit.selected : allSpecs;
  plan.unit.windowsMainSelected = docsOnlyMainPush
    ? []
    : (plan.unit.mode === "selected"
      ? plan.unit.selected.filter((entry) =>
        isDirectSelection(entry) && isWindowsSensitiveUnitFile(entry.file, entry.project, root, sourceCache))
      : baseUnitPool.filter(({ project, file }) => isWindowsSensitiveUnitFile(file, project, root, sourceCache)));
  if (macosNative) {
    if (docsOnlyMainPush) {
      plan.unit.macosSelected = [];
    } else if (mainPush && !nativeImpact.darwinNative) {
      // Every Darwin-branching product source file is oracle-enforced in
      // `DARWIN_IMPACTING_PATH`. When a `main` push touches no Darwin source
      // file, still run directly edited Darwin-native tests and any
      // Vitest-impacted tests whose Darwin-only assertions skip on Linux.
      const changedFiles = new Set(verifiedFiles.map(({ file }) => file));
      plan.unit.macosSelected = plan.unit.mode === "selected"
        ? plan.unit.selected.filter((entry) =>
          (changedFiles.has(entry.file) && isMacosNativeUnitFile(entry.file, entry.project, root, sourceCache))
          || (isDirectSelection(entry) && isDarwinOnlyRuntimeUnitFile(entry.file, entry.project, root, sourceCache)))
        : baseUnitPool.filter(({ project, file }) =>
          changedFiles.has(file) && isMacosNativeUnitFile(file, project, root, sourceCache));
    } else {
      plan.unit.macosSelected = baseUnitPool.filter(({ project, file }) =>
        isMacosNativeUnitFile(file, project, root, sourceCache));
    }
  }
}

if (docsOnlyMainPush) {
  plan.unit = { mode: "selected", selected: [], total: allSpecs?.length ?? 0, windowsMainSelected: [], macosSelected: [] };
  plan.e2e = { mode: "selected", selected: [], total: 0 };
}

const {
  e2e,
  nativeE2e,
  windowsMode,
  windowsE2eSpecs,
  macosE2eMode,
  macosE2eSpecs,
  unitMacosMode,
  unitWindowsMainMode,
  lanes,
} = scheduleImpact(plan, {
  allPlatforms,
  macosNative,
  windowsNative,
  windowsFull: process.env.WINDOWS_E2E_REQUESTED === "true" || process.env.WINDOWS_DIAGNOSTICS === "true",
  auditRequested: process.env.A11Y_REQUESTED === "true",
  e2eOnly: process.env.E2E_ONLY === "true",
  mainPush,
  nativeImpact,
});

mkdirSync(directory, { recursive: true });
const writeSpecList = (filename, specs) => {
  if (!specs.length) return;
  const listed = specs.map((file) => playwrightListPath(file));
  if (listed.some((entry) => !entry)) {
    throw new Error(`Unrepresentable Playwright test list path for ${filename}`);
  }
  writeFileSync(`${directory}/${filename}`, `${listed.join("\n")}\n`);
};

if (e2e.mode === "selected" && e2e.selected.length) {
  writeSpecList("linux-e2e.txt", e2e.selected.map(({ file }) => file));
}
if (nativeE2e.mode === "selected" && nativeE2e.selected.length) {
  writeSpecList("native-e2e.txt", nativeE2e.selected.map(({ file }) => file));
}
if (macosE2eMode === "selected" && macosE2eSpecs.length) {
  writeSpecList("macos-e2e.txt", macosE2eSpecs);
}
if (windowsMode === "selected" && windowsE2eSpecs.length) {
  writeSpecList("windows-e2e.txt", windowsE2eSpecs);
}

writeFileSync(`${directory}/plan.json`, `${JSON.stringify({
  schemaVersion: 5,
  diff,
  plan,
  nativeImpact,
  lanes,
  plannerError,
  linuxE2eShadow,
  shadowError,
  plannerWallMs: Math.round(performance.now() - started),
}, null, 2)}\n`);

const outputs = {
  unit_mode: plan.unit.mode,
  unit_macos_mode: unitMacosMode,
  unit_windows_main_mode: unitWindowsMainMode,
  e2e_mode: e2e.mode,
  e2e_macos_mode: macosE2eMode,
  e2e_windows_mode: windowsMode,
  e2e_a11y: String(lanes["e2e-linux-a11y"].length > 0),
  linux_e2e_shadow: String(!!linuxE2eShadow),
  lane_inventory: JSON.stringify(lanes),
  ...Object.fromEntries(Object.entries(lanes).map(([name, values]) => [`${name.replaceAll("-", "_")}_lanes`, JSON.stringify(values)])),
  // Keep the workflow's existing Linux Desktop E2E output name.
  e2e_lanes: JSON.stringify(lanes["e2e-linux"]),
};
// The job publishes these after it uploads the plan, so that a lane narrows
// only when the plan is there to download.
writeFileSync(`${directory}/outputs`, Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join(""));

const describeList = (mode, specs) =>
  mode === "off" ? "skipped"
    : mode === "full" ? "full"
      : `${specs.length} spec(s) (${specs.map((f) => f.replace(/^apps\/desktop\/e2e\//, "")).join(", ")})`;

if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${[
    "### Test plan for this revision",
    "",
    `- Linux unit tests: ${size(plan.unit)}`,
    `- Windows unit tests: ${Array.isArray(plan.unit.windowsMainSelected) ? `${plan.unit.windowsMainSelected.length} Windows-sensitive files` : size(plan.unit)}`,
    `- macOS unit tests: ${!lanes["unit-macos"].length ? "skipped" : Array.isArray(plan.unit.macosSelected) ? `${plan.unit.macosSelected.length} Darwin-native files` : size(plan.unit)}`,
    `- Linux Desktop E2E: ${size(e2e)}`,
    ...(linuxE2eShadow ? [`- Linux Desktop E2E shadow: proposes ${linuxE2eShadow.specs.length} specs for ${linuxE2eShadow.boundary}.`] : []),
    ...(shadowError ? ["- Linux Desktop E2E shadow could not produce a proposal. See the plan artifact."] : []),
    `- Windows Desktop E2E: ${describeList(windowsMode, windowsE2eSpecs)}`,
    `- macOS Desktop E2E: ${describeList(macosE2eMode, macosE2eSpecs)}`,
    `- Accessibility audit: ${outputs.e2e_a11y === "true" ? "selected; its own job runs it" : "not selected by this plan"}`,
    "- The `ci:full` label runs every test on every platform; `ci:windows-e2e` runs the full Windows Desktop E2E suite.",
    ...(plannerError ? ["", "Planner error:", "", "```", plannerError, "```"] : []),
  ].join("\n")}\n`);
}
