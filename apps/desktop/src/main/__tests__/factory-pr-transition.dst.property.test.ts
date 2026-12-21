import fc from "fast-check";
import { expect, it } from "vitest";
import { createManualPrRun, type FactoryAutopilotStore } from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { createOwnerFactoryAutopilot } from "../factory/factory-autopilot-runtime";
import { computePrStatusTransition } from "../pr-status/pr-transitions";
import { mergeEvidence } from "./helpers/factory-merge-evidence";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const projectKey = "directory:/example/aster";
const repository = "northwind/Aster";
const url = "https://github.com/northwind/Aster/pull/42";
const head = "a".repeat(40);
const base = "b".repeat(40);

function fixture(now: number) {
  const policy = defaultFactoryPolicy({ ref: "main", commitOid: base, found: true });
  let saved = createManualPrRun({
    projectKey, repository, repositoryId: repository, url, prNumber: 42, title: "0",
    headOid: head, baseOid: base, policy, now,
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
  return { policy, store, read: () => saved };
}

async function replay(scheduler: fc.Scheduler, moves: ("head" | "base")[], startPolicy = false, baseOnly = false) {
  const clock = createSimulatedClock();
  try {
    const { policy, store, read } = fixture(clock.now());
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
    const saved = read();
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

const initial = {
  provider: "github.com" as const, org: "northwind", repo: "Aster", number: 42, url,
  headSha: head, baseSha: base, title: "0", state: "passing" as const, lifecycleState: "open" as const,
};

function delayedOwner() {
  const { store, read, policy } = fixture(1);
  policy.autopilot.mode = "semi_auto";
  const scheduler = fc.schedulerFor([1, 2]);
  let candidates = 0;
  const errors: string[] = [];
  const owner = createOwnerFactoryAutopilot({
    store, leaseHeld: () => true,
    readGuards: () => scheduler.schedule(Promise.resolve({
      handsOff: false, mergeHeld: false, forgeAutomationPaused: false,
    }), "guards"),
    resolveProjectDir: async () => "/example/aster",
    policyReader: { readDefaultBranchPolicy: async () => ({ policy, warnings: [] }) },
    onClientMergeCandidate: async () => { candidates++; },
    onError: (message) => errors.push(message),
  });
  return {
    owner, read,
    async drain() {
      await drainSchedulerUntil(scheduler, () => scheduler.count() === 0);
      expect(errors).toEqual([]);
      expect(candidates).toBe(0);
    },
  };
}

it.each(["head", "close"] as const)("revokes the original queue across a %s round trip before delayed guards resolve", async (edge) => {
  const { owner, read, drain } = delayedOwner();
  read().clientMergeQueue = {
    status: "waiting", headOid: head, method: "squash", prNumber: 42, prUrl: url, armedBy: "operator", armedAt: 1, updatedAt: 1,
  };
  const middle = edge === "head" ? { ...initial, headSha: "c".repeat(40) } : { ...initial, lifecycleState: "closed" as const };
  owner.observePrStatusTransition(computePrStatusTransition(initial, middle)!);
  owner.observePrStatusTransition(computePrStatusTransition(middle, initial)!);
  const beforeGuards = read().clientMergeQueue?.status;
  await drain();
  expect([beforeGuards, read().clientMergeQueue?.status]).toEqual(["cancelled", "cancelled"]);
});

it.each(["head", "base"] as const)("revokes a claimed merge synchronously on a mixed %s transition", async (side) => {
  const { owner, read, drain } = delayedOwner();
  read().conditionalMergeGate = {
    id: "gate", projectKey, repository, prNumber: 42, prUrl: url, threadBackend: "codex", threadId: "t", threadRef: "t",
    method: "squash", requestedSkills: [], instructions: "", armedAt: 1, updatedAt: 1, status: "merging",
    recommendation: "merge", assessment: mergeEvidence(head, base).assessment,
  };
  const next = { ...initial, title: "new", [side === "head" ? "headSha" : "baseSha"]: "c".repeat(40) };
  owner.observePrStatusTransition(computePrStatusTransition(initial, next)!);
  const claim = read().conditionalMergeGate;
  expect(claim?.assessment).toBeUndefined();
  expect(claim?.recommendation).toBe("hold");
  await drain();
});

it("records successive base advances even before the first assessment", () => {
  const { owner, read } = delayedOwner();
  const middle = { ...initial, baseSha: "c".repeat(40) };
  const latest = { ...initial, baseSha: "d".repeat(40) };
  owner.observePrStatusTransition(computePrStatusTransition(initial, middle)!);
  owner.observePrStatusTransition(computePrStatusTransition(middle, latest)!);
  const assess = (baseOid: string) => owner.engine.applyEvent(projectKey, read().id, {
    kind: "risk_assessed", commitOid: head, baseOid, band: "low", jevMissing: false, changedFiles: ["guide.md"], at: 5,
  });
  expect(read().baseOid).toBe(latest.baseSha);
  expect(assess(base).changed).toBe(false);
  expect(assess(middle.baseSha).changed).toBe(false);
  expect(assess(latest.baseSha).run.seats?.band).toBe("low");
});

it.each(["base-only", "mixed", "inventory"] as const)("retains failed verification and sensitive rename requirements on a %s advance", async (kind) => {
  const { owner, read, drain } = delayedOwner();
  read().policy.seats.byBand.high = 1;
  const id = read().id;
  const paths = ["src/auth.ts", "src/helper.ts"];
  owner.engine.applyEvent(projectKey, id, {
    kind: "risk_assessed", commitOid: head, baseOid: base, band: "low", jevMissing: false,
    changedFiles: paths, sensitiveMatches: [{ path: paths[0]!, kind: "auth" }], at: 2,
  });
  owner.engine.applyEvent(projectKey, id, {
    kind: "verifier_completed", headOid: head, passed: false, artifacts: [], detail: "failed", at: 3,
  });
  const next = { ...initial, baseSha: "c".repeat(40), title: kind === "mixed" ? "new" : initial.title };
  if (kind === "inventory") {
    owner.engine.applyEvent(projectKey, id, {
      kind: "pr_observed", prNumber: 42, prUrl: url, headOid: head, baseOid: next.baseSha, at: 4,
    });
  } else {
    owner.observePrStatusTransition(computePrStatusTransition(initial, next)!);
    await drain();
  }
  const check = () => {
    expect.soft(read().verification?.verifierPassed).toBe(false);
    expect.soft(read().seats?.requiredSeats).toBe(2);
  };
  check();
  owner.engine.applyEvent(projectKey, id, {
    kind: "pr_observed", prNumber: 42, prUrl: url, headOid: head, baseOid: next.baseSha,
    changedFiles: paths, checksState: "passed", at: 4,
  });
  check();
  owner.engine.applyEvent(projectKey, id, {
    kind: "verifier_completed", headOid: head, passed: true, artifacts: [], detail: "passed", at: 5,
  });
  expect(read().verification?.verifierPassed).toBe(true);
});
