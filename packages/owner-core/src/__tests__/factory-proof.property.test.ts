import { normalizeGithubMergeableState } from "@pwragent/shared/factory-projection";
import fc from "fast-check";
import { expect, it } from "vitest";
import { landingRisk } from "@pwragent/shared/factory-landing-risk";
import { factoryMergeability, factoryRunHasThread, groupFactoryChangedFiles, hasRecentFactoryCompletion } from "@pwragent/shared/factory-proof";
import type { FactoryBatchItem } from "@pwragent/shared/factory-proof";
import {
  buildFactoryBatchMergePlan, classifyFactoryQueueBucket, classifyFactoryRollback, extractFactoryUserSummary, summarizeFactoryBlastRadius,
} from "../factory-proof";
import {
  createMainBranchRevertIndex,
  detectRevertCommitOnMain,
  type MainBranchCommit,
} from "../factory-autopilot-post-merge";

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
  { alwaysHumanMatches: ["policy"] }, { rollbackKind: "careful_deps" }, { rollbackKind: "careful_migration" },
  { rollbackKind: "irreversible_ops" }, { waitingOnPr: 7 },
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

it("uses only eligible review routes after the common safety gates", () => {
  fc.assert(fc.property(fc.boolean(), fc.boolean(), fc.boolean(), (approved, fast, complete) => {
    const decision = classifyFactoryQueueBucket({
      ...green, reviewCoverage: undefined, reviewDecision: approved ? "approved" : undefined,
      riskRouting: { allowLowRiskFastPath: fast }, changedFiles: ["docs/readme.md"], changedLines: 2, filesObserved: complete,
    });
    expect(decision.readyReason).toBe(!complete ? undefined : approved ? "github_approved" : fast ? "low_risk" : undefined);
  }));
});

it("keeps green unowned drafts in background", () => {
  expect(classifyFactoryQueueBucket({ ...green, draft: true }).bucket).toBe("background");
});

it("counts an assigned Factory role as a thread owner without treating inventory placeholders as owners", () => {
  expect(factoryRunHasThread({ threads: { reviewer: "pwragent://thread/reviewer?backend=claude" } })).toBe(true);
  expect(factoryRunHasThread({ threads: {} })).toBe(false);
});

it("holds a ready head until the owner has supplied the effective guardrails", () => {
  expect(classifyFactoryQueueBucket({ ...green, policyPending: true })).toMatchObject({ bucket: "background" });
});

it.each(["package.json", "nested/pnpm-lock.yaml", "bun.lockb"])("holds dependency rollback for %s", (path) => {
  expect(classifyFactoryRollback({ changedFiles: [path] }).kind).toBe("careful_deps");
  const change = { changedFiles: 1, files: [{ path, additions: 1, deletions: 1 }], truncated: false, visualProof: false, additions: 1, deletions: 1 };
  expect(landingRisk(change).findings.find((finding) => finding.category === "rollback")).toMatchObject({ verdict: "medium" });
  expect(summarizeFactoryBlastRadius({ changedFiles: [path] })).toMatchObject({ logicFiles: 0, depsConfigFiles: 1 });
});

it.each([
  ["src/app.ts", 80, undefined], ["docs/guide.md", 80, "low_risk"], ["docs/guide.md", 81, undefined],
  ["docs/policy.md", 1, undefined], ["tests/auth.test.ts", 1, undefined], ["docs/release.md", 1, undefined],
  ["package.json", 1, undefined], ["src/login.ts", 1, undefined], [".github/test.md", 1, undefined],
] as const)("routes %s with %i changed lines", (path, changedLines, reason) => {
  const input = { ...green, changedFiles: [path], changedLines, reviewCoverage: undefined };
  expect(classifyFactoryQueueBucket(input).readyReason).toBe(reason);
  expect(classifyFactoryQueueBucket({ ...input, filesObserved: false }).readyReason).toBeUndefined();
});

it.each(["package.json", "nested/pnpm-lock.yaml", ".github/a.md", "a/b/Cargo.toml", "tsconfig.prod.json", ".oxlintrc.json", "Makefile"])(
  "keeps %s out of Logic and preserves its line counts", (path) => {
    const file = { path, additions: 3, deletions: 7 };
    const groups = groupFactoryChangedFiles([file]);
    expect(groups.Logic).toEqual([]);
    expect(groups.deps_config).toEqual([{ ...file, group: "deps_config" }]);
  },
);

it.each([[0, true], [48, true], [49, false], [-1, false]] as const)("checks a linked completion %i hours ago", (hours, expected) => {
  const now = 1_800_000_000_000;
  const updatedAt = now - hours * 3_600_000;
  expect(hasRecentFactoryCompletion([{ updatedAt }], undefined, now)).toBe(expected);
  expect(hasRecentFactoryCompletion([], updatedAt, now)).toBe(expected);
});

