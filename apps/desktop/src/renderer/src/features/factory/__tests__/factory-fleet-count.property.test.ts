import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FactoryDeliveryLoopExternalThread } from "@pwragent/shared/factory-delivery-loop";
import {
  deriveFactoryFleetHealthAndProblems,
  type FactoryBlockedItemInput,
  type FactoryFleetRefineryStatus,
  type FactoryFleetWorkerInput,
  type FactoryHostRef,
} from "@pwragent/shared/factory-guided-setup";
import { deriveFactoryFleetHeadline } from "../FactoryFleetHealthStrip";

const NOW = 1_790_000_000_000;
const MINUTE = 60_000;

const hostArb: fc.Arbitrary<FactoryHostRef> = fc.record({
  hostId: fc.constantFrom("local", "peer-lab", "peer-mini"),
  online: fc.boolean(),
}).map(({ hostId, online }) => ({
  hostId,
  label: hostId,
  local: hostId === "local",
  online: hostId === "local" ? true : online,
  ...(hostId === "local" || online ? {} : { offlineSince: NOW - 10 * MINUTE }),
}));

const workersArb: fc.Arbitrary<FactoryFleetWorkerInput[]> = fc.array(
  fc.record({ host: hostArb, ageMinutes: fc.integer({ min: 0, max: 40 }) }),
  { maxLength: 8 },
).map((rows) => rows.map(({ host, ageMinutes }, index) => ({
  id: `w-${index}`,
  itemTitle: `Worker ${index}`,
  itemRef: `PR #${100 + index}`,
  step: "Running",
  host,
  lastProgressAt: NOW - ageMinutes * MINUTE,
  subjectItemId: `item-${index}`,
})));

const blockedArb: fc.Arbitrary<FactoryBlockedItemInput[]> = fc.array(
  fc.record({ owner: hostArb, hasRunningThread: fc.boolean() }),
  { maxLength: 4 },
).map((rows) => rows.map(({ owner, hasRunningThread }, index) => ({
  id: `b-${index}`,
  title: `Blocked ${index}`,
  owner,
  ciFailedAt: NOW - 30 * MINUTE,
  hasRunningThread,
  subjectItemId: `blocked-${index}`,
})));

const refineryArb: fc.Arbitrary<FactoryFleetRefineryStatus> = fc.record({
  state: fc.constantFrom<FactoryFleetRefineryStatus["state"]>("active", "paused", "offline", "none"),
  host: hostArb,
}).map(({ state, host }) => (state === "none" ? { state } : { state, host, repoLabel: "acme/app" }));

const issueKeyArb = fc.constantFrom("PWR-1", "PWR-2", "PWR-3", "ACME-7");

const outsideThreadsArb: fc.Arbitrary<FactoryDeliveryLoopExternalThread[]> = fc.array(
  fc.record({
    status: fc.constantFrom<FactoryDeliveryLoopExternalThread["status"]>("active", "idle", "offline"),
    issueKeys: fc.uniqueArray(issueKeyArb, { maxLength: 3 }),
    adoptableIssueKeys: fc.uniqueArray(issueKeyArb, { maxLength: 2 }),
  }),
  { maxLength: 6 },
).map((rows) => rows.map((row, index) => ({
  threadRef: `thread-${index}`,
  title: `Outside ${index}`,
  hostLabel: "Lab Outpost",
  ...row,
})));

describe("Fleet headline", () => {
  it("counts exactly |working| + |needs you| and never external threads, held issues, stale workers or the refinery", () => {
    fc.assert(
      fc.property(
        workersArb,
        blockedArb,
        refineryArb,
        outsideThreadsArb,
        fc.integer({ min: 0, max: 6 }),
        (workers, blockedItems, refinery, outsideThreads, heldCount) => {
          const { fleetHealth, problems } = deriveFactoryFleetHealthAndProblems({
            workers,
            blockedItems,
            refinery,
            now: NOW,
          });
          const headline = deriveFactoryFleetHeadline({ fleet: fleetHealth, outsideThreads, heldCount });

          // Oracle: workers the fleet classifies as working, and every problem that needs the operator.
          const working = fleetHealth.workers.filter((worker) => worker.state === "working").length;
          expect(headline.working).toBe(working);
          expect(headline.needsYou).toBe(problems.length);
          expect(headline.working + headline.needsYou).toBe(working + problems.length);

          // External threads and held issues are secondary rows: dropping them leaves the headline unchanged.
          const bare = deriveFactoryFleetHeadline({ fleet: fleetHealth });
          expect([headline.working, headline.needsYou]).toEqual([bare.working, bare.needsYou]);

          // Every outside thread lands in exactly one secondary row, and an issue is adoptable from one thread only.
          const placed = [
            ...headline.adoptable.map(({ thread }) => thread.threadRef),
            ...headline.watching.map((thread) => thread.threadRef),
            ...headline.idle.map((thread) => thread.threadRef),
            ...headline.offline.map((thread) => thread.threadRef),
          ];
          expect([...placed].sort()).toEqual(outsideThreads.map((thread) => thread.threadRef).sort());
          const adoptableKeys = headline.adoptable.flatMap(({ issueKeys }) => issueKeys);
          expect(new Set(adoptableKeys).size).toBe(adoptableKeys.length);
          // An unreachable owner is never reported as idle.
          expect(headline.idle.every((thread) => thread.status === "idle")).toBe(true);
          expect(headline.offline.every((thread) => thread.status === "offline")).toBe(true);
          expect(headline.held).toBe(heldCount);
        },
      ),
    );
  });
});
