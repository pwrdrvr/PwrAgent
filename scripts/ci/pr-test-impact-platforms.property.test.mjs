import fc from "fast-check";
import { expect, it } from "vitest";
import { aggregateSlices, expectedSlices } from "./flake-report.mjs";
import {
  MACOS_NATIVE_E2E_SPECS,
  MACOS_VISUAL_E2E_SPECS,
  WINDOWS_NATIVE_E2E_SPECS,
} from "./platform-test-scope.mjs";
import { a11ySpec, playwrightListPath, scheduleImpact, unitGroups } from "./pr-test-impact.mjs";

const full = { mode: "full", reason: "fixture" };
const unit = (main, renderer) => ({
  mode: "selected",
  selected: [
    ...Array.from({ length: main }, () => ({ project: "desktop-main" })),
    ...Array.from({ length: renderer }, () => ({ project: "desktop-renderer" })),
  ],
});
const e2e = (count, audit) => ({
  mode: "selected",
  selected: [
    ...Array.from({ length: count }, (_, index) => ({ file: `apps/desktop/e2e/spec-${index}.spec.ts` })),
    ...(audit ? [{ file: a11ySpec }] : []),
  ],
});

it("schedules exactly the work the suites and platform policy require", () => {
  fc.assert(fc.property(fc.record({
    allPlatforms: fc.boolean(),
    macosNative: fc.boolean(),
    windowsNative: fc.boolean(),
    windowsFull: fc.boolean(),
    auditRequested: fc.boolean(),
    audit: fc.boolean(),
    fullUnit: fc.boolean(),
    fullE2e: fc.boolean(),
    mainFiles: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 660 })),
    rendererFiles: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 660 })),
    specs: fc.nat(7),
    diagnostics: fc.boolean(),
    e2eOnly: fc.boolean(),
  }), (state) => {
    const {
      allPlatforms, macosNative, windowsNative, windowsFull, auditRequested,
      fullUnit, fullE2e, mainFiles, rendererFiles, specs, audit, diagnostics, e2eOnly,
    } = state;
    const plan = {
      unit: fullUnit ? full : unit(mainFiles, rendererFiles),
      e2e: fullE2e ? full : e2e(specs, audit),
    };
    const samples = diagnostics ? 3 : 1;
    const schedule = scheduleImpact(plan, {
      allPlatforms,
      macosNative,
      windowsNative,
      windowsFull: windowsFull || diagnostics,
      auditRequested,
      e2eOnly,
    });
    const nativeCount = specs + Number(allPlatforms && audit);
    const counts = {
      "unit-linux": mainFiles + rendererFiles,
      "unit-windows-main": mainFiles,
      ...(allPlatforms ? { "unit-windows-renderer": rendererFiles } : {}),
      ...((allPlatforms || macosNative) ? { "unit-macos": mainFiles + rendererFiles } : {}),
    };
    const expected = expectedSlices(samples).filter(({ kind, platform, lane }) => {
      if (kind === "unit") return Object.hasOwn(counts, `unit-${platform}`)
        && (fullUnit || (lane - 1) * unitGroups[platform].laneSize < counts[`unit-${platform}`]);
      if (platform === "linux-a11y") return auditRequested || (fullE2e ? allPlatforms : audit);
      if (platform === "windows") return windowsFull || diagnostics
        || ((allPlatforms || e2eOnly || windowsNative) && fullE2e)
        || (!fullE2e && (specs > 0 || (nativeCount > 0 && lane === 1)));
      if (platform === "macos") return (allPlatforms && (fullE2e || (nativeCount > 0 && lane === 1)))
        || (!allPlatforms && macosNative && fullE2e);
      return fullE2e || (specs > 0 && lane === 1);
    });
    const report = aggregateSlices({ slices: [], samples, lanes: schedule.lanes });
    expect(report.missingSlices).toEqual(expected);
    if (!fullE2e) {
      expect(schedule.e2e.selected).toEqual(e2e(specs, false).selected);
      expect(schedule.nativeE2e.selected).toEqual(e2e(specs, allPlatforms && audit).selected);
    }
  }));
});

