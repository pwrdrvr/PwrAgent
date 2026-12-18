import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  FACTORY_WALKTHROUGH_QUEUES,
  type FactoryWalkthroughCandidate,
  classifyWalkthroughQueue,
  effectiveSnoozedUntil,
  isLastNonTerminalPrOnThread,
  isWalkthroughItemSnoozed,
  normalizeFactoryPrUrl,
  partitionWalkthroughQueues,
} from "../factory-walkthrough";

const prNumberArb = fc.integer({ min: 1, max: 9999 });
const repoSlugArb = fc.constantFrom("Northwind-Labs/Aster", "northwind-labs/aster", "Acme/Widget");

function buildPrUrl(slug: string, prNumber: number, suffix = ""): string {
  return `https://github.com/${slug}/pull/${prNumber}${suffix}`;
}

describe("factory-walkthrough properties", () => {
  it("normalizeFactoryPrUrl is idempotent and canonicalizes casing, trailing slashes, queries, and hashes", () => {
    fc.assert(
      fc.property(
        repoSlugArb,
        prNumberArb,
        fc.constantFrom("", "/", "//", "?w=1", "#discussion_r1", "/?foo=bar#baz"),
        (slug, num, suffix) => {
          const raw = `  ${buildPrUrl(slug, num, suffix)}  `;
          const normalized = normalizeFactoryPrUrl(raw);
          const expected = `https://github.com/${slug.toLowerCase()}/pull/${num}`;
          expect(normalized).toBe(expected);
          expect(normalizeFactoryPrUrl(normalized)).toBe(expected);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("isLastNonTerminalPrOnThread is true if and only if the target PR is the sole unique open PR on the thread", () => {
    fc.assert(
      fc.property(
        prNumberArb,
        fc.array(prNumberArb, { minLength: 0, maxLength: 6 }),
        (targetNum, otherNums) => {
          const targetUrl = buildPrUrl("Northwind-Labs/Aster", targetNum, "/");
          const openUrls = otherNums.map((n, idx) =>
            buildPrUrl(idx % 2 === 0 ? "northwind-labs/aster" : "Northwind-Labs/Aster", n, idx % 3 === 0 ? "?tab=files" : ""));
          const uniqueOpenNums = new Set(otherNums);
          const expected = uniqueOpenNums.size === 1 && uniqueOpenNums.has(targetNum);
          expect(isLastNonTerminalPrOnThread(targetUrl, openUrls)).toBe(expected);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("classifyWalkthroughQueue excludes terminal PRs and never puts failing/conflicting/needs-you items in ready_to_merge", () => {
    const candidateArb: fc.Arbitrary<FactoryWalkthroughCandidate> = fc.record({
      key: fc.string({ minLength: 1, maxLength: 16 }),
      lane: fc.constantFrom("Needs you", "Agents working", "Waiting", "Intake"),
      prNumber: fc.option(prNumberArb, { nil: undefined }),
      prLifecycle: fc.constantFrom("open", "closed", "merged", undefined),
      prDraft: fc.boolean(),
      checksPassed: fc.boolean(),
      checksPending: fc.boolean(),
      reviewApproved: fc.boolean(),
      mergeableState: fc.constantFrom("clean", "mergeable", "conflicting", "dirty", "blocked", "unknown", undefined),
      queuedInMergeQueue: fc.boolean(),
    });

    fc.assert(
      fc.property(candidateArb, (item) => {
        const queue = classifyWalkthroughQueue(item);
        if (item.prLifecycle === "closed" || item.prLifecycle === "merged") {
          expect(queue).toBeUndefined();
          return;
        }
        expect(queue).toBeDefined();
        expect(FACTORY_WALKTHROUGH_QUEUES).toContain(queue);
        if (item.lane === "Needs you" || item.mergeableState === "conflicting" || item.mergeableState === "dirty") {
          expect(queue).toBe("needs_you");
        }
        if (item.prDraft && item.lane !== "Needs you" && item.mergeableState !== "conflicting" && item.mergeableState !== "dirty") {
          expect(queue).toBe("backlog");
        }
        if (queue === "ready_to_merge") {
          expect(item.prDraft).toBe(false);
          expect(item.mergeableState).not.toBe("conflicting");
          expect(item.mergeableState).not.toBe("dirty");
        }
      }),
      { numRuns: 60 },
    );
  });

  it("partitionWalkthroughQueues keeps snoozed, passed, and queued items disjoint with no duplicates", () => {
    const now = 1_790_000_000_000;
    const itemArb: fc.Arbitrary<FactoryWalkthroughCandidate> = fc.record({
      key: fc.integer({ min: 1, max: 30 }).map((n) => `pr:${n}`),
      lane: fc.constantFrom("Needs you", "Agents working", "Waiting", "Intake"),
      prNumber: fc.integer({ min: 1, max: 30 }),
      prLifecycle: fc.constantFrom("open", "closed", "merged"),
      prDraft: fc.boolean(),
      checksPassed: fc.boolean(),
      checksPending: fc.boolean(),
      reviewApproved: fc.boolean(),
      mergeableState: fc.constantFrom("clean", "mergeable", "conflicting", "unknown"),
      runSnoozedUntil: fc.constantFrom(undefined, now - 60_000, now + 60_000),
    });

    fc.assert(
      fc.property(
        fc.array(itemArb, { minLength: 0, maxLength: 18 }),
        fc.array(fc.integer({ min: 1, max: 30 }).map((n) => `pr:${n}`), { maxLength: 6 }),
        (rawItems, passedList) => {
          // Deduplicate keys like the board rows do.
          const seen = new Set<string>();
          const items = rawItems.filter((item) => {
            if (seen.has(item.key)) return false;
            seen.add(item.key);
            return true;
          });
          const passedKeys = new Set(passedList);
          const result = partitionWalkthroughQueues(items, { now, passedKeys });

          const queuedKeys = [
            ...result.queues.needs_you,
            ...result.queues.ready_to_merge,
            ...result.queues.backlog,
          ].map((x) => x.key);
          const snoozedKeys = result.snoozed.map((x) => x.key);

          // No duplicate keys anywhere across queues or snoozed.
          const allPlaced = [...queuedKeys, ...snoozedKeys];
          expect(new Set(allPlaced).size).toBe(allPlaced.length);

          // Passed keys never appear in active queues.
          for (const key of queuedKeys) {
            expect(passedKeys.has(key)).toBe(false);
          }

          // Every snoozed item is truly snoozed at `now`, and no active queued item is snoozed.
          for (const item of result.snoozed) {
            expect(isWalkthroughItemSnoozed(item, now)).toBe(true);
            expect(effectiveSnoozedUntil(item)).toBeGreaterThan(now);
          }
          for (const q of FACTORY_WALKTHROUGH_QUEUES) {
            for (const item of result.queues[q]) {
              expect(isWalkthroughItemSnoozed(item, now)).toBe(false);
            }
          }
        },
      ),
      { numRuns: 60 },
    );
  });
});

it("requires both cleared review and finished passing checks for a final merge decision", () => {
  for (const checksPassed of [true, false]) {
    for (const reviewApproved of [true, false]) {
      for (const checksPending of [true, false]) {
        const queue = classifyWalkthroughQueue({
          key: "pr:7", lane: "Waiting", prNumber: 7, prLifecycle: "open",
          checksPassed, checksPending, reviewApproved, mergeableState: "clean",
        });
        expect({ checksPassed, reviewApproved, checksPending, ready: queue === "ready_to_merge" })
          .toEqual({ checksPassed, reviewApproved, checksPending, ready: checksPassed && reviewApproved && !checksPending });
      }
    }
  }
});
