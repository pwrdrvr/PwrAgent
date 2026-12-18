import {
  threadDependencyOperatorHeldIndexes,
  type CompactionRecoveryProtection,
  type ThreadDependency,
} from "@pwragent/shared/contracts/thread-dependencies";
import type { ThreadDependencyStorage } from "../../storage/desktop-runtime-storage";

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** An in-memory `ThreadDependencyStorage` for coordinator models: compare-and-swap on JSON equality, no SQLite. */
export class MemoryThreadDependencyStore implements ThreadDependencyStorage {
  readonly rows = new Map<string, ThreadDependency>();
  readonly archivedThreads = new Set<string>();
  readonly lockedThreads = new Set<string>();

  private threadKey(backend: string, threadId: string): string {
    return `${backend}:${threadId}`;
  }

  deliveryReviewConsumers(): Array<{ backend: string; threadId: string }> {
    const seen = new Map<string, { backend: string; threadId: string }>();
    for (const item of this.active()) {
      if (item.status === "dispatching" && item.error) seen.set(JSON.stringify([item.backend, item.threadId]), { backend: item.backend, threadId: item.threadId });
    }
    return [...seen.values()];
  }

  operatorBlockedConsumers(): Array<{ backend: string; threadId: string }> {
    const seen = new Map<string, { backend: string; threadId: string }>();
    for (const item of this.active()) {
      if (threadDependencyOperatorHeldIndexes(item).length) {
        seen.set(JSON.stringify([item.backend, item.threadId]), { backend: item.backend, threadId: item.threadId });
      }
    }
    return [...seen.values()];
  }

  activeConsumers(): Array<{ backend: string; threadId: string }> {
    const seen = new Map<string, { backend: string; threadId: string }>();
    for (const item of this.active()) seen.set(JSON.stringify([item.backend, item.threadId]), { backend: item.backend, threadId: item.threadId });
    return [...seen.values()];
  }

  active(): ThreadDependency[] {
    return [...this.rows.values()]
      .filter((item) => item.status === "waiting" || item.status === "ready" || item.status === "dispatching")
      .map(clone);
  }

  hasUncertainDelivery(backend: string, threadId: string): boolean {
    return [...this.rows.values()].some(
      (item) => item.backend === backend && item.threadId === threadId && item.status === "dispatching" && Boolean(item.error),
    );
  }

  activeMergeHolds(): ThreadDependency[] {
    return [...this.rows.values()]
      .filter((item) => (item.status === "waiting" || item.status === "ready") && item.holdMerge === true)
      .map(clone);
  }

  list(backend: string, threadId: string): ThreadDependency[] {
    return [...this.rows.values()]
      .filter((item) => item.backend === backend && item.threadId === threadId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(clone);
  }

  listWithCondition(
    backend: string,
    threadId: string,
    when: ThreadDependency["conditions"][number]["when"],
  ): ThreadDependency[] {
    return [...this.rows.values()]
      .filter(
        (item) =>
          item.backend === backend
          && item.threadId === threadId
          && item.conditions.some((condition) => condition.when === when),
      )
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(clone);
  }

  listPendingWakes(backend: string, threadId: string, endedLimit: number): ThreadDependency[] {
    const active = [...this.rows.values()]
      .filter((item) => item.backend === backend && item.threadId === threadId && (item.status === "waiting" || item.status === "ready"))
      .sort((a, b) => a.createdAt - b.createdAt);
    if (endedLimit === 0) return active.map(clone);
    const ended = [...this.rows.values()]
      .filter((item) => item.backend === backend && item.threadId === threadId && (item.status === "delivered" || item.status === "cancelled" || item.status === "dismissed"))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, endedLimit);
    return [...active, ...ended].map(clone);
  }

  dependents(backend: string, threadId: string): ThreadDependency[] {
    return this.active().filter((item) =>
      item.conditions.some((condition) => condition.backend === backend && condition.threadId === threadId),
    );
  }

  get(backend: string, threadId: string, id: string): ThreadDependency | undefined {
    const row = this.rows.get(id);
    if (!row || row.backend !== backend || row.threadId !== threadId) return undefined;
    return clone(row);
  }

