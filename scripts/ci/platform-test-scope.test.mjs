import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  classifyNativeImpact,
  DARWIN_IMPACTING_PATH,
  DARWIN_SHELL_MODULES,
  isDarwinOnlyRuntimeUnitFile,
  isMacosNativeUnitFile,
  isMacosRelevantE2eSpec,
  isWindowsSensitiveUnitFile,
  MACOS_FEDERATION_E2E_SPEC,
  MACOS_NATIVE_E2E_SPECS,
  MACOS_VISUAL_E2E_SPECS,
  selectMacosNativeE2eSpecs,
  selectMacosNativeUnitFiles,
  selectWindowsNativeE2eSpecs,
  WINDOWS_NATIVE_E2E_SPECS,
} from "./platform-test-scope.mjs";
import { planImpact, scheduleImpact } from "./pr-test-impact.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function walkFiles(dir, predicate) {
  const results = [];
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    if (!existsSync(current)) continue;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "out") continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else {
        const relative = path.relative(root, full).split(path.sep).join("/");
        if (predicate(relative)) {
          results.push(relative);
        }
      }
    }
  }
  return results.sort();
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

it("references only existing E2E specs in the macOS and Windows native inventories", () => {
  for (const spec of [
    ...MACOS_NATIVE_E2E_SPECS,
    MACOS_FEDERATION_E2E_SPEC,
    ...MACOS_VISUAL_E2E_SPECS,
    ...WINDOWS_NATIVE_E2E_SPECS,
  ]) {
    expect(existsSync(resolve(root, spec)), spec).toBe(true);
  }
});

