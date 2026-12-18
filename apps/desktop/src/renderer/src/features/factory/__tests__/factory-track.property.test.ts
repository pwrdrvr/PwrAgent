import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  FactoryBranchProjection, FactoryEvidenceSnapshot, FactoryProjectProjection, FactoryProjectPullRequest, FactoryReceiptStatus,
} from "@pwragent/shared/factory-projection";
import { FACTORY_STAGES, factoryRows, factoryTrack, prStatus, rollupPassedAtHead } from "../factory-board";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const OLDER = "c".repeat(40);
const RECEIPT_STATUSES: FactoryReceiptStatus[] = [
  "current", "absent", "stale_head", "stale_base", "stale", "inconclusive", "pending", "failed", "conflict",
];

const pullRequest = (number: number) => fc.record({
  lifecycle: fc.constantFrom("open", "open", "closed", "merged"),
  draft: fc.boolean(),
  firstParty: fc.boolean(),
  checks: fc.option(fc.constantFrom("passed", "failed", "pending", "absent"), { nil: undefined }),
  review: fc.option(fc.constantFrom("approved", "changes_requested", "review_required"), { nil: undefined }),
  head: fc.constantFrom(HEAD, OLDER),
}).map(({ checks, review, head, ...rest }): FactoryProjectPullRequest => ({
  number, title: `Pull request ${number}`, url: `https://github.com/northwind-labs/Aster/pull/${number}`, ...rest,
  revision: { headOid: head, baseOid: BASE },
  activity: { ...(checks ? { checks } : {}), ...(review ? { review } : {}) },
}));

const evidenceFor = (pr: FactoryProjectPullRequest) => fc.record({
  ci: fc.constantFrom("passed", "failed", "pending", "inconclusive", "absent", "conflict"),
  review: fc.constantFrom("absent", "stale_head", "inconclusive", "blocked", "conflict"),
  required: fc.boolean(),
  revisionState: fc.constantFrom("current", "current", "absent", "head_changed", "base_changed", "head_and_base_changed", "outside_scope"),
  revision: fc.constantFrom({ headOid: HEAD, baseOid: BASE }, { headOid: OLDER, baseOid: BASE }),
}).map(({ required, ...facts }): FactoryEvidenceSnapshot => ({
  // Evidence carries the selected PR without inventory activity, as the collector returns it.
  pullRequest: { ...pr, activity: undefined }, ...facts, reviewCoverage: "complete", candidate: { kind: "none" },
  receipts: required && facts.ci === "inconclusive"
    ? [{ kind: "test", source: "github", name: "build", status: "inconclusive", required: true }] : [],
  digest: "fixture",
}));

const branch = fc.record({
  publication: fc.constantFrom("unobserved", "confirmed", "revision_changed", "mismatch"),
  stage: fc.constantFrom("branch", "parked", "published"),
  resolved: fc.boolean(),
  receipts: fc.array(fc.constantFrom(...RECEIPT_STATUSES), { maxLength: 3 }),
}).map(({ resolved, receipts, ...rest }): FactoryBranchProjection => ({
  outcomeId: "linear:10000000-0000-4000-a000-000000000042",
  workItem: { provider: "linear", id: "10000000-0000-4000-a000-000000000042" },
  authority: { source: "local_owner_git", runtimeInstanceId: "fixture", observedAt: 1, profile: "default" },
  branch: "aster/fix", baseRef: "refs/heads/main", ...rest,
  ...(resolved ? { headOid: HEAD, baseOid: BASE } : {}),
  receipts: receipts.map((status, index) => ({ kind: "review", name: `Review ${index}`, source: "owner_review", status })),
}));

