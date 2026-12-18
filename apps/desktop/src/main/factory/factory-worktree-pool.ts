import type { FactoryWorktreePoolSlot, FactoryWorktreePoolStore } from "@pwragent/owner-core/factory-worktree-pool";
import type { FactoryWorktreePoolSnapshot } from "@pwragent/shared/factory-delivery-loop";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { PreparedLaunchpadWorkspace } from "../app-server/git-directory-service";
import { measureMaintenanceAllocation } from "../app-server/maintenance-disk-usage";
import {
  createFactoryPoolCheckout,
  factoryPoolBranchExists,
  factoryPoolRootIdentity,
  isFactoryPoolCheckoutRemoved,
  prepareFactoryPoolCheckout,
  readFactoryPoolRepository,
  releaseFactoryPoolPath,
  resetFactoryPoolCheckout,
  resolveFactoryPoolBase,
  verifiedFactoryPoolRegistration,
} from "./factory-worktree-pool-git";

type ReleaseCheckout = (
  slot: FactoryWorktreePoolSlot,
  recycle: (assertExclusive: () => void, verifySnapshot: () => Promise<void>) => Promise<void>,
  snapshotFailed: (error: unknown) => void,
) => Promise<void>;

interface FactoryWorktreePoolOptions {
  store: FactoryWorktreePoolStore;
  readPolicy: (projectKey: string) => Promise<{ cwd: string; capacity: number; baseRef?: string } | undefined>;
  /** The remote Factory delivers through, or null for Local delivery. Rejects when it cannot be read. */
  readDeliveryRemote: (projectKey: string) => Promise<string | null>;
  readCapacity: (projectKey: string, policyCapacity: number) => number;
  allocatePath: (repository: string, backend: AppServerBackendKind) => Promise<string>;
  prepareReusedCheckout: (slot: FactoryWorktreePoolSlot, prepare: (assertExclusive: () => void) => Promise<void>) => Promise<void>;
  archiveOwner: (slot: FactoryWorktreePoolSlot) => Promise<{ ownerMissing: boolean }>;
  releaseCheckout: ReleaseCheckout;
  discardUnownedCheckout: (slot: FactoryWorktreePoolSlot, assertCurrent: () => void, verifyCheckout: () => Promise<unknown>) => Promise<void>;
  assertAuthority: () => void;
  shouldRecover: (slot: FactoryWorktreePoolSlot) => Promise<boolean>;
  reportQuarantine: (slot: FactoryWorktreePoolSlot, error: unknown) => void;
}

