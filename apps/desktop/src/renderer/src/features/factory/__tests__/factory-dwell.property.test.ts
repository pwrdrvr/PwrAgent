import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FactoryRow } from "../factory-board";
import {
  buildDwellSegments,
  classifyTimelineGroup,
  collectActiveAgents,
  computeCiJobEstimate,
  createCiDurationTracker,
  currentRowDwellBucket,
  FACTORY_DWELL_BUCKETS,
  FACTORY_TIMELINE_GROUPS,
  FACTORY_TIMELINE_SPAN_HOURS,
  MIN_CI_ESTIMATE_RUNS,
  projectFactoryTimeline,
  recordObservedCiDurations,
  recordObservedDwellTransitions,
  sumDwellTotals,
  type FactoryDwellBucket,
  type FactoryDwellTransition,
} from "../factory-dwell";

const BUCKET_KEYS: readonly FactoryDwellBucket[] = FACTORY_DWELL_BUCKETS.map((b) => b.key);
const BUCKET_SET = new Set<string>(BUCKET_KEYS);
const GROUP_SET = new Set<string>(FACTORY_TIMELINE_GROUPS.map((g) => g.key));
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const ANCHOR_MS = 1_790_000_000_000;
const WINDOW_START_MS = ANCHOR_MS - FACTORY_TIMELINE_SPAN_HOURS * HOUR_MS;

const bucketArb: fc.Arbitrary<FactoryDwellBucket> = fc.constantFrom(...BUCKET_KEYS);

const transitionArb: fc.Arbitrary<FactoryDwellTransition> = fc.record({
  atMs: fc.integer({
    min: WINDOW_START_MS - 12 * HOUR_MS,
    max: ANCHOR_MS + 4 * HOUR_MS,
  }),
  bucket: bucketArb,
});

function syntheticRow(index: number, overrides: Partial<FactoryRow> = {}): FactoryRow {
  const number = 100 + index;
  const checksOptions = ["passed", "pending", "failed", undefined] as const;
  const checks = checksOptions[index % checksOptions.length];
  const draft = index % 11 === 0;
  const merged = index % 13 === 0 && !draft;
  const agentRunning = index % 5 === 0 && !merged;
  const remote = index % 3 === 0;
  return {
    key: `github:R_scale:${number}`,
    title: `Synthetic PR #${number}`,
    context: `#${number} · Pull request`,
    lane: checks === "failed" ? "Needs you" : agentRunning ? "Agents working" : "Waiting",
    reason: checks === "failed" ? "Checks failed" : "Observed",
    pr: {
      number,
      title: `Synthetic PR #${number}`,
      url: `https://github.com/northwind-labs/Aster-Factory-Fixture/pull/${number}`,
      lifecycle: merged ? "merged" : "open",
      draft,
      firstParty: true,
      revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
      activity: {
        author: "mira",
        updatedAt: ANCHOR_MS - ((index % 20) + 1) * 30 * 60_000,
        checks,
        review: checks === "passed" ? "approved" : "review_required",
      },
      localState: {
        threads: agentRunning
          ? [{
              threadRef: `pwragent://thread/scale-${number}?backend=codex${remote ? "&instanceId=peer-studio" : ""}`,
              running: true,
              snoozed: false,
              settled: false,
              title: `Work on PR #${number}`,
              harnessLabel: "Codex · gpt-5.5-codex",
              ...(remote ? { instanceId: "peer-studio", instanceLabel: "Mac Studio", peerStatus: "connected" as const } : {}),
            }]
          : [],
        agentRunning,
        snoozed: false,
        settled: false,
        mergeable: checks === "passed" ? "mergeable" : "unknown",
      },
    },
    ...overrides,
  };
}