it("matches detectRevertCommitOnMain identically via createMainBranchRevertIndex across random commit streams", () => {
  const oids = [
    "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
    "a1b2c3d999999999999999999999999999999999",
    "deadbeef1234567890abcdef1234567890abcdef",
    "0123456789abcdef0123456789abcdef01234567",
  ] as const;

  const commitArb: fc.Arbitrary<MainBranchCommit> = fc.record({
    oid: fc.constantFrom("1".repeat(40), "2".repeat(40), "3".repeat(40), "4".repeat(40)),
    subject: fc.oneof(
      fc.constant("feat: normal commit"),
      fc.constantFrom(1, 2, 10, 12, 100).map((n) => `Revert "Fix something (#${n})"`),
      fc.constantFrom(1, 10).map((n) => `revert: undo #${n} and #${n + 1}`),
      fc.constant("Not a revert (#1)"),
    ),
    body: fc.oneof(
      fc.constant(undefined),
      fc.constant("Ordinary commit body"),
      fc.tuple(fc.constantFrom(...oids), fc.boolean()).map(([oid, short]) =>
        `This reverts commit ${short ? oid.slice(0, 7) : oid.toUpperCase()}.`),
      fc.tuple(fc.constantFrom(...oids), fc.constantFrom(...oids)).map(([a, b]) =>
        `This reverts commit ${a.slice(0, 10)}.\nThis reverts commit ${b}.`),
    ),
  });

  const runArb = fc.record({
    prNumber: fc.option(fc.constantFrom(1, 2, 10, 12, 100), { nil: undefined }),
    headOid: fc.option(fc.constantFrom(...oids), { nil: undefined }),
    mergeCommitOid: fc.option(fc.constantFrom(...oids), { nil: undefined }),
  }).map(({ prNumber, headOid, mergeCommitOid }) => ({
    prNumber,
    headOid,
    postMerge: mergeCommitOid ? { mergeCommitOid, mergedAt: 1000, requesterNotified: false, changelogAppended: false } : undefined,
  }));

  fc.assert(
    fc.property(
      fc.array(commitArb, { minLength: 0, maxLength: 16, size: "max" }),
      fc.array(runArb, { minLength: 1, maxLength: 12, size: "max" }),
      (commits, runs) => {
        const index = createMainBranchRevertIndex(commits);
        for (const run of runs) {
          let oracle: { commit: MainBranchCommit; match: ReturnType<typeof detectRevertCommitOnMain> } | undefined;
          for (const commit of commits) {
            const match = detectRevertCommitOnMain(commit, run);
            if (match.matched) {
              oracle = { commit, match };
              break;
            }
          }
          expect(index.findRevertForRun(run)).toEqual(oracle);
        }
      },
    ),
    { numRuns: Number(process.env.MBT_RUNS ?? 60) },
  );
});

it("requires exact review before either shortcut when exact-head policy applies", () => {
  for (const reviewCoverage of [undefined, { ...green.reviewCoverage!, mode: "exact_head" as const, reviewedHead: "old" }]) {
    expect(classifyFactoryQueueBucket({ ...green, reviewCoverage, requireExactHeadReview: true,
      reviewDecision: "approved", changedFiles: ["docs/readme.md"] }).bucket).toBe("needs_you");
  }
});

it.each(["UNKNOWN", "FUTURE_STATE"])("holds conflict-free heads with pending branch rules (%s)", (status) => {
  expect(normalizeGithubMergeableState("MERGEABLE", status)).toBe("unknown");
});

it("uses cached mergeability only when inventory supplied no branch-rule result", () => {
  const pr = { localState: { mergeable: "mergeable" } } as NonNullable<Parameters<typeof factoryMergeability>[0]>;
  expect(factoryMergeability(pr)).toBe("mergeable");
  expect(factoryMergeability({ ...pr, activity: { mergeable: "unknown" } })).toBe("unknown");
});

it("never expands the launch envelope via risk routing overrides", () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 8 }), fc.integer({ min: 0, max: 100 }), (files, lines) => {
    const decision = classifyFactoryQueueBucket({
      ...green, reviewCoverage: undefined, filesObserved: true, changedLines: lines,
      changedFiles: Array.from({ length: files }, (_, i) => `docs/${i}.md`),
      riskRouting: { allowLowRiskFastPath: true, lowRiskMaxFiles: 100, lowRiskMaxLines: 500 },
    });
    expect(decision.readyReason === "low_risk").toBe(files <= 5 && lines <= 80);
  }));
});

it("keeps six documentation files outside low risk even with no line changes", () => {
  expect(classifyFactoryQueueBucket({
    ...green, reviewCoverage: undefined, changedLines: 0,
    changedFiles: Array.from({ length: 6 }, (_, i) => `docs/${i}.md`),
  }).readyReason).toBeUndefined();
});