it("scopes macOS and Windows native lanes on main pushes without losing native or visual coverage", () => {
  const fullPlan = {
    unit: {
      mode: "full",
      reason: "broad product change",
      windowsMainSelected: Array.from({ length: 120 }, (_, i) => ({ project: "desktop-main", file: `w-${i}.test.ts` })),
      macosSelected: [],
    },
    e2e: full,
  };
  const portableMain = scheduleImpact(fullPlan, {
    allPlatforms: false,
    macosNative: true,
    windowsNative: true,
    mainPush: true,
    nativeImpact: { darwinNative: false, windowsNative: false, rendererUi: false, federation: false, a11y: false },
  });
  expect(portableMain.lanes["unit-macos"]).toEqual([]);
  expect(portableMain.lanes["e2e-macos"]).toEqual([]);
  expect(portableMain.lanes["e2e-windows"]).toEqual([]);
  expect(portableMain.lanes["e2e-linux-a11y"]).toEqual([]);
  expect(portableMain.lanes["unit-windows-main"]).toEqual([1, 2, 3, 4]);
  expect(portableMain.lanes["unit-windows-renderer"]).toEqual([]);
  expect(portableMain.lanes["e2e-linux"]).toEqual([1, 2, 3, 4, 5, 6]);

  const uiMain = scheduleImpact(fullPlan, {
    allPlatforms: false,
    macosNative: true,
    windowsNative: true,
    mainPush: true,
    nativeImpact: { darwinNative: false, windowsNative: false, rendererUi: true, federation: false, a11y: true },
  });
  expect(uiMain.lanes["unit-macos"]).toEqual([]);
  expect(uiMain.lanes["e2e-macos"]).toEqual([1]);
  expect(uiMain.macosE2eMode).toBe("selected");
  expect(uiMain.macosE2eSpecs).toEqual(MACOS_VISUAL_E2E_SPECS);
  expect(uiMain.lanes["e2e-linux-a11y"]).toEqual([1, 2]);

  const darwinMain = scheduleImpact({
    ...fullPlan,
    unit: {
      ...fullPlan.unit,
      macosSelected: Array.from({ length: 180 }, (_, i) => ({ project: "desktop-main", file: `m-${i}.test.ts` })),
    },
  }, {
    allPlatforms: false,
    macosNative: true,
    windowsNative: true,
    mainPush: true,
    nativeImpact: { darwinNative: true, windowsNative: true, rendererUi: false, federation: false, a11y: false },
  });
  expect(darwinMain.lanes["unit-macos"]).toEqual([1, 2]);
  expect(darwinMain.unitMacosMode).toBe("selected");
  expect(darwinMain.lanes["e2e-macos"]).toEqual([1]);
  expect(darwinMain.macosE2eSpecs).toEqual(MACOS_NATIVE_E2E_SPECS);
  expect(darwinMain.lanes["e2e-windows"]).toEqual([1]);
  expect(darwinMain.windowsE2eSpecs).toEqual(WINDOWS_NATIVE_E2E_SPECS);
});

it("collects affected specs on Windows even when their runtime controls whether they skip", () => {
  const plan = { unit: unit(0, 0), e2e: {
    mode: "selected", selected: [{ file: "apps/desktop/e2e/todo-dispatch-model.spec.ts" }],
  } };
  const policy = { allPlatforms: false, windowsFull: false, auditRequested: false };
  const scheduled = scheduleImpact(plan, policy);
  expect(scheduled.lanes["unit-linux"]).toEqual([]);
  expect(scheduled.lanes["e2e-windows"]).toEqual([1]);
  expect(scheduled.nativeE2e).toEqual(plan.e2e);
  expect(scheduled.windowsMode).toBe("selected");
  expect(scheduleImpact(plan, { ...policy, windowsFull: true }).windowsMode).toBe("full");
});

it("does not silently reinterpret filename syntax as a Playwright test title or location", () => {
  expect(playwrightListPath("apps/desktop/e2e/sub/a+b.spec.ts")).toBe("sub/a+b.spec.ts");
  for (const name of ["a\nb.spec.ts", "a>b.spec.ts", "#note.spec.ts", "[project].spec.ts", "a:b.spec.ts"]) {
    expect(playwrightListPath(`apps/desktop/e2e/${name}`)).toBeUndefined();
  }
});

it("widens Windows E2E when the audit and one long spec exceed a single lane's test budget", () => {
  const selected = [a11ySpec, "apps/desktop/e2e/rendering-diagnostics.spec.ts"].map((file) => ({ file }));
  const plan = { unit: unit(0, 0), e2e: { mode: "selected", selected } };
  const schedule = scheduleImpact(plan, { allPlatforms: true });
  expect(schedule.windowsMode).toBe("full");
  expect(schedule.lanes["e2e-windows"]).toEqual([1, 2, 3, 4]);
  expect(schedule.lanes["e2e-linux"]).toEqual([1]);
  expect(schedule.lanes["e2e-macos"]).toEqual([1]);
});

it("widens Windows when a selected spec lacks a timing", () => {
  const plan = { unit: unit(0, 0), e2e: e2e(1, false) };
  const schedule = scheduleImpact(plan, { allPlatforms: false });
  expect(schedule.windowsMode).toBe("full");
  expect(schedule.lanes["e2e-windows"]).toEqual([1, 2, 3, 4]);
  expect(schedule.lanes["e2e-linux"]).toEqual([1]);
});
