import fc from "fast-check";
import { expect, it } from "vitest";
import type { FactoryBatchItem } from "@pwragent/shared/factory-proof";
import {
  buildFactoryBatchMergePlan, classifyFactoryQueueBucket, classifyFactoryRollback, extractFactoryUserSummary, summarizeFactoryBlastRadius,
} from "../factory-proof";

const green: FactoryBatchItem = {
  projectKey: "directory:test", prNumber: 42, prUrl: "https://github.com/org/test/pull/42",
  lifecycle: "open", draft: false, headOid: "head", checks: "passed", checksHeadOid: "head",
  reviewCoverage: { currentHead: "head", verdict: "covered", mode: "substantial", judgedBy: "exact", reasonCode: "exact_head", reason: "" },
  openFindings: 0, mergeableState: "clean", runningTurn: false, alwaysHumanMatches: [], rollbackKind: "clean_revert",
};

const blockers: Partial<FactoryBatchItem>[] = [
  { draft: true }, { checks: "failed" }, { checks: "pending" }, { checksHeadOid: "old" },
  { reviewCoverage: { ...green.reviewCoverage!, mode: "exact_head", reviewedHead: "old" } },
  { reviewCoverage: undefined }, { reviewCoverage: { ...green.reviewCoverage!, currentHead: "old" } },
  { reviewCoverage: { ...green.reviewCoverage!, verdict: "needs_review" } },
  { mergeableState: "conflicting" }, { openFindings: 1 }, { runningTurn: true },
  { alwaysHumanMatches: ["policy"] }, { rollbackKind: "careful_migration" }, { rollbackKind: "irreversible_ops" },
  { lifecycle: "merged" }, { lifecycle: "closed" }, { headOid: undefined }, { queueEvicted: true },
  { managedReviewRunning: true }, { postMergeFailure: true }, { ownerOffline: true }, { awaitingApproval: true },
];

function check(gates: Partial<FactoryBatchItem>[]) {
  const row = Object.assign({}, green, ...gates);
  const allowed = gates.length === 0;
  expect(classifyFactoryQueueBucket(row).bucket === "ready_to_land").toBe(allowed);
  const plan = buildFactoryBatchMergePlan([row]);
  expect(plan.eligible.length).toBe(Number(allowed));
  expect(plan.held.length).toBe(Number(!allowed && row.lifecycle === "open"));
}

it("requires every independent landing gate, individually and in combination", () => {
  check([]);
  for (const blocker of blockers) check([blocker]);
  fc.assert(fc.property(fc.subarray(blockers), check));
});

it("groups proof by product area and holds migrations and operational changes", () => {
  for (const path of ["db/migrations/02.sql", "prisma/schema.prisma", "src/sqlite-migration.ts", "drizzle/0001.json"]) {
    expect(classifyFactoryRollback({ changedFiles: [path] }).kind).toBe("careful_migration");
  }
  for (const path of ["scripts/purge-data.sh", ".github/workflows/release.yaml"]) {
    expect(classifyFactoryRollback({ changedFiles: [path] }).kind).toBe("irreversible_ops");
  }
  expect(classifyFactoryRollback({ changedFiles: ["src/factory.ts"] }).kind).toBe("clean_revert");
  const files = ["apps/desktop/src/main/factory/a.ts", "packages/owner-core/src/auth.test.ts", "docs/guide.md"];
  expect(summarizeFactoryBlastRadius({ changedFiles: files, additions: 8, deletions: 3 })).toMatchObject({
    totalFiles: 3, logicFiles: 1, testFiles: 1, docFiles: 1, areas: ["desktop/factory", "docs", "owner-core"],
    sensitiveFlags: ["auth"], additions: 8, deletions: 3,
  });
});

it("extracts user-facing prose or falls back when the template is empty", () => {
  const body = "## Summary\n<!-- comment -->\n- [ ] task\n![image](url)\n- Users can undo this. It takes one click. Third sentence.";
  expect(extractFactoryUserSummary({ title: "title", body })).toBe("Users can undo this. It takes one click.");
  expect(extractFactoryUserSummary({ title: "Change", areas: ["desktop"], body: "## Summary\n-\n## Verification\npnpm test" })).toBe("Change · desktop");
});

it("accepts substantial coverage across a head move and exact coverage at the reviewed head", () => {
  for (const covered of [
    { ...green.reviewCoverage!, reviewedHead: "old", reasonCode: "rebase_only" },
    { ...green.reviewCoverage!, mode: "exact_head", reviewedHead: green.headOid },
  ] as const) {
    expect(classifyFactoryQueueBucket({ ...green, reviewCoverage: covered }).bucket).toBe("ready_to_land");
  }
});

it("reports one actionable reason for every held open PR", () => {
  const plan = buildFactoryBatchMergePlan([
    green,
    { ...green, prNumber: 4206, mergeableState: "conflicting" },
    { ...green, prNumber: 4255, checks: "failed" },
    { ...green, prNumber: 4991, alwaysHumanMatches: ["AGENTS.md"] },
  ]);
  expect(plan.summaryLine).toBe("1 merge · 3 held: conflicts, CI failed, policy");
  expect(plan.held.map((row) => row.reason)).toEqual(["#4206 conflicts", "#4255 CI failed", "#4991 touches policy"]);
});
