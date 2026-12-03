import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { buildPullRequestStatusKey } from "@pwragent/shared/contracts/navigation";
import type { FactoryDeliveryLoopCheckRun, FactoryDeliveryLoopPullRequest } from "@pwragent/shared/factory-delivery-loop";
import type { FactoryEvidenceSnapshot, FactoryProjectPullRequest } from "@pwragent/shared/factory-projection";
import { isPrStatusUnknown } from "@pwragent/shared/pull-request-rollup";
import { prStatusLabel, resolvePrChipPresentation, resolvePrChipQueueBadge } from "../../pr-status/pr-chip-state";
import {
  deliveryLoopPrSummary,
  factoryPrSummaries,
  factoryPrSummary,
  factoryPrSummaryFromUrl,
  parseFactoryPrUrl,
} from "../factory-pr-summary";

/**
 * The Factory adapter feeds the shared PR chip. The rule: a Factory chip says
 * exactly what Factory observed, through the chip's own presentation, and
 * never claims something Factory did not see.
 */

const owner = fc.constantFrom("northwind-labs", "acme", "Octo-Org");
const repo = fc.constantFrom("Aster", "aster-factory-fixture", "Birch.js");
const lifecycle = fc.constantFrom("open", "closed", "merged") as fc.Arbitrary<FactoryProjectPullRequest["lifecycle"]>;
const listChecks = fc.option(fc.constantFrom("passed", "failed", "pending", "absent"), { nil: undefined }) as
  fc.Arbitrary<NonNullable<FactoryProjectPullRequest["activity"]>["checks"]>;
const mergeable = fc.option(fc.constantFrom("mergeable", "conflicting", "unknown"), { nil: undefined }) as
  fc.Arbitrary<NonNullable<FactoryProjectPullRequest["localState"]>["mergeable"]>;
const queue = fc.option(fc.constantFrom("queued", "group_checks_running", "merging", "unmergeable", "removed"), { nil: undefined }) as
  fc.Arbitrary<NonNullable<FactoryProjectPullRequest["localState"]>["mergeQueueState"]>;
const evidenceCi = fc.constantFrom("passed", "failed", "pending", "inconclusive", "absent", "conflict") as
  fc.Arbitrary<FactoryEvidenceSnapshot["ci"]>;
const oid = fc.stringMatching(/^[0-9a-f]{40}$/);

const pullRequest = fc.record({
  owner, repo, number: fc.integer({ min: 1, max: 99_999 }), lifecycle, draft: fc.boolean(),
  checks: listChecks, mergeable, queue,
  revision: fc.option(fc.record({ headOid: oid, baseOid: oid }), { nil: undefined }),
  size: fc.option(fc.record({ additions: fc.nat(5000), deletions: fc.nat(5000), files: fc.nat(300) }), { nil: undefined }),
}).map((spec): FactoryProjectPullRequest => ({
  number: spec.number,
  title: `PR ${spec.number}`,
  url: `https://github.com/${spec.owner}/${spec.repo}/pull/${spec.number}`,
  lifecycle: spec.lifecycle,
  draft: spec.draft,
  firstParty: true,
  ...(spec.revision ? { revision: spec.revision } : {}),
  activity: { ...(spec.checks ? { checks: spec.checks } : {}), ...(spec.size ? { size: spec.size } : {}) },
  ...(spec.mergeable || spec.queue ? {
    localState: {
      threads: [], agentRunning: false, snoozed: false, settled: false,
      ...(spec.mergeable ? { mergeable: spec.mergeable } : {}),
      ...(spec.queue ? { mergeQueueState: spec.queue } : {}),
    },
  } : {}),
}));

// Oracles, written from the projection's documentation rather than the adapter.
const LIST_CHECKS = { passed: "passing", failed: "failing", pending: "pending", absent: "unknown" } as const;
const EVIDENCE_CI = {
  passed: "passing", failed: "failing", pending: "pending",
  inconclusive: "unknown", absent: "unknown", conflict: "unknown",
} as const;

function evidenceFor(pr: FactoryProjectPullRequest, ci: FactoryEvidenceSnapshot["ci"], head: string): FactoryEvidenceSnapshot {
  return {
    pullRequest: pr,
    revision: { headOid: head, baseOid: head },
    revisionState: "current",
    ci,
    review: "absent",
    reviewCoverage: "complete",
    candidate: { kind: "none" },
    receipts: [],
    digest: "fixture",
  };
}