// Oracle: `windows-renderer-packages` is skipped outside `full_platforms`
// because `desktop-renderer`, `desktop-renderer-node`, `shared`, and
// `messaging` contain no runtime `process.platform` or `os.platform()` checks.
// Fail immediately if a future change introduces OS-specific branching there.
it("proves skipped portable projects contain no runtime process.platform or os.platform branches", () => {
  const portableDirs = [
    "apps/desktop/src/renderer/src",
    "packages/shared/src",
    "packages/messaging",
  ];
  const platformCall = /\b(?:process\.platform|os\.platform\s*\()/;
  const offenders = [];
  for (const dir of portableDirs) {
    const files = walkFiles(resolve(root, dir), (full) => /\.[cm]?[jt]sx?$/.test(full));
    for (const file of files) {
      const code = stripComments(readFileSync(resolve(root, file), "utf8"));
      if (platformCall.test(code)) {
        offenders.push(file);
      }
    }
  }
  expect(offenders).toEqual([]);
});

// Oracle: every desktop-main or owner-core test that branches on Darwin or
// Windows at runtime must be selected by the corresponding native unit filter.
it("captures every Darwin-branching and Windows-branching unit test in desktop-main and owner-core", () => {
  const desktopMainTests = walkFiles(resolve(root, "apps/desktop/src/main"), (full) => /\.test\.[cm]?[jt]sx?$/.test(full))
    .concat(walkFiles(resolve(root, "apps/desktop/scripts"), (full) => /\.test\.mjs$/.test(full)))
    .concat(walkFiles(resolve(root, "scripts"), (full) => /\.test\.mjs$/.test(full)));
  const ownerCoreTests = walkFiles(resolve(root, "packages/owner-core/src"), (full) => /\.test\.ts$/.test(full));

  const darwinCheck = /process\.platform\s*[!=]==?\s*["']darwin["']|["']darwin["']\s*[!=]==?\s*process\.platform/;
  const win32Check = /process\.platform\s*[!=]==?\s*["']win32["']|["']win32["']\s*[!=]==?\s*process\.platform/;
  const cache = new Map();

  const missedDarwin = [];
  const missedWindows = [];
  for (const file of desktopMainTests) {
    const code = stripComments(readFileSync(resolve(root, file), "utf8"));
    if (darwinCheck.test(code) && !isMacosNativeUnitFile(file, "desktop-main", root, cache)) {
      missedDarwin.push(file);
    }
    if (win32Check.test(code) && !isWindowsSensitiveUnitFile(file, "desktop-main", root, cache)) {
      missedWindows.push(file);
    }
  }
  for (const file of ownerCoreTests) {
    const code = stripComments(readFileSync(resolve(root, file), "utf8"));
    if (win32Check.test(code) && !isWindowsSensitiveUnitFile(file, "owner-core", root, cache)) {
      missedWindows.push(file);
    }
  }
  expect(missedDarwin).toEqual([]);
  expect(missedWindows).toEqual([]);

  // Regression: portable shell helpers (`testing/test-harness`, `linux-password-store`)
  // and CI planner meta-tests must not trigger macOS unit runs, while both static
  // and dynamic imports of Darwin shell modules must remain selected.
  expect(isMacosNativeUnitFile("apps/desktop/src/main/__tests__/acp-backend-adapter.test.ts", "desktop-main", root, cache)).toBe(false);
  expect(isMacosNativeUnitFile("scripts/ci/pr-test-impact.property.test.mjs", "desktop-main", root, cache)).toBe(false);
  expect(isMacosNativeUnitFile("apps/desktop/src/main/__tests__/menu.test.ts", "desktop-main", root, cache)).toBe(true);
  expect(isMacosNativeUnitFile("apps/desktop/src/main/__tests__/main-window-chrome.test.ts", "desktop-main", root, cache)).toBe(true);
  expect(isMacosNativeUnitFile("apps/desktop/src/main/__tests__/auxiliary-window-chrome.test.ts", "desktop-main", root, cache)).toBe(true);
  expect(isMacosNativeUnitFile("apps/desktop/src/main/__tests__/federation-window.test.ts", "desktop-main", root, cache)).toBe(true);

  // Regression: Darwin-only guarded tests (which skip on Linux) are detected
  // so Vitest-impacted dependency changes still run them on macOS.
  expect(isDarwinOnlyRuntimeUnitFile("apps/desktop/src/main/__tests__/antigravity-catalog-upgrade.property.test.ts", "desktop-main", root, cache)).toBe(true);
  expect(isDarwinOnlyRuntimeUnitFile("apps/desktop/src/main/__tests__/integrated-terminal-service.test.ts", "desktop-main", root, cache)).toBe(true);
  expect(isDarwinOnlyRuntimeUnitFile("scripts/ci/benchmark-dev-checks.oracle.test.mjs", "desktop-main", root, cache)).toBe(true);
  expect(isDarwinOnlyRuntimeUnitFile("apps/desktop/src/main/__tests__/acp-backend-adapter.test.ts", "desktop-main", root, cache)).toBe(false);
});

const bridgeSocketTest = "apps/desktop/src/main/__tests__/mcp-bridge-socket-lines.property.test.ts";
const bridgeGateway = "apps/desktop/src/main/mcp-connections/mcp-connection-gateway-service.ts";
const subscriptionReplayTest = "packages/federation/src/pwf3-transport/__tests__/native-subscriptions.dst.property.test.ts";

// The real Unix bridge socket needs macOS coverage when affected. Portable
// replay and tests included only by general product-change rules stay out.
it.each([
  { changed: bridgeSocketTest, reason: "edited test", runBridge: true },
  { changed: bridgeGateway, reason: "Vitest related source", runBridge: true },
  { changed: bridgeGateway, reason: "runs on product changes: executes source outside the Vitest graph", runBridge: false },
])("scopes macOS unit selection for $reason in a non-Darwin main push", ({ changed, reason, runBridge }) => {
  const bridge = { project: "desktop-main", file: bridgeSocketTest, reasons: [{ file: changed, reason }] };
  const replay = {
    project: "federation",
    file: subscriptionReplayTest,
    reasons: [{ file: subscriptionReplayTest, reason: "edited test" }],
  };
  const unit = { mode: "selected", selected: [bridge, replay] };
  const inventory = [...unit.selected, { project: "desktop-main", file: "apps/desktop/src/main/__tests__/menu.test.ts" }];
  const files = [changed, subscriptionReplayTest].map((file) => ({ status: "M", file }));
  expect(classifyNativeImpact(files).darwinNative).toBe(false);
  expect(selectMacosNativeUnitFiles(unit, inventory, files, { narrowMainPush: true, root }))
    .toEqual(runBridge ? [bridge] : []);
});

it.each([true, false])("keeps the full Linux fallback scoped on macOS (gateway changed: %s)", async (gatewayChanged) => {
  const files = [{ status: "M", file: "scripts/ci/platform-test-scope.mjs" }];
  if (gatewayChanged) files.push({ status: "M", file: bridgeGateway });
  const bridge = { project: "desktop-main", file: bridgeSocketTest };
  const inventory = [bridge, { project: "desktop-main", file: "apps/desktop/src/main/__tests__/menu.test.ts" }];
  const nativeImpact = classifyNativeImpact(files);
  expect(nativeImpact.darwinNative).toBe(false);
  const plan = await planImpact(files, {});
  expect(plan.unit).toEqual({ mode: "full", reason: "CI or test/build configuration" });

  plan.unit.macosSelected = selectMacosNativeUnitFiles(plan.unit, inventory, files, { narrowMainPush: true, root });
  expect(plan.unit.macosSelected).toEqual(gatewayChanged ? [bridge] : []);
  const schedule = scheduleImpact(plan, { mainPush: true, macosNative: true, nativeImpact });
  expect(schedule.lanes["unit-macos"]).toEqual(gatewayChanged ? [1] : []);
  expect(schedule.lanes["e2e-macos"]).toEqual([]);
});

// Oracle: every non-test `apps/desktop/src/main/shell/` module with Darwin or
// macOS behavior must be listed in `DARWIN_SHELL_MODULES`, and every listed
// entry must exist. This guarantees portable shell modules can be excluded
// safely without silently dropping Darwin shell tests.
it("keeps DARWIN_SHELL_MODULES synchronized with Darwin-bearing files in apps/desktop/src/main/shell", () => {
  const shellRoot = resolve(root, "apps/desktop/src/main/shell");
  const shellFiles = walkFiles(shellRoot, (full) =>
    /\.[cm]?[jt]sx?$/.test(full) && !/\.test\.|\.spec\./.test(full));
  const darwinShellPattern =
    /darwin|macos|app\.dock|dock-tile|osascript|NSApplication|vibrancy|trafficLight|titleBarStyle|apple|keychain/i;
  const presentModules = new Set();
  const missingFromInventory = [];
  for (const file of shellFiles) {
    const moduleKey = file.replace(/^apps\/desktop\/src\/main\/shell\//, "").replace(/\.[cm]?[jt]sx?$/, "");
    presentModules.add(moduleKey);
    const code = stripComments(readFileSync(resolve(root, file), "utf8"));
    if (darwinShellPattern.test(code) && !DARWIN_SHELL_MODULES.has(moduleKey)) {
      missingFromInventory.push(moduleKey);
    }
  }
  const staleEntries = [...DARWIN_SHELL_MODULES].filter((entry) => !presentModules.has(entry));
  expect(missingFromInventory).toEqual([]);
  expect(staleEntries).toEqual([]);
});

// Oracle: every non-test product source or script file under `apps/desktop/src/`,
// `packages/`, or `scripts/` that contains a Darwin runtime branch (direct
// `process.platform`/`platform()` comparisons or `.includes(...)`) or macOS tool
// call must match `DARWIN_IMPACTING_PATH`.
it("covers every Darwin-branching product source file in DARWIN_IMPACTING_PATH", () => {
  const isSource = (relative) =>
    /\.[cm]?[jt]sx?$/.test(relative) && !/(?:(?:^|\/)(?:__tests__|test-setup)\/|\.test\.|\.spec\.)/.test(relative);
  const productSources = [
    ...walkFiles(resolve(root, "apps/desktop/src"), isSource),
    ...walkFiles(resolve(root, "packages"), isSource),
    ...walkFiles(resolve(root, "scripts"), isSource),
  ];
  const platformExpr = "(?:process\\.platform|(?:os\\.)?platform\\s*\\(\\s*\\))";
  const darwinRuntimePattern = new RegExp(
    `${platformExpr}\\s*[!=]==?\\s*["']darwin["']`
    + `|["']darwin["']\\s*[!=]==?\\s*${platformExpr}`
    + `|\\[[^\\]]*["']darwin["'][^\\]]*\\]\\.includes\\(\\s*${platformExpr}\\s*\\)`
    + "|\\bapp\\.dock\\b|\\bactool\\b|\\bosascript\\b|\\bcodesign\\b",
  );
  // Pure portable string classifiers that mention macOS command names (such as
  // `"osascript"`) without executing them or branching on `process.platform`.
  const portableCommandClassifiers = new Set([
    "packages/shared/src/approval-risk.ts",
  ]);
  const strictNonToolDarwinPattern = new RegExp(
    `${platformExpr}\\s*[!=]==?\\s*["']darwin["']`
    + `|["']darwin["']\\s*[!=]==?\\s*${platformExpr}`
    + `|\\[[^\\]]*["']darwin["'][^\\]]*\\]\\.includes\\(\\s*${platformExpr}\\s*\\)`
    + "|\\bapp\\.dock\\b|\\bactool\\b|\\bcodesign\\b|child_process",
  );
  const missedSources = [];
  for (const file of productSources) {
    const code = stripComments(readFileSync(resolve(root, file), "utf8"));
    if (portableCommandClassifiers.has(file)) {
      if (strictNonToolDarwinPattern.test(code)) {
        missedSources.push(file);
      }
      continue;
    }
    if (darwinRuntimePattern.test(code) && !DARWIN_IMPACTING_PATH.test(file)) {
      missedSources.push(file);
    }
  }
  expect(missedSources).toEqual([]);
});

// Oracle: every Desktop E2E spec with a Darwin-only or Windows-only guard must
// be covered by the corresponding native E2E inventory, and any other
// `process.platform === "darwin"` branch in a portable spec may only be a
// keyboard-modifier switch, a Darwin skip, or a macOS focus-steal helper.
it("captures every Darwin-only and Windows-only Desktop E2E spec and proves remaining specs portable", () => {
  const e2eSpecs = walkFiles(resolve(root, "apps/desktop/e2e"), (full) =>
    /(?<!\.inspect)\.spec\.ts$/.test(full));
  const darwinOnlySkip = /test\.skip\([^)]*process\.platform\s*!==?\s*["']darwin["']/;
  const win32OnlySkip = /test\.skip\([^)]*process\.platform\s*!==?\s*["']win32["']/;
  const anyDarwinLine = /^.*process\.platform\s*[!=]==?\s*["']darwin["'].*$/gm;
  const portableDarwinLine =
    /\?\s*["'](?:Meta|meta)[^"']*["']\s*:\s*["'](?:Control|control)[^"']*["']|test\.skip\(\s*process\.platform\s*===\s*["']darwin["']|electron\.focus\(\{\s*steal:\s*true\s*\}\)/;
  const missedMacos = [];
  const missedWindows = [];
  const unexpectedDarwinBranches = [];
  for (const spec of e2eSpecs) {
    const code = stripComments(readFileSync(resolve(root, spec), "utf8"));
    if (darwinOnlySkip.test(code) && !isMacosRelevantE2eSpec(spec)) {
      missedMacos.push(spec);
    }
    if (win32OnlySkip.test(code) && !WINDOWS_NATIVE_E2E_SPECS.includes(spec)) {
      missedWindows.push(spec);
    }
    if (!isMacosRelevantE2eSpec(spec)) {
      for (const match of code.matchAll(anyDarwinLine)) {
        if (!portableDarwinLine.test(match[0])) {
          unexpectedDarwinBranches.push(`${spec}: ${match[0].trim()}`);
        }
      }
    }
  }
  expect(missedMacos).toEqual([]);
  expect(missedWindows).toEqual([]);
  expect(unexpectedDarwinBranches).toEqual([]);
});

it("classifies portable, renderer UI, Darwin-native, federation, and Windows-native changes accurately", () => {
  const portable = classifyNativeImpact(["packages/owner-core/src/threads/service.ts"]);
  expect(portable).toEqual({
    productCount: 1,
    darwinNative: false,
    windowsNative: false,
    rendererUi: false,
    federation: false,
    a11y: false,
  });
  expect(selectMacosNativeE2eSpecs(portable)).toEqual([]);
  expect(selectWindowsNativeE2eSpecs(portable)).toEqual([]);

  const rendererOnly = classifyNativeImpact(["apps/desktop/src/renderer/src/components/ThreadView.tsx"]);
  expect(rendererOnly).toMatchObject({ darwinNative: false, windowsNative: false, rendererUi: true, a11y: true });
  expect(selectMacosNativeE2eSpecs(rendererOnly)).toEqual(MACOS_VISUAL_E2E_SPECS);
  expect(selectWindowsNativeE2eSpecs(rendererOnly)).toEqual([]);

  const darwin = classifyNativeImpact(["apps/desktop/build/icon.icon/icon.json"]);
  expect(darwin).toMatchObject({ darwinNative: true, windowsNative: false, federation: false });
  expect(selectMacosNativeE2eSpecs(darwin)).toEqual(MACOS_NATIVE_E2E_SPECS);

  const darwinFed = classifyNativeImpact([
    "apps/desktop/src/main/federation/federation-local-network.ts",
  ]);
  expect(darwinFed).toMatchObject({ darwinNative: true, federation: true });
  expect(selectMacosNativeE2eSpecs(darwinFed)).toEqual([...MACOS_NATIVE_E2E_SPECS, MACOS_FEDERATION_E2E_SPEC]);

  const winOnly = classifyNativeImpact(["apps/desktop/native/windows-job-launcher/main.c"]);
  expect(winOnly).toMatchObject({ darwinNative: false, windowsNative: true });
  expect(selectMacosNativeE2eSpecs(winOnly)).toEqual([]);
  expect(selectWindowsNativeE2eSpecs(winOnly)).toEqual(WINDOWS_NATIVE_E2E_SPECS);

  const docsOnly = classifyNativeImpact(["docs/pr-test-impact.md", ".agents/skills/foo/SKILL.md"]);
  expect(docsOnly.productCount).toBe(0);
});
