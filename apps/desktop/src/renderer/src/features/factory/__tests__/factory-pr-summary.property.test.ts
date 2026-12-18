import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { buildPullRequestStatusKey } from "@pwragent/shared/contracts/navigation";
import type { FactoryDeliveryLoopCheckRun, FactoryDeliveryLoopPullRequest } from "@pwragent/shared/factory-delivery-loop";
import type { FactoryEvidenceSnapshot, FactoryProjectPullRequest } from "@pwragent/shared/factory-projection";
import { isPrStatusUnknown } from "@pwragent/shared/pull-request-rollup";
import { prStatusLabel, resolvePrChipPresentation, resolvePrChipQueueBadge } from "../../pr-status/pr-chip-state";
import {
  deliveryLoopPrSummary,
  factoryPrKey,
  factoryPrSummaries,
  factoryPrSummary,
  factoryPrSummaryFromUrl,
  mergeFactoryPrSummary,
  parseFactoryPrUrl,
  sameFactoryPrSummary,
} from "../factory-pr-summary";
import { FactoryPrStatusStore } from "../factory-pr-status-store";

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
const activityMergeable = fc.option(
  fc.constantFrom("clean", "mergeable", "conflicting", "blocked", "unknown"),
  { nil: undefined },
) as fc.Arbitrary<NonNullable<FactoryProjectPullRequest["activity"]>["mergeable"]>;
const mergeable = fc.option(fc.constantFrom("mergeable", "conflicting", "unknown"), { nil: undefined }) as
  fc.Arbitrary<NonNullable<FactoryProjectPullRequest["localState"]>["mergeable"]>;
const queue = fc.option(fc.constantFrom("queued", "group_checks_running", "merging", "unmergeable", "removed"), { nil: undefined }) as
  fc.Arbitrary<NonNullable<FactoryProjectPullRequest["localState"]>["mergeQueueState"]>;
const evidenceCi = fc.constantFrom("passed", "failed", "pending", "inconclusive", "absent", "conflict") as
  fc.Arbitrary<FactoryEvidenceSnapshot["ci"]>;
const oid = fc.stringMatching(/^[0-9a-f]{40}$/);

const pullRequest = fc.record({
  owner, repo, number: fc.integer({ min: 1, max: 99_999 }), lifecycle, draft: fc.boolean(),
  checks: listChecks, activityMergeable, mergeable, queue,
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
  activity: {
    ...(spec.checks ? { checks: spec.checks } : {}),
    ...(spec.activityMergeable ? { mergeable: spec.activityMergeable } : {}),
    ...(spec.size ? { size: spec.size } : {}),
  },
  ...(spec.mergeable || spec.queue ? {
    localState: {
      threads: [], agentRunning: false, snoozed: false, settled: false,
      ...(spec.mergeable ? { mergeable: spec.mergeable } : {}),
      ...(spec.queue ? { mergeQueueState: spec.queue } : {}),
    },
  } : {}),
}));

// Oracles, written from the projection's contract rather than the adapter.
const LIST_CHECKS = { passed: "passing", failed: "failing", pending: "pending", absent: "unknown" } as const;
const EVIDENCE_CI = {
  passed: "passing", failed: "failing", pending: "pending",
  inconclusive: "unknown", absent: "unknown", conflict: "unknown",
} as const;

function expectedMergeState(pr: FactoryProjectPullRequest): "mergeable" | "conflicting" | "unknown" | undefined {
  if (pr.lifecycle !== "open") return undefined;
  const local = pr.localState?.mergeable;
  if (local === "conflicting" || local === "mergeable") return local;
  const inv = pr.activity?.mergeable;
  if (inv === "conflicting") return "conflicting";
  if (inv === "clean" || inv === "mergeable") return "mergeable";
  if (local === "unknown" || inv === "unknown" || inv === "blocked") return "unknown";
  return undefined;
}

