import path from "node:path";
import { canonicalWorktreePaths } from "../app-server/archive-worktree-references";
import type { FactoryDeliveryLoopStore } from "@pwragent/owner-core/factory-delivery-loop";
import type { FactoryWorktreePoolSlot } from "@pwragent/owner-core/factory-worktree-pool";
import type { ParsedFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { FACTORY_DELIVERY_LOOP_TERMINAL_STATES } from "@pwragent/shared/factory-delivery-loop";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { getMainLogger } from "../log";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import { createFactoryWorktreePoolStorage } from "../storage/factory-admission-storage";
import { isMissingOrArchivedThreadError, projectDirFromKey } from "./factory-delivery-loop-wiring";
import { createFactoryWorktreePool } from "./factory-worktree-pool";

const mainLog = getMainLogger("pwragent:factory-worktree-pool");

export function factoryPoolPathLookup(store: Pick<ReturnType<typeof createFactoryWorktreePoolStorage>, "hasSlots" | "hasCanonicalPath">) {
  return async (worktreePath: string): Promise<boolean> => {
    if (!path.isAbsolute(worktreePath) || !store.hasSlots()) return false;
    return store.hasCanonicalPath(worktreePath)
      || store.hasCanonicalPath(await canonicalWorktreePaths()(worktreePath));
  };
}

export function wireFactoryWorktreePool({ registry, deliveryLoopStore, readRepoPolicy, readDeliveryRemote, leaseHeld }: {
  registry: Pick<DesktopBackendRegistry, "allocateFactoryPoolPath" | "archiveThread" | "onEvent" | "readThread"
    | "discardUnownedFactoryCheckout" | "prepareUnownedFactoryCheckout" | "recycleFactoryCheckout" | "setFactoryPoolPathLookup" | "threadArchiveBusy">;
  deliveryLoopStore: FactoryDeliveryLoopStore;
  leaseHeld: () => boolean;
  readRepoPolicy?: (projectKey: string) => Promise<ParsedFactoryPolicy>;
  /** `origin` or another GitHub remote; null for Local delivery. */
  readDeliveryRemote: (projectKey: string) => Promise<string | null>;
}) {
  const poolStore = createFactoryWorktreePoolStorage();
  const assertAuthority = () => {
    if (!leaseHeld()) throw new Error("Factory worktree pool requires the active owner profile lease.");
  };
  const archiveOwner = async (slot: FactoryWorktreePoolSlot) => {
    assertAuthority();
    if (!slot.threadId) throw new Error("The Factory checkout has no owning thread.");
    const parsed = parseThreadUrl(slot.threadId);
    const ref = { backend: parsed?.backend ?? "codex" as const, threadId: parsed?.threadId ?? slot.threadId };
    const overlay = await getDesktopOverlayStore().getThreadOverlayState(ref);
    if (overlay?.archiveRetentionStartedAt === undefined && overlay?.archiveTombstonedAt === undefined) {
      assertAuthority();
      try {
        await registry.archiveThread({ ...ref, preserveWorktrees: true, refuseBusy: true });
      } catch (error) {
        if (!isMissingOrArchivedThreadError(error)) throw error;
        return { ownerMissing: true, ref };
      }
    }
    return { ownerMissing: false, ref };
  };
  let recovery: Promise<void> | undefined;
  const pool = createFactoryWorktreePool({
    assertAuthority,
    archiveOwner,
    prepareReusedCheckout: async (slot, prepare) => await registry.prepareUnownedFactoryCheckout(slot.path, prepare),
    discardUnownedCheckout: async (slot, assertCurrent, verifyCheckout) =>
      await registry.discardUnownedFactoryCheckout(slot.path, assertCurrent, verifyCheckout),
    store: poolStore,
    readCapacity: (projectKey, policyCapacity) => deliveryLoopStore.readConfig(projectKey)?.worktreePoolSize ?? policyCapacity,
    readPolicy: async (projectKey) => {
      const cwd = projectDirFromKey(projectKey);
      if (!cwd) return undefined;
      const parsed = await readRepoPolicy?.(projectKey);
      return {
        cwd,
        capacity: parsed?.policy.worktreePoolSize ?? 0,
        baseRef: parsed?.policy.source.ref,
      };
    },
    readDeliveryRemote,
    allocatePath: async (repository, backend) => await registry.allocateFactoryPoolPath(repository, backend),
    shouldRecover: async (slot) => {
      if (!slot.threadId || slot.state === "resetting") return true;
      const issue = deliveryLoopStore.listIssues(slot.projectKey).find((entry) => entry.id === slot.issueId);
      if (issue && FACTORY_DELIVERY_LOOP_TERMINAL_STATES.has(issue.state)) return true;
      const parsed = parseThreadUrl(slot.threadId);
      const ref = { backend: parsed?.backend ?? "codex" as const, threadId: parsed?.threadId ?? slot.threadId };
      const overlay = await getDesktopOverlayStore().getThreadOverlayState(ref);
      if (overlay?.archiveRetentionStartedAt !== undefined || overlay?.archiveTombstonedAt !== undefined) return true;
      if (registry.threadArchiveBusy(ref)) return false;
      try {
        const thread = await registry.readThread({
          ...ref, includeTurns: false, limit: 0, countsAsActivity: false, allowProviderWake: false, preserveAutomaticArchive: true,
        });
        const status = thread.threadStatus ?? thread.replay.threadStatus;
        // Keep a known item's bound thread even if its first submit failed
        // before the delivery loop could save the owner.
        return !issue && (status === "idle" || status === "notLoaded") && !thread.pendingRequest;
      } catch (error) {
        if (isMissingOrArchivedThreadError(error)) return true;
        throw error;
      }
    },
    releaseCheckout: async (slot, recycle, snapshotFailed) => {
      const { ownerMissing, ref } = await archiveOwner(slot);
      assertAuthority();
      await registry.recycleFactoryCheckout(ref, slot.path, recycle, snapshotFailed, ownerMissing, slot.leasedAt);
    },
    reportQuarantine: (slot, error) => {
      mainLog.warn("Factory worktree pool checkout held", {
        projectKey: slot.projectKey,
        state: leaseHeld() ? poolStore.read(slot.path)?.state : undefined,
        path: slot.path,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  });
  registry.setFactoryPoolPathLookup(factoryPoolPathLookup(poolStore));
  // Startup and every first dispatch share the same recovery. No claim from
  // this runtime is admitted while recovery can see it as an unbound orphan.
  function recoverPool(): Promise<void> {
    if (!leaseHeld()) return Promise.resolve();
    return recovery ??= pool.reconcile().catch((error) => {
      recovery = undefined;
      mainLog.warn("Factory worktree pool startup recovery failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
  const unsubscribe = registry.onEvent((event) => {
    if (event.notification.method !== "thread/archived" || !leaseHeld()) return;
    const { threadId } = event.notification.params;
    if (!threadId) return;
    const taskRef = event.backend === "codex" ? threadId : buildThreadUrl({ backend: event.backend, threadId });
    void recoverPool().then(async () => {
      if (leaseHeld()) await pool.finishArchivedThread(taskRef);
    }).catch((error) => {
      mainLog.warn("Factory archive left the pool checkout held", {
        backend: event.backend, threadId, error: error instanceof Error ? error.message : String(error),
      });
    });
  });
  return { pool, recoverPool, unsubscribe };
}