describe("factoryPrSummary", () => {
  it("states exactly what the board observed, through the chip's own presentation", () => {
    fc.assert(fc.property(pullRequest, (pr) => {
      const summary = factoryPrSummary(pr)!;
      const identity = parseFactoryPrUrl(pr.url)!;
      expect(buildPullRequestStatusKey(summary)).toBe(buildPullRequestStatusKey({ ...identity, url: pr.url }));
      expect(summary.url).toBe(pr.url);
      expect(isPrStatusUnknown(summary)).toBe(false);
      expect(summary.lifecycleState).toBe(pr.lifecycle);
      expect(summary.reviewState).toBe(pr.draft ? "draft" : "ready_for_review");
      expect(summary.checkState).toBe(pr.activity?.checks ? LIST_CHECKS[pr.activity.checks] : "unknown");
      expect(summary.state).toBe(summary.checkState);
      expect(summary.mergeState).toBe(pr.localState?.mergeable);
      expect(summary.mergeQueue?.state).toBe(pr.localState?.mergeQueueState);
      expect(summary.headSha).toBe(pr.revision?.headOid);
      expect(summary.additions).toBe(pr.activity?.size?.additions);

      // The chip's dot, draft bar and conflict mark follow the same facts.
      const presentation = resolvePrChipPresentation(summary);
      const open = pr.lifecycle === "open";
      expect(presentation.chipState).toBe(open ? summary.checkState : pr.lifecycle);
      expect(presentation.isDraft).toBe(open && pr.draft);
      expect(presentation.isConflicting).toBe(open && pr.localState?.mergeable === "conflicting");
      const label = prStatusLabel(summary);
      expect(label).not.toBe("status unknown");
      if (pr.lifecycle === "merged") expect(label).toBe("merged");
      if (pr.lifecycle === "closed") expect(label).toBe("closed without merge");
      if (!open) expect(resolvePrChipQueueBadge(summary)).toBeUndefined();
    }));
  });

  it("lets evidence for the current head outrank the list's check rollup, and only for its own PR", () => {
    fc.assert(fc.property(pullRequest, evidenceCi, oid, fc.boolean(), (pr, ci, head, samePr) => {
      const other = { ...pr, number: pr.number + 1 };
      const evidence = evidenceFor(samePr ? pr : other, ci, head);
      const summary = factoryPrSummary(pr, evidence)!;
      if (samePr) {
        expect(summary.checkState).toBe(EVIDENCE_CI[ci]);
        expect(summary.headSha).toBe(head);
      } else {
        expect(summary.checkState).toBe(pr.activity?.checks ? LIST_CHECKS[pr.activity.checks] : "unknown");
        expect(summary.headSha).toBe(pr.revision?.headOid);
      }
    }));
  });

  it("keys every board PR once by normalized URL, so trailing slashes and case agree", () => {
    fc.assert(fc.property(fc.uniqueArray(pullRequest, { selector: (pr) => pr.url.toLowerCase(), maxLength: 12 }), (prs) => {
      const summaries = factoryPrSummaries(prs.map((pr) => ({ pr })));
      expect(summaries.size).toBe(prs.length);
      for (const pr of prs) {
        expect(summaries.get(`${pr.url}/`.replace(/\/+$/, "").toLowerCase())?.number).toBe(pr.number);
      }
    }));
  });

  it("refuses a URL it cannot name, so the surface keeps its plain number", () => {
    const pr: FactoryProjectPullRequest = {
      number: 3, title: "x", url: "not a url", lifecycle: "open", draft: false, firstParty: true,
    };
    expect(factoryPrSummary(pr)).toBeUndefined();
    expect(factoryPrSummaryFromUrl("https://github.com/acme/aster/issues/3")).toBeUndefined();
  });

  it("says status unknown for a PR known only by URL", () => {
    const summary = factoryPrSummaryFromUrl("https://github.com/acme/aster/pull/12?tab=files", "Fix it")!;
    expect(summary).toMatchObject({ provider: "github.com", org: "acme", repo: "aster", number: 12, title: "Fix it" });
    expect(isPrStatusUnknown(summary)).toBe(true);
    expect(prStatusLabel(summary)).toBe("status unknown");
  });
});

const checkRun = fc.record({
  name: fc.constantFrom("build", "test", "lint", "e2e"),
  status: fc.constantFrom("queued", "in_progress", "completed"),
  conclusion: fc.option(fc.constantFrom(
    "success", "failure", "neutral", "cancelled", "skipped", "timed_out", "action_required",
  ), { nil: undefined }),
}) as fc.Arbitrary<FactoryDeliveryLoopCheckRun>;

const FAILED = new Set(["failure", "cancelled", "timed_out", "action_required"]);

describe("deliveryLoopPrSummary", () => {
  it("reads the loop's check runs the way GitHub's rollup does", () => {
    fc.assert(fc.property(
      fc.array(checkRun, { maxLength: 8 }),
      fc.constantFrom("open", "closed", "merged") as fc.Arbitrary<FactoryDeliveryLoopPullRequest["state"]>,
      fc.constantFrom("clean", "dirty", "conflicting", "blocked", "unknown") as fc.Arbitrary<FactoryDeliveryLoopPullRequest["mergeableState"]>,
      (checks, state, mergeableState) => {
        const pr: FactoryDeliveryLoopPullRequest = {
          number: 428, url: "https://github.com/northwind-labs/Aster/pull/428", title: "Bound export jobs",
          state, headBranch: "export-timeouts", headOid: "a".repeat(40), mergeableState,
          autoMergeArmed: false, checks, reviews: [], reviewThreads: [],
        };
        const summary = deliveryLoopPrSummary(pr)!;
        const failed = checks.some((check) => check.status === "completed" && FAILED.has(check.conclusion ?? ""));
        const running = checks.some((check) => check.status !== "completed");
        const expected = failed ? "failing" : running ? "pending" : checks.length ? "passing" : "unknown";
        expect(summary.checkState).toBe(expected);
        expect(summary.checksStillRunning === true).toBe(failed && running);
        expect(summary.lifecycleState).toBe(state);
        expect(summary.mergeState).toBe(
          mergeableState === "dirty" || mergeableState === "conflicting" ? "conflicting"
            : mergeableState === "clean" ? "mergeable" : "unknown",
        );
        expect(summary.headRefName).toBe("export-timeouts");
      },
    ));
  });
});