export function createFactoryWorktreePool(options: FactoryWorktreePoolOptions) {
  const { store } = options;
  const operations = new Map<string, Promise<void>>();
  const inspections = new Map<string, Promise<FactoryWorktreePoolSnapshot>>();

  const { assertAuthority } = options;

  function quarantine(slot: FactoryWorktreePoolSlot, error: unknown): void {
    assertAuthority();
    if (store.change(slot, { state: "dirty_quarantined" })) options.reportQuarantine(slot, error);
  }

  function exceedsCapacity(projectKey: string, capacity: number): boolean {
    return store.list(projectKey).filter((slot) => slot.state !== "dirty_quarantined" && !slot.discard).length > capacity;
  }

  async function claim(input: {
    projectKey: string; issueId: string; branch: string; backend: AppServerBackendKind;
  }): Promise<{ workspace: PreparedLaunchpadWorkspace; bind: (threadId: string) => void } | undefined> {
    assertAuthority();
    const policy = await options.readPolicy(input.projectKey);
    if (!policy) return;
    assertAuthority();
    const initialCapacity = options.readCapacity(input.projectKey, policy.capacity);
    let rows = store.list(input.projectKey);
    if (rows.filter((slot) => slot.state !== "dirty_quarantined").length > initialCapacity) {
      await trim(input.projectKey, initialCapacity).catch(() => {});
      assertAuthority();
      rows = store.list(input.projectKey);
    }
    if (!initialCapacity) return;
    const available = rows.filter((slot) => slot.state !== "dirty_quarantined");
    if (available.some((slot) => slot.issueId === input.issueId)) {
      throw new Error("This Factory issue already owns a worktree pool slot.");
    }
    if (rows.length - available.length >= 8
      || (!available.some((slot) => slot.state === "idle") && available.length >= initialCapacity)) return;
    const repository = await readFactoryPoolRepository(policy.cwd);
    if (await factoryPoolBranchExists(repository, input.branch)) return;
    const allocated = await options.allocatePath(repository, input.backend);
    let slot: FactoryWorktreePoolSlot | undefined;
    try {
      const rootIdentity = await factoryPoolRootIdentity(allocated);
      assertAuthority();
      const latestPolicy = await options.readPolicy(input.projectKey);
      if (!latestPolicy) return;
      assertAuthority();
      const currentCapacity = () => options.readCapacity(input.projectKey, latestPolicy.capacity);
      const capacity = currentCapacity();
      if (!capacity) return;
      const available = store.list(input.projectKey).filter((entry) => entry.state !== "dirty_quarantined");
      if (available.length >= capacity && !available.some((entry) => entry.state === "idle" && entry.rootIdentity === rootIdentity)) {
        const obsolete = available.find((entry) => entry.state === "idle" && entry.rootIdentity !== rootIdentity);
        if (obsolete) await runExclusive(obsolete, () => discard(obsolete, repository)).catch(() => {});
      }
      assertAuthority();
      slot = store.claim({ ...input, path: allocated, capacity: currentCapacity(), rootIdentity });
    } finally {
      if (slot?.path !== allocated) await releaseFactoryPoolPath(allocated);
    }
    if (!slot) return;
    try {
      const base = await resolveFactoryPoolBase(
        repository, policy.baseRef, await options.readDeliveryRemote(input.projectKey),
      );
      const reused = Boolean(slot.checkoutIdentity);
      const identity = slot.checkoutIdentity ?? await createFactoryPoolCheckout(repository, slot.path, base, assertAuthority);
      assertAuthority();
      if (!slot.checkoutIdentity) {
        const registered = store.change(slot, { state: "leased", checkoutIdentity: identity });
        if (!registered) throw new Error("Factory pool claim changed during registration.");
        slot = registered;
      }
      const lease = slot;
      const prepare = async (assertExclusive: () => void) => {
        await prepareFactoryPoolCheckout({
          repository, checkout: lease.path, identity, base, branch: input.branch,
          assertCurrent: () => { assertAuthority(); assertExclusive(); },
        });
      };
      if (reused) await options.prepareReusedCheckout(lease, prepare);
      else await prepare(assertAuthority);
      return {
        workspace: {
          cwd: lease.path,
          repositoryPath: repository,
          workMode: "worktree",
          rollback: async () => quarantine(lease, new Error("Thread creation did not settle.")),
        },
        bind: (threadId) => {
          assertAuthority();
          if (!store.change(lease, { state: "leased", checkoutIdentity: identity, threadId })) {
            throw new Error("Factory pool claim changed before thread admission.");
          }
        },
      };
    } catch (error) {
      quarantine(slot, error);
      return;
    }
  }

  function runExclusive(slot: FactoryWorktreePoolSlot, work: () => Promise<void>): Promise<void> {
    const pending = operations.get(slot.path);
    if (pending) return pending;
    const operation = work().finally(() => { operations.delete(slot.path); });
    operations.set(slot.path, operation);
    return operation;
  }

  async function completeDiscard(slot: FactoryWorktreePoolSlot, repository: string): Promise<void> {
    try {
      assertAuthority();
      if (await isFactoryPoolCheckoutRemoved(repository, slot.path, slot.rootIdentity)) {
        if (slot.threadId) await options.archiveOwner(slot);
      } else {
        const verifyCheckout = () => {
          if (!slot.checkoutIdentity) throw new Error("The pool checkout registration is unknown.");
          return verifiedFactoryPoolRegistration(repository, slot.path, slot.checkoutIdentity);
        };
        if (slot.threadId) {
          await verifyCheckout();
          await options.releaseCheckout(slot, async () => {}, (error) => { throw error; });
        }
        await options.discardUnownedCheckout(slot, assertAuthority, verifyCheckout);
      }
      assertAuthority();
      await releaseFactoryPoolPath(slot.path);
      assertAuthority();
      store.evict(slot);
    } catch (error) {
      quarantine(slot, error);
      throw error;
    }
  }

  async function discard(slot: FactoryWorktreePoolSlot, repository: string): Promise<void> {
    assertAuthority();
    const resetting = store.change(slot, { state: "resetting", discard: true });
    if (resetting) await completeDiscard(resetting, repository);
  }

  async function finish(slot: FactoryWorktreePoolSlot): Promise<void> {
    let trimCapacity: number | undefined;
    await runExclusive(slot, async () => {
      assertAuthority();
      const current = store.read(slot.path);
      if (!current || current.revision !== slot.revision
        || (current.state !== "leased" && current.state !== "resetting")) return;
      if (current.state === "resetting" && current.discard) {
        const policy = await options.readPolicy(current.projectKey);
        if (!policy) throw new Error("The Factory project is no longer available.");
        await completeDiscard(current, await readFactoryPoolRepository(policy.cwd));
        return;
      }
      if (!current.threadId || !current.checkoutIdentity) {
        quarantine(current, new Error("The pool checkout's previous thread or Git registration could not be verified."));
        if (current.threadId) await options.archiveOwner(current);
        return;
      }
      const { checkoutIdentity, path: checkout, branch } = current;
      const policy = await options.readPolicy(current.projectKey);
      if (!policy) throw new Error("The Factory project is no longer available.");
      const repository = await readFactoryPoolRepository(policy.cwd);
      try {
        await verifiedFactoryPoolRegistration(repository, checkout, checkoutIdentity);
      } catch (error) {
        quarantine(current, error);
        await options.archiveOwner(current);
        return;
      }
      assertAuthority();
      const capacity = options.readCapacity(current.projectKey, policy.capacity);
      const shrink = current.state === "leased" && exceedsCapacity(current.projectKey, capacity);
      if (shrink) {
        const resetting = store.change(current, { state: "resetting", discard: true });
        if (resetting) await completeDiscard(resetting, repository);
        return;
      }
      await options.releaseCheckout(current, async (assertExclusive, verifySnapshot) => {
        const assertCurrent = () => {
          assertAuthority();
          assertExclusive();
        };
        assertCurrent();
        const resetting = current.state === "resetting" ? current : store.change(current, { state: "resetting" });
        if (!resetting) return;
        try {
          const base = await resolveFactoryPoolBase(
            repository, policy.baseRef, await options.readDeliveryRemote(current.projectKey),
          );
          await resetFactoryPoolCheckout({
            repository, checkout, identity: checkoutIdentity, base, branch, assertExclusive: assertCurrent, verifySnapshot,
          });
          assertCurrent();
          if (store.change(resetting, { state: "idle" })) {
            // A resize can run while archive admission or the base fetch is pending.
            const capacity = options.readCapacity(current.projectKey, policy.capacity);
            if (exceedsCapacity(current.projectKey, capacity)) trimCapacity = capacity;
          }
        } catch (error) {
          quarantine(resetting, error);
        }
      }, (error) => quarantine(current, error));
    });
    if (trimCapacity !== undefined) await trim(slot.projectKey, trimCapacity);
  }

  async function trim(projectKey: string, capacity: number, purge = false): Promise<void> {
    assertAuthority();
    const slots = store.list(projectKey);
    let repository: Promise<{ cwd: string; repoCapacity: number }> | undefined;
    const readRepository = async () => {
      const policy = await options.readPolicy(projectKey);
      if (!policy) throw new Error("The Factory project is no longer available.");
      return { cwd: await readFactoryPoolRepository(policy.cwd), repoCapacity: policy.capacity };
    };
    const eligible = (slot: FactoryWorktreePoolSlot, capacity: number) => slot.state === "idle"
      ? purge || exceedsCapacity(projectKey, capacity)
      : slot.state === "dirty_quarantined" && (purge || capacity === 0);
    let failure: unknown;
    for (const candidate of slots.toReversed()) {
      assertAuthority();
      if (candidate.state === "resetting" && (purge || exceedsCapacity(projectKey, capacity))) {
        await operations.get(candidate.path)?.catch((error) => { failure ??= error; });
        assertAuthority();
      }
      const slot = store.read(candidate.path);
      if (!slot || !eligible(slot, capacity)) continue;
      await runExclusive(slot, async () => {
        const { cwd, repoCapacity } = await (repository ??= readRepository());
        assertAuthority();
        if (eligible(slot, options.readCapacity(projectKey, repoCapacity))) await discard(slot, cwd);
      }).catch((error) => { failure ??= error; });
    }
    if (failure !== undefined) throw failure;
  }

  return {
    claim,
    boundLease(projectKey: string, issueId: string): FactoryWorktreePoolSlot | undefined {
      return store.list(projectKey).find((slot) => slot.state === "leased" && slot.issueId === issueId && slot.threadId);
    },
    async finishThread(projectKey: string, threadId: string): Promise<boolean> {
      const slot = store.list(projectKey).find((entry) => entry.threadId === threadId);
      if (!slot) return false;
      if (slot.state === "dirty_quarantined") await options.archiveOwner(slot);
      else await finish(slot);
      return true;
    },
    async finishArchivedThread(threadId: string): Promise<void> {
      const slot = store.readLeaseForThread(threadId);
      if (slot) await finish(slot);
    },
    async reconcile(): Promise<void> {
      assertAuthority();
      for (const slot of store.recoveryCandidates()) {
        assertAuthority();
        try {
          if (await options.shouldRecover(slot)) await finish(slot);
        } catch (error) {
          // Busy or unverifiable owners keep their lease for a later terminal cleanup.
          options.reportQuarantine(slot, error);
        }
      }
    },
    trim,
    summary(projectKey: string): FactoryWorktreePoolSnapshot {
      return { slots: store.list(projectKey).map(({ path, state }) => ({ path, state })) };
    },
    async inspect(projectKey: string): Promise<FactoryWorktreePoolSnapshot> {
      const pending = inspections.get(projectKey);
      if (pending) return await pending;
      const inspection = (async () => {
        const slots: FactoryWorktreePoolSnapshot["slots"] = [];
        for (const slot of store.list(projectKey)) {
          const measurement = await measureMaintenanceAllocation(slot.path, AbortSignal.timeout(3000));
          slots.push({ state: slot.state, path: slot.path, bytes: measurement?.allocatedBytes });
        }
        return { slots };
      })().finally(() => { inspections.delete(projectKey); });
      inspections.set(projectKey, inspection);
      return await inspection;
    },
  };
}