  hasDeliveryReceipt(): boolean {
    return false;
  }

  compactionRecoveryProtection(): CompactionRecoveryProtection {
    return {
      attemptsInWindow: 0,
    };
  }

  isCompactionRecoveryReserved(): boolean {
    return true;
  }

  admitCompactionRecovery(): boolean {
    return true;
  }

  claimCompactionRecovery(previous: ThreadDependency, claim: ThreadDependency): "claimed" | "lost" | "cooldown" | "suspended" {
    return this.replace(previous, claim) ? "claimed" : "lost";
  }

  rearmCompactionRecovery(): void {}

  register(candidate: ThreadDependency): ThreadDependency {
    return this.registerReplacing(candidate, () => false).dependency;
  }

  registerReplacing(
    candidate: ThreadDependency,
    supersedes: (existing: ThreadDependency) => boolean,
  ): { dependency: ThreadDependency; superseded: ThreadDependency[] } {
    const superseded: ThreadDependency[] = [];
    for (const existing of [...this.rows.values()]) {
      if (existing.status !== "waiting" && existing.status !== "ready") continue;
      if (supersedes(existing)) {
        const cancelled: ThreadDependency = { ...existing, status: "cancelled", updatedAt: candidate.createdAt };
        this.rows.set(existing.id, cancelled);
        superseded.push(clone(cancelled));
      }
    }
    this.rows.set(candidate.id, clone(candidate));
    return { dependency: clone(candidate), superseded };
  }

  isConsumerArchived(target: Pick<ThreadDependency, "backend" | "threadId">): boolean {
    return this.archivedThreads.has(this.threadKey(target.backend, target.threadId));
  }

  isConsumerLocked(target: Pick<ThreadDependency, "backend" | "threadId">): boolean {
    return this.lockedThreads.has(this.threadKey(target.backend, target.threadId));
  }

  retireForArchivedThread(target: Pick<ThreadDependency, "backend" | "threadId">, now: number): ThreadDependency[] {
    const retired: ThreadDependency[] = [];
    for (const row of [...this.rows.values()]) {
      if (
        row.backend === target.backend
        && row.threadId === target.threadId
        && (row.status === "waiting" || row.status === "ready" || row.status === "dispatching")
      ) {
        const next: ThreadDependency = { ...row, status: "cancelled", updatedAt: now };
        this.rows.set(row.id, next);
        retired.push(clone(next));
      }
    }
    return retired;
  }

  transaction<T>(fn: () => T): T {
    return fn();
  }

  replace(previous: ThreadDependency, next: ThreadDependency): boolean {
    const current = this.rows.get(previous.id);
    if (!current || JSON.stringify(current) !== JSON.stringify(previous)) return false;
    this.rows.set(previous.id, clone(next));
    return true;
  }

  cancel(backend: string, threadId: string, id: string, now: number): ThreadDependency {
    const item = this.get(backend, threadId, id);
    if (!item) throw new Error("Dependency not found for this thread.");
    if (item.status === "cancelled") return item;
    if (item.status === "dispatching" || item.status === "delivered") {
      throw new Error("The continuation has already been admitted and cannot be cancelled here.");
    }
    const next: ThreadDependency = { ...item, status: "cancelled", updatedAt: now };
    this.rows.set(id, next);
    return clone(next);
  }

  dismiss(backend: string, threadId: string, id: string, now: number): ThreadDependency {
    return this.dismissMany(backend, threadId, [id], now)[0]!;
  }

  dismissMany(backend: string, threadId: string, ids: readonly string[], now: number): ThreadDependency[] {
    return ids.map((id) => {
      const item = this.get(backend, threadId, id);
      if (!item || item.status !== "dispatching" || !item.error) {
        throw new Error("Only an uncertain delivery can be dismissed after review.");
      }
      const next: ThreadDependency = { ...item, status: "dismissed", updatedAt: now };
      this.rows.set(id, next);
      return clone(next);
    });
  }
}
