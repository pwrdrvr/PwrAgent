import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FactoryRow } from "../factory-board";
import {
  buildDwellSegments,
  classifyTimelineGroup,
  computeCiJobEstimate,
  createCiDurationTracker,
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
});
