import { describe, expect, it } from "vitest";
import { auditInputExemptions, unitCoverageDisagreement } from "./turbo-test-impact.mjs";

const audit = { status: "M", file: "scripts/scaling-audit/probe-local.ts" };
const product = { status: "M", file: "apps/desktop/src/main/owner.ts" };
const tasks = ["windows-main", "scaling-audit"];

describe("Turbo pilot audit boundary", () => {
  it("admits a reviewed audit modification alongside a selected product change", () => {
    expect([...auditInputExemptions([audit, product], tasks, [audit.file], () => false)]).toEqual([audit.file]);
  });

  it.each([
    ["external consumer in either tree", [audit, product], tasks, true],
    ["unrecognized audit file", [{ ...audit, file: "scripts/scaling-audit/unknown.ts" }, product], tasks, false],
    ["audit deletion", [{ ...audit, status: "D" }, product], tasks, false],
    ["audit-only diff", [audit], tasks, false],
    ["missing audit task", [audit, product], ["windows-main"], false],
    ["missing product task", [audit, product], ["scaling-audit"], false],
  ])("keeps the original Vitest plan with %s", (_reason, files, selected, referenced) => {
    expect(auditInputExemptions(files, selected, [audit.file], () => referenced).size).toBe(0);
  });

  it("treats every Vitest-selected Windows group as a veto", () => {
    const unit = { mode: "selected", selected: [{ project: "desktop-main" }, { project: "desktop-renderer" }] };
    expect(unitCoverageDisagreement(unit, tasks)).toBe(true);
    expect(unitCoverageDisagreement(unit, [...tasks, "windows-renderer"])).toBe(false);
  });
});
