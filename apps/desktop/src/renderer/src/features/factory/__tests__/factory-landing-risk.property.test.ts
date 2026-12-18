import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FactoryChangeSummary, FactoryEvidenceSnapshot } from "@pwragent/shared/factory-projection";
import {
  landingRisk, RISK_CATEGORIES, RISK_WEIGHTS, riskBand, riskRange, sensitiveKind, type RiskBand, type RiskCategory, type RiskPoints,
} from "../factory-landing-risk";

const points = fc.constantFrom<RiskPoints>(1, 2, 3);
const complete = fc.record(Object.fromEntries(RISK_CATEGORIES.map((category) => [category, points])) as Record<RiskCategory, typeof points>);
const partial = fc.record(
  Object.fromEntries(RISK_CATEGORIES.map((category) => [category, points])) as Record<RiskCategory, typeof points>,
  { requiredKeys: [] },
);
const BAND_ORDER: RiskBand[] = ["low", "medium", "high"];

/** The rubric as Warp's SKILL.md states it, written independently of the module. */
function oracle(verdicts: Record<RiskCategory, RiskPoints>): { score: number; band: RiskBand } {
  const score = (verdicts.alignment + 2 * verdicts.impact + 2 * verdicts.verification + 1.5 * verdicts.rollback + verdicts.errorDetection) / 7.5;
  return { score, band: score < 1.5 ? "low" : score < 2.25 ? "medium" : "high" };
}

describe("landing risk arithmetic", () => {
  it("matches the rubric for every one of the 243 complete verdict sets", () => {
    const sets = RISK_CATEGORIES.reduce<Record<RiskCategory, RiskPoints>[]>((partials, category) =>
      partials.flatMap((verdicts) => ([1, 2, 3] as const).map((value) => ({ ...verdicts, [category]: value }))),
    [{} as Record<RiskCategory, RiskPoints>]);
    expect(sets).toHaveLength(243);
    for (const verdicts of sets) {
      const range = riskRange(verdicts);
      const expected = oracle(verdicts);
      expect(range.low).toBeCloseTo(expected.score, 12);
      expect(range.high).toBeCloseTo(expected.score, 12);
      expect(range.bands).toEqual([expected.band, expected.band]);
    }
  });

  it("bounds every way the unassessed categories could turn out", () => {
    fc.assert(fc.property(partial, complete, (known, fill) => {
      const range = riskRange(known);
      const outcome = oracle({ ...fill, ...known });
      expect(outcome.score).toBeGreaterThanOrEqual(range.low - 1e-12);
      expect(outcome.score).toBeLessThanOrEqual(range.high + 1e-12);
      expect(BAND_ORDER.indexOf(outcome.band)).toBeGreaterThanOrEqual(BAND_ORDER.indexOf(range.bands[0]));
      expect(BAND_ORDER.indexOf(outcome.band)).toBeLessThanOrEqual(BAND_ORDER.indexOf(range.bands[1]));
    }));
  });

  it("never lowers the risk when a verdict gets worse", () => {
    fc.assert(fc.property(partial, fc.constantFrom(...RISK_CATEGORIES), (known, category) => {
      const current = known[category];
      if (current === undefined || current === 3) return;
      const worse = riskRange({ ...known, [category]: (current + 1) as RiskPoints });
      const before = riskRange(known);
      expect(worse.low).toBeGreaterThan(before.low);
      expect(worse.high).toBeGreaterThan(before.high);
    }));
  });

  it("scores Warp's published example and the extremes", () => {
    // Alignment good, impact small, verification poor, rollback low, error detection decent.
    const example = riskRange({ alignment: 1, impact: 1, verification: 3, rollback: 1, errorDetection: 2 });
    expect(example.low).toBeCloseTo(12.5 / 7.5, 12);
    expect(example.bands).toEqual(["medium", "medium"]);
    expect(riskRange({ alignment: 1, impact: 1, verification: 1, rollback: 1, errorDetection: 1 }).bands).toEqual(["low", "low"]);
    expect(riskRange({}).bands).toEqual(["low", "high"]);
    expect(Object.values(RISK_WEIGHTS).reduce((sum, weight) => sum + weight, 0)).toBe(7.5);
    expect(riskBand(1.5 * 7.5)).toBe("medium");
    expect(riskBand(2.25 * 7.5)).toBe("high");
  });
});

const EVIDENCE: FactoryEvidenceSnapshot = {
  pullRequest: { number: 1, title: "", url: "https://github.com/northwind-labs/Aster/pull/1", lifecycle: "open", draft: false, firstParty: true },
  revisionState: "current", ci: "passed", review: "absent", reviewCoverage: "complete", candidate: { kind: "none" }, receipts: [], digest: "fixture",
};
const PATHS = [
  "apps/desktop/src/renderer/src/features/factory/FactoryWindow.tsx",
  "apps/desktop/src/renderer/src/features/factory/factory.css",
  "apps/desktop/src/main/factory/factory-landing.ts",
  "packages/shared/src/factory-projection.ts",
  "docs/usage-activity.md",
  "packages/sqlite-storage/src/migrations/0193-factory.ts",
  "apps/desktop/src/renderer/src/features/factory/__tests__/FactoryWindow.test.tsx",
  "docs/plans/2026-11-01-state-migration.md",
  "apps/desktop/src/main/auth/oauth-client.ts",
  "pnpm-lock.yaml",
  ".github/workflows/ci.yml",
];
const change = fc.record({
  files: fc.uniqueArray(fc.record({
    path: fc.constantFrom(...PATHS), additions: fc.nat({ max: 300 }), deletions: fc.nat({ max: 300 }),
  }), { selector: (file) => file.path, maxLength: PATHS.length }),
  truncated: fc.boolean(),
  visualProof: fc.boolean(),
}).map(({ files, ...rest }): FactoryChangeSummary => ({
  files, ...rest, changedFiles: files.length,
  additions: files.reduce((sum, file) => sum + file.additions, 0), deletions: files.reduce((sum, file) => sum + file.deletions, 0),
}));
const evidence = fc.option(fc.record({
  ci: fc.constantFrom("passed", "failed", "pending", "inconclusive", "absent", "conflict"),
  revisionState: fc.constantFrom("current", "head_changed", "absent"),
}).map((facts): FactoryEvidenceSnapshot => ({ ...EVIDENCE, ...facts })), { nil: undefined });