describe("factory-dwell property invariants", () => {
  it("produces non-overlapping, strictly ordered, window-clamped segments where every interval maps to exactly one bucket", () => {
    fc.assert(
      fc.property(
        fc.array(transitionArb, { minLength: 0, maxLength: 30, size: "max" }),
        fc.option(fc.integer({ min: WINDOW_START_MS, max: ANCHOR_MS }), { nil: undefined }),
        (transitions, endMs) => {
          const segments = buildDwellSegments(transitions, {
            windowStartMs: WINDOW_START_MS,
            windowEndMs: ANCHOR_MS,
            endMs,
          });
          const effectiveEndMs = endMs ?? ANCHOR_MS;

          for (let i = 0; i < segments.length; i += 1) {
            const seg = segments[i]!;
            // Every segment maps to exactly one valid dwell bucket.
            expect(BUCKET_SET.has(seg.bucket)).toBe(true);
            // Strictly positive duration inside window bounds.
            expect(seg.startMs).toBeGreaterThanOrEqual(WINDOW_START_MS);
            expect(seg.endMs).toBeLessThanOrEqual(effectiveEndMs);
            expect(seg.endMs).toBeGreaterThan(seg.startMs);
            // Relative hour coordinates stay within [-SPAN, 0].
            expect(seg.startHours).toBeGreaterThanOrEqual(-FACTORY_TIMELINE_SPAN_HOURS - 1e-9);
            expect(seg.startHours + seg.durationHours).toBeLessThanOrEqual(1e-9);
            expect(seg.durationHours).toBeCloseTo((seg.endMs - seg.startMs) / HOUR_MS, 10);

            if (i > 0) {
              const prev = segments[i - 1]!;
              // Segments never overlap and are strictly ordered.
              expect(prev.endMs).toBeLessThanOrEqual(seg.startMs);
              // Adjacent contiguous segments never repeat the same bucket.
              if (prev.endMs === seg.startMs) {
                expect(prev.bucket).not.toBe(seg.bucket);
              }
            }
          }

          // Conservation: total covered duration equals effectiveEndMs - first clamped transition.
          const inRangeStarts = transitions
            .map((t) => t.atMs)
            .filter((at) => at < effectiveEndMs);
          if (inRangeStarts.length === 0) {
            expect(segments).toEqual([]);
          } else {
            const earliestClamped = Math.max(WINDOW_START_MS, Math.min(...inRangeStarts));
            const sumMs = segments.reduce((acc, s) => acc + (s.endMs - s.startMs), 0);
            expect(sumMs).toBe(effectiveEndMs - earliestClamped);
          }
        },
      ),
    );
  });

  it("bucket totals equal the exact sum of segment durations across all PRs", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.array(transitionArb, { minLength: 0, maxLength: 16 }),
          { minLength: 0, maxLength: 20 },
        ),
        (perPrTransitions) => {
          const segmentLists = perPrTransitions.map((transitions) =>
            buildDwellSegments(transitions, {
              windowStartMs: WINDOW_START_MS,
              windowEndMs: ANCHOR_MS,
            }),
          );
          const totals = sumDwellTotals(segmentLists);

          const expectedByBucket: Record<FactoryDwellBucket, number> = {
            blocked: 0,
            you: 0,
            review: 0,
            ci: 0,
            agent: 0,
          };
          for (const list of segmentLists) {
            for (const seg of list) {
              expectedByBucket[seg.bucket] += seg.endMs - seg.startMs;
            }
          }

          for (const key of BUCKET_KEYS) {
            expect(totals.byBucketMs[key]).toBe(expectedByBucket[key]);
            expect(totals.byBucketHours[key]).toBeCloseTo(expectedByBucket[key] / HOUR_MS, 10);
          }
          const expectedSumMs = Object.values(expectedByBucket).reduce((a, b) => a + b, 0);
          expect(totals.totalMs).toBe(expectedSumMs);
          expect(totals.totalHours).toBeCloseTo(expectedSumMs / HOUR_MS, 10);
          expect(totals.waitingMs).toBe(
            expectedByBucket.blocked + expectedByBucket.you + expectedByBucket.review,
          );
          expect(totals.waitingPercent).toBeGreaterThanOrEqual(0);
          expect(totals.waitingPercent).toBeLessThanOrEqual(100);
        },
      ),
    );
  });

  it("never emits a CI estimate with fewer than 5 past runs and always labels >=5-run estimates as est.", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1_000, max: 3_600_000 }), { minLength: 0, maxLength: 25, size: "max" }),
        fc.integer({ min: 0, max: 3_600_000 }),
        (samples, elapsedMs) => {
          const estimate = computeCiJobEstimate("desktop-e2e (macos-26)", elapsedMs, samples);
          if (samples.length < MIN_CI_ESTIMATE_RUNS) {
            expect(estimate).toBeUndefined();
          } else {
            expect(estimate).toBeDefined();
            expect(estimate!.sampleCount).toBe(samples.length);
            expect(estimate!.label).toContain("est.");
            expect(estimate!.tooltip).toContain("median");
            expect(estimate!.tooltip).toContain(`${samples.length} runs`);
            expect(estimate!.etaMs).toBeGreaterThanOrEqual(0);
          }
        },
      ),
    );
  });

  it("handles duplicate timestamps by letting the later transition win without zero-length overlaps", () => {
    const t = ANCHOR_MS - 2 * HOUR_MS;
    const segments = buildDwellSegments(
      [
        { atMs: t, bucket: "agent" },
        { atMs: t, bucket: "ci" },
        { atMs: ANCHOR_MS - HOUR_MS, bucket: "you" },
      ],
      { windowStartMs: WINDOW_START_MS, windowEndMs: ANCHOR_MS },
    );
    expect(segments).toHaveLength(2);
    expect(segments[0]!.bucket).toBe("ci");
    expect(segments[0]!.durationHours).toBe(1);
    expect(segments[1]!.bucket).toBe("you");
    expect(segments[1]!.durationHours).toBe(1);
  });

  it("records observed transitions in memory with bounded length and linear work across PR counts", () => {
    const history = new Map<string, FactoryDwellTransition[]>();
    const tracker = createCiDurationTracker();

    for (const count of [25, 50, 100, 200]) {
      const rows = Array.from({ length: count }, (_, i) => syntheticRow(i));
      recordObservedDwellTransitions(history, rows, ANCHOR_MS);
      recordObservedCiDurations(tracker, rows, ANCHOR_MS);
      const projection = projectFactoryTimeline({
        rows,
        anchorNowMs: ANCHOR_MS,
        observedTransitionsByKey: history,
        ciTracker: tracker,
        localMachineLabel: "MacBook Pro",
      });

      // Every input row lands in exactly one valid group.
      const totalGroupedRows = projection.groups.reduce((sum, g) => sum + g.rows.length, 0);
      expect(totalGroupedRows).toBe(count);
      for (const group of projection.groups) {
        expect(GROUP_SET.has(group.key)).toBe(true);
        for (const item of group.rows) {
          expect(classifyTimelineGroup(item.row)).toBe(group.key);
        }
      }
      // Conservation across full projection.
      const recomputed = sumDwellTotals(
        projection.groups.flatMap((g) => g.rows.map((r) => r.segments)),
      );
      expect(projection.totals).toEqual(recomputed);
      // Bounded callouts (at most 3).
      expect(projection.callouts.length).toBeLessThanOrEqual(3);
    }
  });

  it("scales strictly linearly O(P) in PR count across 25, 50, 100, and 200 rows", () => {
    const counts = [25, 50, 100, 200] as const;
    const readsPerRow: number[] = [];

    for (const count of counts) {
      let rowReads = 0;
      const rows = Array.from({ length: count }, (_, i) => {
        const base = syntheticRow(i);
        return new Proxy(base, {
          get(target, prop, receiver) {
            rowReads += 1;
            return Reflect.get(target, prop, receiver);
          },
        });
      });

      const history = new Map<string, FactoryDwellTransition[]>();
      const tracker = createCiDurationTracker();
      recordObservedDwellTransitions(history, rows, ANCHOR_MS);
      recordObservedCiDurations(tracker, rows, ANCHOR_MS);
      const projection = projectFactoryTimeline({
        rows,
        anchorNowMs: ANCHOR_MS,
        observedTransitionsByKey: history,
        ciTracker: tracker,
        localMachineLabel: "MacBook Pro",
      });

      expect(projection.prCount).toBe(count);
      readsPerRow.push(rowReads / count);
    }

    // Constant reads per PR regardless of whether P = 25 or P = 200 (zero O(P^2) fanout).
    const baseline = readsPerRow[0]!;
    for (const ratio of readsPerRow) {
      expect(ratio).toBeLessThanOrEqual(baseline * 1.15);
    }
  });

  it("preserves observed dwell duration on initial mount instead of collapsing to 0m", () => {
    const row = syntheticRow(1, {
      lane: "Waiting",
      pr: {
        number: 431,
        title: "Cache resolved feature flags per request",
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/431",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
        activity: {
          author: "mira",
          updatedAt: ANCHOR_MS - Math.round(4.2 * HOUR_MS),
          checks: "passed",
          review: "approved",
        },
        localState: {
          threads: [],
          agentRunning: false,
          snoozed: false,
          settled: false,
          managedReview: "settled",
          mergeable: "mergeable",
        },
      },
    });
    const history = new Map<string, FactoryDwellTransition[]>();
    recordObservedDwellTransitions(history, [row], ANCHOR_MS);
    const projection = projectFactoryTimeline({
      rows: [row],
      anchorNowMs: ANCHOR_MS,
      observedTransitionsByKey: history,
    });
    expect(projection.totals.byBucketHours.you).toBeCloseTo(4.2, 2);
    expect(projection.totals.totalHours).toBeCloseTo(4.2, 2);
    expect(projection.callouts.some((c) => c.text.includes("4h 12m"))).toBe(true);
  });

  it("excludes offline peers, idle sibling threads, and idle active runs from active agents fallback", () => {
    const offlinePeerRow = syntheticRow(10, {
      pr: {
        number: 601,
        title: "Offline peer run",
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/601",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
        activity: { author: "mira", updatedAt: ANCHOR_MS - 10 * MINUTE_MS, checks: "pending" },
        localState: {
          threads: [{
            threadRef: "pwragent://thread/t-off?backend=codex&instanceId=peer-studio",
            running: true,
            snoozed: false,
            settled: false,
            instanceId: "peer-studio",
            instanceLabel: "Mac Studio",
            peerStatus: "disconnected",
            harnessLabel: "Codex · gpt-5.5-codex",
          }],
          agentRunning: true,
          snoozed: false,
          settled: false,
        },
      },
      run: {
        id: "run-601",
        projectKey: "directory:/example",
        repository: "northwind-labs/Aster-Factory-Fixture",
        sourceKey: "linear:AST-601",
        source: { kind: "issue", workItem: { provider: "linear", id: "AST-601" }, referenceLabel: "AST-601" },
        title: "Offline peer run",
        referenceLabel: "AST-601",
        policy: {} as NonNullable<FactoryRow["run"]>["policy"],
        stage: "build",
        status: "active",
        activeRole: "Builder",
        prNumber: 601,
        headOid: "a".repeat(40),
        baseOid: "b".repeat(40),
        changedFiles: [],
        spec: { required: false, approved: true },
        review: { round: 1, maxRounds: 3, postedFindingKeys: [], settled: false, openBlockers: 0, roundCapHit: false, stewardPushes: 0 },
        threads: { builder: "pwragent://thread/t-off?backend=codex&instanceId=peer-studio" },
        steps: [{ id: "s1", stage: "build", kind: "builder_started", status: "running", title: "build", detail: "build", startedAt: ANCHOR_MS - 10 * MINUTE_MS }],
        spendUsd: 0.5,
        revision: 1,
        createdAt: ANCHOR_MS - 10 * MINUTE_MS,
        updatedAt: ANCHOR_MS - 5 * MINUTE_MS,
      },
    });

    const runningBuilderWithIdleSteward = syntheticRow(11, {
      pr: {
        number: 602,
        title: "Builder running with idle steward",
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/602",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
        activity: { author: "mira", updatedAt: ANCHOR_MS - 5 * MINUTE_MS, checks: "absent" },
        localState: {
          threads: [{
            threadRef: "pwragent://thread/t-builder?backend=claude",
            running: true,
            snoozed: false,
            settled: false,
            title: "Active builder",
            harnessLabel: "Claude · opus-5.5",
          }],
          agentRunning: true,
          snoozed: false,
          settled: false,
        },
      },
      run: {
        ...offlinePeerRow.run!,
        id: "run-602",
        prNumber: 602,
        activeRole: "Builder",
        threads: {
          steward: "pwragent://thread/t-idle-steward?backend=codex",
          builder: "pwragent://thread/t-builder?backend=claude",
        },
      },
    });

    const idleActiveRun = syntheticRow(12, {
      pr: {
        number: 603,
        title: "Waiting on CI with no active role",
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/603",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
        activity: { author: "mira", updatedAt: ANCHOR_MS - 5 * MINUTE_MS, checks: "pending" },
        localState: { threads: [], agentRunning: false, snoozed: false, settled: false },
      },
      run: {
        ...offlinePeerRow.run!,
        id: "run-603",
        prNumber: 603,
        activeRole: undefined,
        threads: { builder: "pwragent://thread/t-done-builder?backend=codex" },
        steps: [{ id: "s1", stage: "build", kind: "builder_started", status: "done", title: "build", detail: "build", startedAt: ANCHOR_MS - HOUR_MS, completedAt: ANCHOR_MS - 10 * MINUTE_MS }],
      },
    });

    const agents = collectActiveAgents(
      [offlinePeerRow, runningBuilderWithIdleSteward, idleActiveRun],
      ANCHOR_MS,
      "MacBook Pro",
    );
    expect(agents.map((a) => a.threadRef)).toEqual(["pwragent://thread/t-builder?backend=claude"]);
  });

  it("counts active AI review and fix agent work in review group as agent dwell, not human waiting", () => {
    const aiReviewRow = syntheticRow(20, {
      lane: "Waiting",
      pr: {
        number: 610,
        title: "Explain plan output",
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/610",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
        activity: { author: "lee", updatedAt: ANCHOR_MS - 2 * HOUR_MS, checks: "passed", review: "review_required" },
        localState: { threads: [], agentRunning: false, snoozed: false, settled: false, managedReview: "running" },
      },
    });
    const fixAgentRow = syntheticRow(21, {
      lane: "Needs you",
      pr: {
        number: 611,
        title: "Fix review findings",
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/611",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
        activity: { author: "lee", updatedAt: ANCHOR_MS - HOUR_MS, checks: "passed", review: "changes_requested" },
        localState: { threads: [], agentRunning: true, snoozed: false, settled: false, managedReview: "open_findings" },
      },
    });

    expect(classifyTimelineGroup(aiReviewRow)).toBe("review");
    expect(classifyTimelineGroup(fixAgentRow)).toBe("review");
    expect(currentRowDwellBucket(aiReviewRow, "review")).toBe("agent");
    expect(currentRowDwellBucket(fixAgentRow, "review")).toBe("agent");

    const history = new Map<string, FactoryDwellTransition[]>();
    recordObservedDwellTransitions(history, [aiReviewRow, fixAgentRow], ANCHOR_MS);
    const projection = projectFactoryTimeline({
      rows: [aiReviewRow, fixAgentRow],
      anchorNowMs: ANCHOR_MS,
      observedTransitionsByKey: history,
    });
    expect(projection.totals.byBucketMs.agent).toBeGreaterThan(0);
    expect(projection.totals.byBucketMs.review).toBe(0);
    expect(projection.totals.waitingPercent).toBe(0);
    const reviewGroup = projection.groups.find((g) => g.key === "review");
    expect(reviewGroup?.aside).toBe("");
    expect(reviewGroup?.rows.find((r) => r.row.pr?.number === 611)?.statusLabel).toContain("working");
  });

  it("never emits 'Ready, not queued' callouts or 'longest ready' metrics for merge-queued PRs", () => {
    const queuedRow = syntheticRow(30, {
      lane: "Waiting",
      pr: {
        number: 620,
        title: "Already queued PR",
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/620",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
        activity: { author: "mira", updatedAt: ANCHOR_MS - 3 * HOUR_MS, checks: "passed", review: "approved" },
        localState: {
          threads: [],
          agentRunning: false,
          snoozed: false,
          settled: false,
          managedReview: "settled",
          mergeable: "mergeable",
          mergeQueueState: "queued",
        },
      },
    });

    const history = new Map<string, FactoryDwellTransition[]>();
    recordObservedDwellTransitions(history, [queuedRow], ANCHOR_MS);
    const projection = projectFactoryTimeline({
      rows: [queuedRow],
      anchorNowMs: ANCHOR_MS,
      observedTransitionsByKey: history,
    });

    const readyGroup = projection.groups.find((g) => g.key === "ready");
    expect(readyGroup?.aside).toBe("1 in merge queue");
    expect(projection.callouts.some((c) => c.text.includes("Ready, not queued"))).toBe(false);
  });

  it("clears stale CI start times across non-terminal states and new head pushes", () => {
    const tracker = createCiDurationTracker();
    const makeReceiptRow = (status: "pending" | "stale_head" | "current", headOid: string, updatedAt: number): FactoryRow =>
      syntheticRow(40, {
        key: "pr:630",
        pr: {
          number: 630,
          title: "CI tracker push test",
          url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/630",
          lifecycle: "open",
          draft: false,
          firstParty: true,
          revision: { headOid, baseOid: "b".repeat(40) },
          activity: { author: "devon", updatedAt, checks: status === "pending" ? "pending" : "passed" },
        },
        evidence: {
          pullRequest: {
            number: 630,
            title: "CI tracker push test",
            url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/630",
            lifecycle: "open",
            draft: false,
            firstParty: true,
          },
          revision: { headOid, baseOid: "b".repeat(40) },
          revisionState: status === "stale_head" ? "head_changed" : "current",
          ci: status === "pending" ? "pending" : "passed",
          review: "inconclusive",
          reviewCoverage: "complete",
          candidate: { kind: "none" },
          digest: `d-630-${headOid.slice(0, 6)}`,
          receipts: [{
            kind: "test",
            name: "unit-tests",
            source: "github",
            status,
            headOid,
          }],
        },
      });

    const t0 = ANCHOR_MS - 3 * HOUR_MS;
    const head1 = "1".repeat(40);
    const head2 = "2".repeat(40);

    // 1. Check starts pending on head1
    recordObservedCiDurations(tracker, [makeReceiptRow("pending", head1, t0)], t0 + MINUTE_MS);
    expect(tracker.startedAtByKey.get("pr:630\0unit-tests")).toBe(t0);

    // 2. Check becomes stale_head (non-terminal) -> must clear tracked start
    recordObservedCiDurations(tracker, [makeReceiptRow("stale_head", head1, t0 + 10 * MINUTE_MS)], t0 + 10 * MINUTE_MS);
    expect(tracker.startedAtByKey.has("pr:630\0unit-tests")).toBe(false);
    expect(tracker.durationsByJob.get("unit-tests")).toBeUndefined();

    // 3. New push head2 starts pending 2 hours later, then finishes in 5m -> records 5m, NOT 2h+
    const t2 = t0 + 2 * HOUR_MS;
    recordObservedCiDurations(tracker, [makeReceiptRow("pending", head2, t2)], t2);
    recordObservedCiDurations(tracker, [makeReceiptRow("current", head2, t2 + 5 * MINUTE_MS)], t2 + 5 * MINUTE_MS);
    expect(tracker.durationsByJob.get("unit-tests")).toEqual([5 * MINUTE_MS]);

    // 4. Pending directly superseded by a new head3 while still pending resets start timestamp
    const head3 = "3".repeat(40);
    const t3 = t2 + 10 * MINUTE_MS;
    const t4 = t3 + HOUR_MS;
    recordObservedCiDurations(tracker, [makeReceiptRow("pending", head2, t3)], t3);
    recordObservedCiDurations(tracker, [makeReceiptRow("pending", head3, t4)], t4 + 2 * MINUTE_MS);
    expect(tracker.startedAtByKey.get("pr:630\0unit-tests")).toBe(t4);
    recordObservedCiDurations(tracker, [makeReceiptRow("current", head3, t4 + 6 * MINUTE_MS)], t4 + 6 * MINUTE_MS);
    expect(tracker.durationsByJob.get("unit-tests")).toEqual([5 * MINUTE_MS, 6 * MINUTE_MS]);
  });

  it("keeps dwell history and CI tracker memory bounded across sustained PR churn cycles", () => {
    const history = new Map<string, FactoryDwellTransition[]>();
    const tracker = createCiDurationTracker();

    for (let cycle = 0; cycle < 60; cycle += 1) {
      const cycleNow = ANCHOR_MS + cycle * 5 * MINUTE_MS;
      const rows = Array.from({ length: 10 }, (_, slot) => {
        const id = cycle * 10 + slot;
        const headOid = String(id).padStart(40, "a");
        return syntheticRow(id, {
          key: `pr:${id}`,
          pr: {
            number: 1000 + id,
            title: `Churn PR ${id}`,
            url: `https://github.com/northwind-labs/Aster-Factory-Fixture/pull/${1000 + id}`,
            lifecycle: "open",
            draft: false,
            firstParty: true,
            revision: { headOid, baseOid: "b".repeat(40) },
            activity: { author: "mira", updatedAt: cycleNow - 2 * MINUTE_MS, checks: "pending" },
          },
          run: {
            id: `run-${id}`,
            projectKey: "directory:/example",
            repository: "northwind-labs/Aster-Factory-Fixture",
            sourceKey: `linear:AST-${id}`,
            source: { kind: "issue", workItem: { provider: "linear", id: `AST-${id}` }, referenceLabel: `AST-${id}` },
            title: `Churn PR ${id}`,
            referenceLabel: `AST-${id}`,
            policy: {} as NonNullable<FactoryRow["run"]>["policy"],
            stage: "verify",
            status: "active",
            activeRole: "Verifier",
            prNumber: 1000 + id,
            headOid,
            baseOid: "b".repeat(40),
            changedFiles: [],
            spec: { required: false, approved: true },
            review: { round: 1, maxRounds: 3, postedFindingKeys: [], settled: false, openBlockers: 0, roundCapHit: false, stewardPushes: 0 },
            threads: {},
            steps: [{
              id: `step-${id}`,
              stage: "verify",
              kind: "verifier_started",
              status: "done",
              title: `dynamic-job-${id}`,
              detail: "verify",
              startedAt: cycleNow - 10 * MINUTE_MS,
              completedAt: cycleNow - 4 * MINUTE_MS,
            }],
            spendUsd: 0.2,
            revision: 1,
            createdAt: cycleNow - 10 * MINUTE_MS,
            updatedAt: cycleNow - 4 * MINUTE_MS,
          },
        });
      });
      recordObservedDwellTransitions(history, rows, cycleNow);
      recordObservedCiDurations(tracker, rows, cycleNow);
    }

    // Departed PRs must be evicted so memory stays bounded by active rows, not cumulative churn.
    expect(history.size).toBeLessThanOrEqual(10);
    expect(tracker.startedAtByKey.size).toBeLessThanOrEqual(20);
    expect(tracker.durationsByJob.size).toBeLessThanOrEqual(200);
  });

  it("computes each unique CI job median at most once per projection regardless of PR count", () => {
    const baseSamples = Array.from({ length: 25 }, (_, i) => (10 + (i % 7)) * MINUTE_MS);
    const sampleReadsByCount: number[] = [];

    for (const count of [25, 100]) {
      let sampleReads = 0;
      const proxiedSamples = new Proxy(baseSamples, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && /^\d+$/.test(prop)) {
            sampleReads += 1;
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const rows = Array.from({ length: count }, (_, i) =>
        syntheticRow(i, {
          key: `pr:ci-${i}`,
          evidence: {
            pullRequest: {
              number: 2000 + i,
              title: `CI PR ${i}`,
              url: `https://github.com/northwind-labs/Aster-Factory-Fixture/pull/${2000 + i}`,
              lifecycle: "open",
              draft: false,
              firstParty: true,
            },
            revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
            revisionState: "current",
            ci: "pending",
            review: "inconclusive",
            reviewCoverage: "complete",
            candidate: { kind: "none" },
            digest: `d-${i}`,
            receipts: [
              { kind: "test", name: "shared-unit-suite", source: "github", status: "pending" },
              { kind: "integration", name: "shared-unit-suite", source: "github", status: "pending" },
            ],
          },
        }),
      );

      projectFactoryTimeline({
        rows,
        anchorNowMs: ANCHOR_MS,
        ciDurationsByJob: new Map([["shared-unit-suite", proxiedSamples]]),
      });
      sampleReadsByCount.push(sampleReads);
    }

    // Sorting once per unique job means sample reads are invariant to P (25 vs 100 PRs).
    expect(sampleReadsByCount[1]).toBe(sampleReadsByCount[0]);
  });

  it("scales linearly across independent and combined PR × (receipts + steps + threads) dimensions", () => {
    const measure = (prCount: number, perPrItems: number): number => {
      let reads = 0;
      const rows = Array.from({ length: prCount }, (_, i) => {
        const headOid = String(i).padStart(40, "c");
        const receipts = Array.from({ length: perPrItems }, (_, r) =>
          new Proxy(
            {
              kind: "test" as const,
              name: `job-${r % 4}`,
              source: "github" as const,
              status: "pending" as const,
              headOid,
            },
            {
              get(target, prop, receiver) {
                reads += 1;
                return Reflect.get(target, prop, receiver);
              },
            },
          ),
        );
        const steps = Array.from({ length: perPrItems }, (_, s) =>
          new Proxy(
            {
              id: `st-${i}-${s}`,
              stage: "build" as const,
              kind: "builder_started" as const,
              status: "done" as const,
              title: "build",
              detail: "build",
              startedAt: ANCHOR_MS - (perPrItems - s + 1) * 5 * MINUTE_MS,
              completedAt: ANCHOR_MS - (perPrItems - s) * 5 * MINUTE_MS,
            },
            {
              get(target, prop, receiver) {
                reads += 1;
                return Reflect.get(target, prop, receiver);
              },
            },
          ),
        );
        const threads = Array.from({ length: perPrItems }, (_, t) =>
          new Proxy(
            {
              threadRef: `pwragent://thread/t-${i}-${t}?backend=codex`,
              running: t === 0,
              snoozed: false,
              settled: false,
              title: `Worker ${t}`,
            },
            {
              get(target, prop, receiver) {
                reads += 1;
                return Reflect.get(target, prop, receiver);
              },
            },
          ),
        );

        return syntheticRow(i, {
          key: `pr:dim-${i}`,
          pr: {
            number: 3000 + i,
            title: `Dim PR ${i}`,
            url: `https://github.com/northwind-labs/Aster-Factory-Fixture/pull/${3000 + i}`,
            lifecycle: "open",
            draft: false,
            firstParty: true,
            revision: { headOid, baseOid: "b".repeat(40) },
            activity: { author: "mira", updatedAt: ANCHOR_MS - 10 * MINUTE_MS, checks: "pending" },
            localState: { threads, agentRunning: true, snoozed: false, settled: false },
          },
          evidence: {
            pullRequest: {
              number: 3000 + i,
              title: `Dim PR ${i}`,
              url: `https://github.com/northwind-labs/Aster-Factory-Fixture/pull/${3000 + i}`,
              lifecycle: "open",
              draft: false,
              firstParty: true,
            },
            revision: { headOid, baseOid: "b".repeat(40) },
            revisionState: "current",
            ci: "pending",
            review: "inconclusive",
            reviewCoverage: "complete",
            candidate: { kind: "none" },
            digest: `dim-${i}`,
            receipts,
          },
          run: {
            id: `run-dim-${i}`,
            projectKey: "directory:/example",
            repository: "northwind-labs/Aster-Factory-Fixture",
            sourceKey: `linear:AST-${i}`,
            source: { kind: "issue", workItem: { provider: "linear", id: `AST-${i}` }, referenceLabel: `AST-${i}` },
            title: `Dim PR ${i}`,
            referenceLabel: `AST-${i}`,
            policy: {} as NonNullable<FactoryRow["run"]>["policy"],
            stage: "verify",
            status: "active",
            activeRole: "Builder",
            prNumber: 3000 + i,
            headOid,
            baseOid: "b".repeat(40),
            changedFiles: [],
            spec: { required: false, approved: true },
            review: { round: 1, maxRounds: 3, postedFindingKeys: [], settled: false, openBlockers: 0, roundCapHit: false, stewardPushes: 0 },
            threads: {},
            steps,
            spendUsd: 0.4,
            revision: 1,
            createdAt: ANCHOR_MS - 2 * HOUR_MS,
            updatedAt: ANCHOR_MS - 5 * MINUTE_MS,
          },
        });
      });

      const history = new Map<string, FactoryDwellTransition[]>();
      const tracker = createCiDurationTracker();
      recordObservedDwellTransitions(history, rows, ANCHOR_MS);
      recordObservedCiDurations(tracker, rows, ANCHOR_MS);
      projectFactoryTimeline({
        rows,
        anchorNowMs: ANCHOR_MS,
        observedTransitionsByKey: history,
        ciTracker: tracker,
      });
      return reads / (prCount * perPrItems);
    };

    const base = measure(10, 4);
    const scaledP = measure(40, 4);
    const scaledM = measure(10, 16);
    const scaledBoth = measure(40, 16);

    // Reads per (PR × item) stay constant across 4× P, 4× items, and 16× combined product.
    expect(scaledP).toBeLessThanOrEqual(base * 1.15);
    expect(scaledM).toBeLessThanOrEqual(base * 1.15);
    expect(scaledBoth).toBeLessThanOrEqual(base * 1.15);
  });
});
