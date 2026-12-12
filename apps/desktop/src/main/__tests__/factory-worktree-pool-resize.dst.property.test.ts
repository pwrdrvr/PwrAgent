import {
  changeFactoryWorktreePoolSlot,
  type FactoryWorktreePoolSlot,
  type FactoryWorktreePoolStore,
} from "@pwragent/owner-core/factory-worktree-pool";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { createFactoryWorktreePool } from "../factory/factory-worktree-pool";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

vi.mock("../factory/factory-worktree-pool-git", () => ({
  readFactoryPoolRepository: async (cwd: string) => cwd,
  isFactoryPoolCheckoutRemoved: async () => false,
  verifiedFactoryPoolRegistration: async () => {},
  releaseFactoryPoolPath: async () => {},
}));

async function racePoolResize(scheduler: fc.Scheduler, parked: number, raisedCapacity: number) {
  const projectKey = "factory-project";
  const slots = new Map<string, FactoryWorktreePoolSlot>();
  for (let i = 0; i < parked; i++) {
    const path = `/worktrees/${i}/checkout`;
    slots.set(path, { projectKey, path, state: "idle", revision: 3, checkoutIdentity: path });
  }
  let capacity = 0;
  let repositoryReads = 0;
  const unauthorized: string[] = [];
  const store: FactoryWorktreePoolStore = {
    list: () => [...slots.values()],
    read: (path) => slots.get(path),
    readLeaseForThread: () => undefined,
    recoveryCandidates: () => [],
    claim: () => undefined,
    change: (current, change) => {
      if (slots.get(current.path)?.revision !== current.revision) return;
      const next = changeFactoryWorktreePoolSlot(current, change);
      if (!next) return;
      if (change.state === "resetting" && change.discard) {
        const parkedOrLeased = [...slots.values()].filter((slot) => !slot.discard && slot.state !== "dirty_quarantined").length;
        if (parkedOrLeased <= capacity) unauthorized.push(current.path);
      }
      slots.set(current.path, next);
      return next;
    },
    evict: (slot) => slots.delete(slot.path),
  };
  const pool = createFactoryWorktreePool({
    store,
    readPolicy: async () => {
      repositoryReads++;
      await scheduler.schedule(Promise.resolve(), "checkout repository lookup");
      return { cwd: "/repository", capacity: 0 };
    },
    readDeliveryRemote: async () => null,
    readCapacity: () => capacity,
    allocatePath: async () => { throw new Error("Unexpected allocation"); },
    prepareReusedCheckout: async () => {},
    archiveOwner: async () => ({ ownerMissing: false }),
    releaseCheckout: async () => {},
    discardUnownedCheckout: async () => {},
    assertAuthority: () => {},
    shouldRecover: async () => false,
    reportQuarantine: () => {},
  });
  const shrink = pool.trim(projectKey, 0);
  const resize = scheduler.schedule(Promise.resolve(), "operator raises saved capacity").then(async () => {
    capacity = raisedCapacity;
    await pool.trim(projectKey, raisedCapacity);
  });
  let done = false;
  const pending = Promise.all([shrink, resize]).finally(() => { done = true; });
  await drainSchedulerUntil(scheduler, () => done);
  await pending;
  expect(unauthorized).toEqual([]);
  expect(slots.size).toBeLessThanOrEqual(raisedCapacity);
  expect(repositoryReads).toBeLessThanOrEqual(2); // At most one repository lookup per resize.
}

it("keeps the idle slot when the saved capacity increases before discard admission", async () => {
  await racePoolResize(fc.schedulerFor([2, 1]), 1, 1);
});

it("admits each asynchronous discard against the current capacity and outstanding removals", async () => {
  await fc.assert(fc.asyncProperty(
    fc.scheduler(),
    fc.integer({ min: 1, max: 8 }),
    fc.integer({ min: 1, max: 8 }),
    racePoolResize,
  ), { numRuns: dstRunCount(10) });
});