function evidenceFor(
  pr: FactoryProjectPullRequest,
  ci: FactoryEvidenceSnapshot["ci"],
  head: string,
  overrides: Partial<FactoryEvidenceSnapshot> = {},
): FactoryEvidenceSnapshot {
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
    ...overrides,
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
      expect(summary.mergeState).toBe(expectedMergeState(pr));
      expect(summary.mergeQueue?.state).toBe(pr.localState?.mergeQueueState);
      expect(summary.headSha).toBe(pr.revision?.headOid);
      expect(summary.additions).toBe(pr.activity?.size?.additions);

      // The chip's dot, draft bar and conflict mark follow the same facts.
      const presentation = resolvePrChipPresentation(summary);
      const open = pr.lifecycle === "open";
      expect(presentation.chipState).toBe(open ? summary.checkState : pr.lifecycle);
      expect(presentation.isDraft).toBe(open && pr.draft);
      expect(presentation.isConflicting).toBe(open && expectedMergeState(pr) === "conflicting");
      const label = prStatusLabel(summary);
      expect(label).not.toBe("status unknown");
      if (pr.lifecycle === "merged") expect(label).toBe("merged");
      if (pr.lifecycle === "closed") expect(label).toBe("closed without merge");
      if (!open) expect(resolvePrChipQueueBadge(summary)).toBeUndefined();
    }));
  });

  it("never drops a passing rollup to status unknown when readPrDetail returns inconclusive evidence without required checks", () => {
    const head = "694b67e".padEnd(40, "0");
    const base = "1".repeat(40);
    const pr: FactoryProjectPullRequest = {
      number: 4480,
      title: "feat(desktop): retain operator alert history",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/4480",
      lifecycle: "open",
      draft: true,
      firstParty: true,
      revision: { headOid: head, baseOid: base },
      activity: {
        checks: "passed",
        mergeable: "conflicting",
        size: { additions: 990, deletions: 40, files: 28 },
      },
    };
    const evidence = evidenceFor(pr, "inconclusive", head, {
      revision: { headOid: head, baseOid: base },
      receipts: [{ kind: "test", name: "Test", source: "github", status: "current", required: false, headOid: head }],
    });
    const beforeOpen = factoryPrSummary(pr)!;
    const afterOpen = factoryPrSummary(pr, evidence)!;
    expect(beforeOpen.checkState).toBe("passing");
    expect(afterOpen.checkState).toBe("passing");
    expect(afterOpen.mergeState).toBe("conflicting");
    expect(prStatusLabel(afterOpen)).toBe("draft · merge conflict · checks passing");
  });

  it("preserves GitHub check rollup for fork PRs (outside_scope) and missing-revision PRs when evidence is unusable", () => {
    const head = "a".repeat(40);
    const forkPr: FactoryProjectPullRequest = {
      number: 5100,
      title: "External contribution",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/5100",
      lifecycle: "open",
      draft: false,
      firstParty: false,
      activity: { checks: "passed", mergeable: "clean" },
    };
    const evidence = evidenceFor(forkPr, "absent", head, {
      revision: undefined,
      revisionState: "outside_scope",
    });
    const summary = factoryPrSummary(forkPr, evidence)!;
    expect(summary.checkState).toBe("passing");
    expect(summary.mergeState).toBe("mergeable");
  });

  it("ignores stale evidence whose head SHA lags behind the PR's current revision", () => {
    const oldHead = "a".repeat(40);
    const newHead = "b".repeat(40);
    const base = "c".repeat(40);
    const pr: FactoryProjectPullRequest = {
      number: 4481,
      title: "New head passing",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/4481",
      lifecycle: "open",
      draft: false,
      firstParty: true,
      revision: { headOid: newHead, baseOid: base },
      activity: { checks: "passed" },
    };
    const staleEvidence = evidenceFor(pr, "failed", oldHead, {
      revision: { headOid: oldHead, baseOid: base },
    });
    const summary = factoryPrSummary(pr, staleEvidence)!;
    expect(summary.checkState).toBe("passing");
    expect(summary.headSha).toBe(newHead);
  });

  it("lets current-head evidence outrank the list's check rollup without erasing an unguarded passing rollup", () => {
    fc.assert(fc.property(
      pullRequest,
      evidenceCi,
      oid,
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      (pr, ci, otherHead, samePr, sameHead, hasRequiredCheck) => {
        const other = { ...pr, number: pr.number + 1 };
        const head = sameHead && pr.revision ? pr.revision.headOid : otherHead;
        const receipts = hasRequiredCheck
          ? [{ kind: "test" as const, name: "ci", source: "github" as const, status: "absent" as const, required: true, headOid: head }]
          : [];
        const evidence = evidenceFor(samePr ? pr : other, ci, head, { receipts });
        const summary = factoryPrSummary(pr, evidence)!;
        const headMatches = !pr.revision?.headOid || pr.revision.headOid === head;
        const listCheck = pr.activity?.checks ? LIST_CHECKS[pr.activity.checks] : "unknown";
        if (samePr && headMatches) {
          const expected = ci === "inconclusive" && !hasRequiredCheck && pr.activity?.checks === "passed" && Boolean(pr.revision?.headOid === head)
            ? "passing"
            : EVIDENCE_CI[ci];
          expect(summary.checkState).toBe(expected);
          expect(summary.headSha).toBe(head);
        } else {
          expect(summary.checkState).toBe(listCheck);
          expect(summary.headSha).toBe(pr.revision?.headOid);
        }
      },
    ));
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

describe("FactoryPrStatusStore model", () => {
  type StoreStep =
    | { kind: "board"; prIndex: number; check: "passing" | "failing" | "pending"; merge: "mergeable" | "conflicting"; lifecycle: "open" | "closed" | "merged"; head: "h1" | "h2"; dt: number }
    | { kind: "live"; prIndex: number; check: "passing" | "failing" | "pending"; merge: "mergeable" | "conflicting"; lifecycle: "open" | "closed" | "merged"; head: "h1" | "h2"; dt: number; withMeta: boolean }
    | { kind: "unrelatedLive"; id: number; dt: number }
    | { kind: "removeBoard"; prIndex: number };

  const storeStep: fc.Arbitrary<StoreStep> = fc.oneof(
    fc.record({
      kind: fc.constant("board" as const),
      prIndex: fc.integer({ min: 0, max: 3 }),
      check: fc.constantFrom("passing" as const, "failing" as const, "pending" as const),
      merge: fc.constantFrom("mergeable" as const, "conflicting" as const),
      lifecycle: fc.constantFrom("open" as const, "closed" as const, "merged" as const),
      head: fc.constantFrom("h1" as const, "h2" as const),
      dt: fc.integer({ min: -2, max: 5 }),
    }),
    fc.record({
      kind: fc.constant("live" as const),
      prIndex: fc.integer({ min: 0, max: 3 }),
      check: fc.constantFrom("passing" as const, "failing" as const, "pending" as const),
      merge: fc.constantFrom("mergeable" as const, "conflicting" as const),
      lifecycle: fc.constantFrom("open" as const, "closed" as const, "merged" as const),
      head: fc.constantFrom("h1" as const, "h2" as const),
      dt: fc.integer({ min: -2, max: 5 }),
      withMeta: fc.boolean(),
    }),
    fc.record({
      kind: fc.constant("unrelatedLive" as const),
      id: fc.integer({ min: 1000, max: 1050 }),
      dt: fc.integer({ min: 0, max: 3 }),
    }),
    fc.record({
      kind: fc.constant("removeBoard" as const),
      prIndex: fc.integer({ min: 0, max: 3 }),
    }),
  );

  function makePr(
    number: number,
    spec: { check: "passing" | "failing" | "pending"; merge: "mergeable" | "conflicting"; lifecycle: "open" | "closed" | "merged"; head: "h1" | "h2"; withMeta?: boolean },
  ) {
    const headSha = spec.head === "h1" ? "1".repeat(40) : "2".repeat(40);
    return {
      provider: "github.com",
      org: "pwrdrvr",
      repo: "PwrAgent",
      number,
      url: `https://github.com/pwrdrvr/PwrAgent/pull/${number}`,
      title: `PR #${number}`,
      state: spec.check,
      checkState: spec.check,
      lifecycleState: spec.lifecycle,
      reviewState: "draft" as const,
      ...(spec.lifecycle === "open" ? { mergeState: spec.merge } : {}),
      headSha,
      ...(spec.withMeta ? { headRefName: `feat/pr-${number}`, commitCount: 5, createdAt: 100 } : {}),
    };
  }

  function replayStore(steps: readonly StoreStep[]) {
    const store = new FactoryPrStatusStore();
    const keys = [0, 1, 2, 3].map((i) => factoryPrKey(`https://github.com/pwrdrvr/PwrAgent/pull/${4480 + i}`)!);
    const counts = [0, 0, 0, 0];
    const unsubs = keys.map((key, i) => store.subscribe(key, () => { counts[i]! += 1; }));

    // Independent reference model per PR.
    const boardModel = new Map<string, { summary: ReturnType<typeof makePr>; observedAt: number }>();
    const liveModel = new Map<string, { pr: ReturnType<typeof makePr>; observedAt: number }>();
    let now = 1000;

    try {
      for (const step of steps) {
        if ("dt" in step) {
          now = Math.max(1, now + step.dt);
        }
        const beforeCounts = [...counts];
        const beforeRefs = keys.map((k) => store.getSnapshot(k));
        const beforeSurfaces = keys.map((k) => store.getSurfaceState(k));

        if (step.kind === "unrelatedLive") {
          store.observeLiveStatuses([makePr(step.id, { check: "passing", merge: "mergeable", lifecycle: "open", head: "h1" })], now);
          // Unrelated PR updates must notify 0 tracked chips.
          expect(counts).toEqual(beforeCounts);
          continue;
        }

        const key = keys[step.prIndex]!;
        if (step.kind === "board") {
          const summary = makePr(4480 + step.prIndex, step);
          boardModel.set(key, { summary, observedAt: now });
          const nextEntries = new Map([...boardModel].map(([k, v]) => [k, v.summary]));
          const nextObserved = new Map([...boardModel].map(([k, v]) => [k, v.observedAt]));
          store.updateBoard(nextEntries, 0, nextObserved);
        } else if (step.kind === "removeBoard") {
          boardModel.delete(key);
          const nextEntries = new Map([...boardModel].map(([k, v]) => [k, v.summary]));
          const nextObserved = new Map([...boardModel].map(([k, v]) => [k, v.observedAt]));
          store.updateBoard(nextEntries, 0, nextObserved);
        } else {
          const pr = makePr(4480 + step.prIndex, step);
          const prevLive = liveModel.get(key);
          const isMerged = (p: ReturnType<typeof makePr>) => p.lifecycleState === "merged";
          const skip = prevLive
            && ((isMerged(prevLive.pr) && !isMerged(pr))
              || (prevLive.observedAt > now && (!isMerged(pr) || isMerged(prevLive.pr))));
          if (!skip) {
            liveModel.set(key, { pr, observedAt: sameFactoryPrSummary(prevLive?.pr, pr) ? Math.max(prevLive?.observedAt ?? 0, now) : now });
          }
          store.observeLiveStatuses([pr], now);
        }

        // Check every tracked PR against the independent oracle.
        for (let i = 0; i < keys.length; i += 1) {
          const k = keys[i]!;
          const b = boardModel.get(k);
          const l = liveModel.get(k);
          const expected = b && l
            ? mergeFactoryPrSummary(b.summary, l.pr, { baseObservedAt: b.observedAt, liveObservedAt: l.observedAt })
            : b?.summary ?? l?.pr;
          const actual = store.getSnapshot(k);
          const afterSurface = store.getSurfaceState(k);
          expect(sameFactoryPrSummary(actual, expected)).toBe(true);
          if (i !== step.prIndex) {
            // Updating one PR must NEVER notify unrelated PRs or replace their object reference.
            expect(counts[i]).toBe(beforeCounts[i]);
            expect(actual).toBe(beforeRefs[i]);
          } else if (sameFactoryPrSummary(beforeRefs[i], expected) && beforeSurfaces[i] === afterSurface) {
            // Identical content and unchanged live/board precedence must keep referential identity and emit 0 notifications.
            expect(counts[i]).toBe(beforeCounts[i]);
            expect(actual).toBe(beforeRefs[i]);
          }
        }
      }
    } finally {
      for (const unsub of unsubs) unsub();
    }
  }

  // Pinned regression: a same-content live event whose timestamp advances past a newer board read must still re-notify.
  it("re-notifies when a repeated live status advances past an intermediate board observation", () => {
    replayStore([
      { kind: "live", prIndex: 0, check: "failing", merge: "conflicting", lifecycle: "open", head: "h1", dt: 0, withMeta: true },
      { kind: "board", prIndex: 0, check: "passing", merge: "mergeable", lifecycle: "open", head: "h1", dt: 2 },
      { kind: "live", prIndex: 0, check: "failing", merge: "conflicting", lifecycle: "open", head: "h1", dt: 2, withMeta: true },
    ]);
  });

  // Pinned regression: closed PRs can reopen, while stale closed observations never overwrite merged.
  it("allows reopening closed PRs and prevents stale closed observations from overwriting merged", () => {
    replayStore([
      { kind: "live", prIndex: 0, check: "passing", merge: "mergeable", lifecycle: "closed", head: "h1", dt: 0, withMeta: true },
      { kind: "live", prIndex: 0, check: "passing", merge: "mergeable", lifecycle: "open", head: "h1", dt: 2, withMeta: true },
      { kind: "board", prIndex: 1, check: "passing", merge: "mergeable", lifecycle: "merged", head: "h1", dt: 2 },
      { kind: "live", prIndex: 1, check: "failing", merge: "conflicting", lifecycle: "closed", head: "h1", dt: -1, withMeta: false },
    ]);
    const store = new FactoryPrStatusStore();
    const key = factoryPrKey("https://github.com/pwrdrvr/PwrAgent/pull/4480")!;
    store.observeLiveStatuses([makePr(4480, { check: "passing", merge: "mergeable", lifecycle: "merged", head: "h1" })], 2000);
    store.observeLiveStatuses([makePr(4480, { check: "failing", merge: "conflicting", lifecycle: "closed", head: "h1" })], 1000);
    expect(store.getSnapshot(key)?.lifecycleState).toBe("merged");
  });

  // Pinned regression: clearing mergeQueue/labels or reopening a closed PR must not resurrect stale fields.
  it("does not resurrect cleared mergeQueue, labels, or closedAt/mergedAt from older summaries", () => {
    const base = {
      ...makePr(4480, { check: "passing", merge: "mergeable", lifecycle: "open", head: "h1", withMeta: true }),
      mergeQueue: { kind: "merge_queue" as const, state: "queued" as const, position: 2 },
      labels: ["hands-off"],
    };
    const fresherClearedLive = {
      ...makePr(4480, { check: "passing", merge: "mergeable", lifecycle: "open", head: "h1", withMeta: false }),
      labels: [] as string[],
    };
    const reconciled = mergeFactoryPrSummary(base, fresherClearedLive, { baseObservedAt: 1000, liveObservedAt: 2000 });
    expect(reconciled.mergeQueue).toBeUndefined();
    expect(reconciled.labels).toEqual([]);
    expect(reconciled.headRefName).toBe("feat/pr-4480");
    expect(reconciled.commitCount).toBe(5);

    const closedOlder = {
      ...makePr(4480, { check: "passing", merge: "mergeable", lifecycle: "closed", head: "h1" }),
      closedAt: 1500,
    };
    const reopenedFresher = makePr(4480, { check: "passing", merge: "mergeable", lifecycle: "open", head: "h1" });
    const reopened = mergeFactoryPrSummary(closedOlder, reopenedFresher, { baseObservedAt: 1000, liveObservedAt: 2000 });
    expect(reopened.lifecycleState).toBe("open");
    expect(reopened.closedAt).toBeUndefined();
    expect(reopened.mergedAt).toBeUndefined();
  });

  // Pinned regression: evicting live LRU entries cleans up snapshots/surfaceStates without leaking.
  it("recomputes and removes snapshots when live entries are evicted past the 512-entry LRU bound", () => {
    const store = new FactoryPrStatusStore();
    const boardKey = factoryPrKey("https://github.com/pwrdrvr/PwrAgent/pull/1")!;
    const boardSummary = makePr(1, { check: "passing", merge: "mergeable", lifecycle: "open", head: "h1" });
    store.updateBoard(new Map([[boardKey, boardSummary]]), 1000);
    // Live push overrides board #1, and off-board #2 enters live cache next.
    store.observeLiveStatuses([
      makePr(1, { check: "failing", merge: "conflicting", lifecycle: "open", head: "h1" }),
      makePr(2, { check: "failing", merge: "conflicting", lifecycle: "open", head: "h1" }),
    ], 2000);
    const evictedOffboardKey = factoryPrKey("https://github.com/pwrdrvr/PwrAgent/pull/2")!;
    expect(store.getSnapshot(boardKey)?.checkState).toBe("failing");
    expect(store.getSnapshot(evictedOffboardKey)?.checkState).toBe("failing");

    // Push 512 more distinct live PRs so both #1 and #2 are evicted from the 512-entry LRU.
    const batch = Array.from({ length: 512 }, (_, index) =>
      makePr(100 + index, { check: "passing", merge: "mergeable", lifecycle: "open", head: "h1" }),
    );
    store.observeLiveStatuses(batch, 3000);

    // Board #1 falls back cleanly to its board summary; off-board #2 is deleted from snapshots.
    expect(store.getSnapshot(boardKey)).toBe(boardSummary);
    expect(store.getSurfaceState(boardKey)).toBeUndefined();
    expect(store.getSnapshot(evictedOffboardKey)).toBeUndefined();
    expect(store.getSurfaceState(evictedOffboardKey)).toBeUndefined();
  });

  // Pinned regression: independent non-board surfaces (e.g. Delivery Loop) are not overwritten by older live entries.
  it("respects explicit surfaceObservedAt and preserves off-board surface summaries over non-merged live entries", () => {
    const store = new FactoryPrStatusStore();
    const key = factoryPrKey("https://github.com/pwrdrvr/PwrAgent/pull/4480")!;
    const staleLive = makePr(4480, { check: "failing", merge: "conflicting", lifecycle: "open", head: "h1", withMeta: true });
    store.observeLiveStatuses([staleLive], 2000);

    // Off-board delivery-loop read with no timestamp: stale non-merged live must not overwrite it.
    const loopPr = makePr(4480, { check: "passing", merge: "mergeable", lifecycle: "open", head: "h2" });
    const offboardResolved = store.resolveSurfaceSummary(key, loopPr);
    expect(offboardResolved.checkState).toBe("passing");
    expect(offboardResolved.headSha).toBe(loopPr.headSha);

    // On-board PR with an older board timestamp (1000 < 2000), but an independent Delivery Loop read at 3000.
    store.updateBoard(new Map([[key, makePr(4480, { check: "pending", merge: "mergeable", lifecycle: "open", head: "h1" })]]), 1000);
    const freshLoopResolved = store.resolveSurfaceSummary(key, loopPr, 3000);
    expect(freshLoopResolved.checkState).toBe("passing");
    expect(freshLoopResolved.headSha).toBe(loopPr.headSha);

    // Irreversible merged live status still overrides even an off-board surface summary.
    const mergedLive = makePr(4480, { check: "passing", merge: "mergeable", lifecycle: "merged", head: "h2" });
    store.observeLiveStatuses([mergedLive], 2500);
    expect(store.resolveSurfaceSummary(key, loopPr, 3000).lifecycleState).toBe("merged");
  });

  it("never reopens a merged PR and keeps O(1) notifications across arbitrary board/live interleavings", () => {
    fc.assert(
      fc.property(fc.array(storeStep, { minLength: 1, maxLength: 24, size: "max" }), replayStore),
      { numRuns: Number(process.env.MBT_RUNS ?? 20) },
    );
  });
});