const board = fc.uniqueArray(fc.integer({ min: 1, max: 6 }), { maxLength: 5 }).chain((numbers) => fc.tuple(
  fc.tuple(...numbers.map(pullRequest)),
  fc.array(fc.boolean(), { minLength: numbers.length, maxLength: numbers.length }),
  fc.option(fc.tuple(branch, fc.option(fc.integer({ min: 1, max: 6 }), { nil: undefined })), { nil: undefined }),
)).chain(([prs, opened, local]) => fc.tuple(
  fc.constant(prs),
  fc.tuple(...prs.map((pr, index) => opened[index] ? evidenceFor(pr).map((evidence) => [pr.number, evidence] as const) : fc.constant(undefined))),
  local ? fc.tuple(fc.constant(local[0]), local[1] !== undefined && local[0].publication === "confirmed"
    ? evidenceFor(prs.find((pr) => pr.number === local[1]) ?? { number: local[1], title: "", url: "", lifecycle: "open", draft: false, firstParty: true })
    : fc.constant(undefined)) : fc.constant(undefined),
));

function rowsOf([prs, opened, local]: [FactoryProjectPullRequest[], (readonly [number, FactoryEvidenceSnapshot] | undefined)[], [FactoryBranchProjection, FactoryEvidenceSnapshot | undefined] | undefined]) {
  const projection: FactoryProjectProjection = {
    projectKey: "directory:/example/aster", repository: { host: "github.com", owner: "northwind-labs", name: "Aster", id: "pinned" },
    authority: { source: "local_owner_github", observedAt: 1 }, inventory: "observed", truncated: false, pullRequests: prs,
  };
  const evidence = new Map(opened.flatMap((entry) => entry ? [entry] : []));
  return factoryRows(projection, local && { key: local[0].outcomeId, branch: local[0], linked: local[1] }, evidence);
}

describe("factoryTrack", () => {
  it("blocks a stage exactly when the row's lane is Needs you", () => {
    fc.assert(fc.property(board, (input) => {
      for (const row of rowsOf(input)) {
        const track = factoryTrack(row);
        expect(Object.values(track).includes("blocked"), `${row.lane}: ${row.reason} ${JSON.stringify(track)}`)
          .toBe(row.lane === "Needs you");
      }
    }));
  });

  it("shows Verify done only for passing checks at the current revision, and Land only for a merge", () => {
    fc.assert(fc.property(board, (input) => {
      for (const row of rowsOf(input)) {
        const track = factoryTrack(row);
        const merged = row.pr?.lifecycle === "merged" && row.pr.firstParty;
        expect(track.Land === "done").toBe(merged);
        if (track.Verify === "done" && !merged) {
          if (row.evidence) {
            // Read evidence passed, or, with no required checks selected, GitHub's rollup passed at the same head.
            expect(row.evidence.ci === "passed"
              || (row.evidence.ci === "inconclusive" && row.pr?.activity?.checks === "passed"
                && !row.evidence.receipts.some((receipt) => receipt.required)
                && row.pr.revision?.headOid === row.evidence.revision?.headOid)).toBe(true);
            expect(row.evidence.revisionState).toBe("current");
          } else {
            expect(row.pr?.activity?.checks).toBe("passed");
          }
        }
        if (merged) expect(FACTORY_STAGES.every((stage) => track[stage] === "done")).toBe(true);
      }
    }));
  });

  it("lets read evidence outrank what GitHub reported with the list", () => {
    const opened = pullRequest(7).chain((pr) => fc.tuple(fc.constant(pr), evidenceFor(pr)));
    fc.assert(fc.property(opened, ([pr, evidence]) => {
      expect(prStatus(pr, evidence)).toEqual(prStatus({ ...pr, activity: undefined }, evidence));
    }));
  });

  it("does not present an inventory approval as review of a different selected head", () => {
    const pr: FactoryProjectPullRequest = {
      number: 7, title: "PR", url: "https://github.com/example/repo/pull/7", lifecycle: "open",
      draft: false, firstParty: true, revision: { headOid: OLDER, baseOid: BASE },
      activity: { checks: "absent", review: "approved" },
    };
    const evidence: FactoryEvidenceSnapshot = {
      pullRequest: { ...pr, activity: undefined }, revision: { headOid: HEAD, baseOid: BASE },
      ci: "passed", review: "absent", revisionState: "current", reviewCoverage: "complete",
      receipts: [], digest: "fixture", candidate: { kind: "none" },
    };
    expect(prStatus(pr, evidence)).toEqual({ lane: "Waiting", reason: "Landing evidence incomplete" });
  });

  it("never leaves an unopened PR with failing checks or requested changes out of Needs you", () => {
    fc.assert(fc.property(pullRequest(7), (pr) => {
      const open = pr.lifecycle === "open" && !pr.draft && pr.firstParty;
      const flagged = pr.activity?.checks === "failed" || pr.activity?.review === "changes_requested";
      if (open && flagged) expect(prStatus(pr).lane).toBe("Needs you");
      if (!flagged) expect(prStatus(pr).lane).not.toBe("Needs you");
    }));
  });
});