describe("landingRisk", () => {
  it("applies the sensitive-path, migration, visual-proof and unread rules", () => {
    fc.assert(fc.property(change, evidence, fc.boolean(), (summary, read, rollupPassed) => {
      const risk = landingRisk(summary, read, rollupPassed);
      const found = Object.fromEntries(risk.findings.map((finding) => [finding.category, finding.points]));
      if (risk.sensitive.length || summary.truncated) expect(found.impact).toBe(3);
      if (risk.sensitive.some((entry) => entry.kind === "migration")) expect(found.rollback).toBe(3);
      if (!read) expect(found.verification).toBeUndefined();
      if (read && (read.ci !== "passed" && read.ci !== "pending" && read.ci !== "inconclusive")) expect(found.verification).toBe(3);
      if (read && read.revisionState !== "current") expect(found.verification).toBe(3);
      const ui = summary.files.some((file) => /\.(tsx|css)$/.test(file.path) && !file.path.includes("__tests__"));
      if (read && ui && !summary.visualProof) expect(found.verification).toBe(3);
      if (found.verification === 1) expect(read?.ci === "passed" || (read?.ci === "inconclusive" && rollupPassed)).toBe(true);
      if (read?.ci === "inconclusive" && !rollupPassed) expect(found.verification).not.toBe(1);
      expect(found.alignment).toBeUndefined();
      expect(found.errorDetection).toBeUndefined();
    }));
  });

  it("names sensitive paths by what they touch", () => {
    expect(sensitiveKind("packages/sqlite-storage/src/migrations/0193.ts")).toBe("migration");
    expect(sensitiveKind("apps/desktop/src/main/auth/oauth-client.ts")).toBe("auth");
    expect(sensitiveKind("pnpm-lock.yaml")).toBe("dependencies");
    expect(sensitiveKind("packages/shared/package.json")).toBe("dependencies");
    expect(sensitiveKind(".github/workflows/ci.yml")).toBe("infrastructure");
    expect(sensitiveKind("deploy/Dockerfile")).toBe("infrastructure");
    expect(sensitiveKind("apps/desktop/.env.production")).toBe("secrets");
    // Ordinary PwrAgent paths that merely contain a sensitive-sounding word.
    expect(sensitiveKind("apps/desktop/src/main/token-miser/capture.ts")).toBeUndefined();
    expect(sensitiveKind("apps/desktop/src/main/codex-app-server/session-store.ts")).toBeUndefined();
    expect(sensitiveKind("apps/desktop/src/renderer/src/features/factory/FactoryWindow.tsx")).toBeUndefined();
    // Tests and documentation ship nothing, whatever their names say.
    expect(sensitiveKind("docs/plans/2026-11-01-state-migration.md")).toBeUndefined();
    expect(sensitiveKind("packages/sqlite-storage/src/migrations/__tests__/0193.test.ts")).toBeUndefined();
    expect(sensitiveKind("apps/desktop/src/main/auth/oauth-client.test.ts")).toBeUndefined();
  });

  it("does not ask a test-only change for screenshots, and credits GitHub's rollup without required checks", () => {
    const testOnly: FactoryChangeSummary = {
      files: [{ path: "apps/desktop/src/renderer/src/features/factory/__tests__/FactoryWindow.test.tsx", additions: 30, deletions: 2 }],
      truncated: false, additions: 30, deletions: 2, changedFiles: 1, visualProof: false,
    };
    const verification = (read: FactoryEvidenceSnapshot, rollupPassed = false) =>
      landingRisk(testOnly, read, rollupPassed).findings.find((finding) => finding.category === "verification");
    expect(verification(EVIDENCE)).toMatchObject({ points: 1 });
    const inconclusive = { ...EVIDENCE, ci: "inconclusive" as const };
    expect(verification(inconclusive)).toMatchObject({ points: 2 });
    expect(verification(inconclusive, true)).toMatchObject({ points: 1 });
    expect(verification({ ...EVIDENCE, revisionState: "absent" })).toMatchObject({ points: 3, reason: "GitHub did not confirm this head and base." });
  });

  it("derives file and line totals from files when top-level counters are omitted without rendering NaN or undefined", () => {
    const partialSummary = {
      files: [
        { path: "apps/desktop/src/main/queue.ts", additions: 40, deletions: 12 },
        { path: "packages/sqlite-storage/src/migrations/0193.ts", additions: 24, deletions: 6 },
      ],
      truncated: false,
      visualProof: false,
    } as unknown as FactoryChangeSummary;
    const risk = landingRisk(partialSummary, EVIDENCE, true);
    const impact = risk.findings.find((finding) => finding.category === "impact");
    expect(impact?.reason).toContain("2 files, 82 lines.");
    expect(impact?.reason).not.toContain("NaN");
    expect(impact?.reason).not.toContain("undefined");
  });
});
