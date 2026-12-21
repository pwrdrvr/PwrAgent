import fc from "fast-check";
import { expect, it } from "vitest";
import { createManualPrRun, type FactoryAutopilotStore } from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { createOwnerFactoryAutopilot } from "../factory/factory-autopilot-runtime";
import { computePrStatusTransition } from "../pr-status/pr-transitions";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const projectKey = "directory:/example/aster";
const repository = "northwind/Aster";
const url = "https://github.com/northwind/Aster/pull/42";
const head = "a".repeat(40);
const base = "b".repeat(40);

async function replay(scheduler: fc.Scheduler, moves: ("head" | "base")[], startPolicy = false, baseOnly = false) {
  const clock = createSimulatedClock();
  try {
    const policy = defaultFactoryPolicy({ ref: "main", commitOid: base, found: true });
    let saved = createManualPrRun({
      projectKey, repository, repositoryId: repository, url, prNumber: 42, title: "0",
      headOid: head, baseOid: base, policy, now: clock.now(),
    });
    const store: FactoryAutopilotStore = {
      readRun: () => structuredClone(saved),
      readRunBySource: () => structuredClone(saved),
      listRuns: () => [structuredClone(saved)],
      listRunsByPrNumber: () => [structuredClone(saved)],
      saveRunAndObserveEntries: (_, run) => { saved = structuredClone(run); },
      listObserveEntries: () => [],
      resolveObserveEntry: () => undefined,
    };
    const errors: string[] = [];
    let policies = 0;
    const owner = createOwnerFactoryAutopilot({
      store, leaseHeld: () => true, now: clock.now,
      readGuards: () => scheduler.schedule(Promise.resolve({
        handsOff: false, mergeHeld: false, forgeAutomationPaused: false,
      }), "guards"),
      resolveProjectDir: () => scheduler.schedule(Promise.resolve("/example/aster"), "directory"),
      policyReader: { readDefaultBranchPolicy: () => {
        policies++;
        return scheduler.schedule(Promise.resolve({ policy, warnings: [] }), "policy");
      } },
      onTransition: () => scheduler.schedule(Promise.resolve(), "notify"),
      onError: (message) => errors.push(message),
    });
    let latest = {
      provider: "github.com" as const, org: "northwind", repo: "Aster", number: 42, url,
      headSha: head, baseSha: base, title: "0", state: "passing" as const, checkState: "passing" as const,
    };
    for (const [index, move] of moves.entries()) {
      const oid = (index + 1).toString(16).padStart(40, "0");
      const next = { ...latest, title: baseOnly ? latest.title : String(index + 1), ...(move === "head" ? { headSha: oid } : { baseSha: oid }) };
      owner.observePrStatusTransition(computePrStatusTransition(latest, next)!);
      if (startPolicy && index === 0) {
        await scheduler.waitOne();
        await new Promise<void>((resolve) => setImmediate(resolve));
        await scheduler.waitOne();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      latest = next;
      clock.jump(-1);
    }
    // All leaves are scheduled synchronously or by continuations of the previous leaf.
    await drainSchedulerUntil(scheduler, () => scheduler.count() === 0);
    expect(errors).toEqual([]);
    expect([saved.headOid, saved.baseOid, saved.title]).toEqual([latest.headSha, latest.baseSha, latest.title]);
    expect(policies).toBe(startPolicy && !baseOnly ? 2 : 1);
  } finally {
    clock.restore();
  }
}

it("discards delayed guards from the old base before reading policy", () =>
  replay(fc.schedulerFor([2, 3, 4, 5, 1, 6, 7, 8]), ["head", "base"]));

it("preserves an in-flight head update when only its base advances during the policy lookup", () =>
  replay(fc.schedulerFor([1, 2, 3, 4]), ["head", "base"], true, true));

it("discards an old head when its policy resolves after the next head", () =>
  replay(fc.schedulerFor([1, 2, 4, 5, 6, 7, 3, 8]), ["head", "head"], true));

it("keeps the latest PR revision through overlapping guard and policy work", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.constantFrom("head" as const, "base" as const), {
    minLength: 2, maxLength: 8, size: "max",
  }), fc.boolean(), (scheduler, moves, startPolicy) => replay(scheduler, moves, startPolicy)), {
    numRuns: dstRunCount(10),
  });
});