it("blocks Review for a published branch whose local review failed while its PR's checks passed", () => {
  // The shrunk counterexample: the lane took Needs you from the local receipt,
  // but the track read only the PR's evidence and showed nothing blocked.
  const pr: FactoryProjectPullRequest = {
    number: 5, title: "", url: "https://github.com/northwind-labs/Aster/pull/5", lifecycle: "open", draft: false, firstParty: true,
  };
  const local: FactoryBranchProjection = {
    outcomeId: "linear:10000000-0000-4000-a000-000000000042",
    workItem: { provider: "linear", id: "10000000-0000-4000-a000-000000000042" },
    authority: { source: "local_owner_git", runtimeInstanceId: "fixture", observedAt: 1, profile: "default" },
    branch: "aster/fix", baseRef: "refs/heads/main", publication: "confirmed", stage: "branch", headOid: HEAD, baseOid: BASE,
    receipts: [{ kind: "review", name: "Review 0", source: "owner_review", status: "failed" }],
  };
  const linked: FactoryEvidenceSnapshot = {
    pullRequest: pr, revisionState: "current", ci: "passed", review: "absent", reviewCoverage: "complete",
    candidate: { kind: "none" }, receipts: [], digest: "fixture",
  };
  const [row] = rowsOf([[], [], [local, linked]]);
  expect(row).toMatchObject({ lane: "Needs you", reason: "Local review evidence needs attention" });
  expect(factoryTrack(row!)).toEqual({
    Triage: "done", Spec: "done", Build: "done", Verify: "done", Review: "blocked", Land: "waiting",
  });
});

it("keeps a green PR's Verify done after it is opened with no required checks selected", () => {
  // The shrunk counterexample: GitHub's rollup passed at the head, but with no
  // required checks the read evidence is inconclusive, and opening the row
  // took the passing Verify stage away.
  const pr: FactoryProjectPullRequest = {
    number: 5, title: "Green", url: "https://github.com/northwind-labs/Aster/pull/5", lifecycle: "open", draft: false, firstParty: true,
    revision: { headOid: HEAD, baseOid: BASE }, activity: { checks: "passed" },
  };
  const evidence: FactoryEvidenceSnapshot = {
    pullRequest: { ...pr, activity: undefined }, revision: { headOid: HEAD, baseOid: BASE }, revisionState: "current",
    ci: "inconclusive", review: "absent", reviewCoverage: "complete", candidate: { kind: "none" }, receipts: [], digest: "fixture",
  };
  const [row] = rowsOf([[pr], [[5, evidence]], undefined]);
  expect(rollupPassedAtHead(row!.pr, evidence)).toBe(true);
  expect(factoryTrack(row!).Verify).toBe("done");
  // A rollup for an earlier head says nothing about this one.
  const [moved] = rowsOf([[{ ...pr, revision: { headOid: OLDER, baseOid: BASE } }], [[5, evidence]], undefined]);
  expect(factoryTrack(moved!).Verify).toBe("waiting");
  const requiredEvidence: FactoryEvidenceSnapshot = {
    ...evidence, receipts: [{ kind: "test", source: "github", name: "build", status: "inconclusive", required: true }],
  };
  const [uncertain] = rowsOf([[pr], [[5, requiredEvidence]], undefined]);
  expect(rollupPassedAtHead(uncertain!.pr, requiredEvidence)).toBe(false);
  expect(factoryTrack(uncertain!).Verify).toBe("waiting");
});
