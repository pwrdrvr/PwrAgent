import type {
  FactoryDeliveryLoopAttemptCategory,
  FactoryDeliveryLoopIssueInput,
  FactoryDeliveryLoopTaskRole,
  FactoryExecutionLease,
  FactoryLeaseReclaimEntry,
  FactoryLeaseReclaimResult,
} from "@pwragent/shared/factory-delivery-loop";

export const DEFAULT_FACTORY_LEASE_TTL_MS = 10 * 60_000;
export const DEFAULT_FACTORY_LEASE_GRACE_MS = 2 * 60_000;
export const DEFAULT_FACTORY_LEASE_RECLAIM_LIMIT = 20;

export interface FactoryLeaseHeartbeatRecord {
  generation: number;
  lastHeartbeatAt: number;
  leaseExpiresAt: number;
}

/**
 * Strictly in-memory active-turn heartbeat extension tracker.
 *
 * SQLite Write-Budget Invariant:
 * Observing an active turn extends its lease deadline in memory with ZERO
 * SQLite commits and ZERO background timers. Durable persistence happens only
 * at lifecycle boundaries (acquire, completion/failure, explicit release, or
 * confirmed stale-lease reclamation).
 */
export class FactoryLeaseHeartbeatTracker {
  private readonly heartbeats = new Map<string, FactoryLeaseHeartbeatRecord>();

  private key(projectKey: string, issueId: string): string {
    return `${projectKey}\0${issueId}`;
  }

  get(projectKey: string, issueId: string, generation: number): FactoryLeaseHeartbeatRecord | undefined {
    const entry = this.heartbeats.get(this.key(projectKey, issueId));
    if (!entry || entry.generation !== generation) return undefined;
    return entry;
  }

  /**
   * Extends the lease deadline in memory using monotonic CAS on `generation`.
   * Ignores stale heartbeats for older generations or backward clock jumps.
   */
  recordHeartbeat(input: {
    projectKey: string;
    issueId: string;
    generation: number;
    now: number;
    ttlMs?: number;
  }): FactoryLeaseHeartbeatRecord | undefined {
    const ttlMs = Math.max(1_000, input.ttlMs ?? DEFAULT_FACTORY_LEASE_TTL_MS);
    const k = this.key(input.projectKey, input.issueId);
    const existing = this.heartbeats.get(k);
    if (existing && input.generation < existing.generation) {
      return undefined;
    }
    const nextExpiresAt = input.now + ttlMs;
    if (existing && existing.generation === input.generation) {
      const updated: FactoryLeaseHeartbeatRecord = {
        generation: input.generation,
        lastHeartbeatAt: Math.max(existing.lastHeartbeatAt, input.now),
        leaseExpiresAt: Math.max(existing.leaseExpiresAt, nextExpiresAt),
      };
      this.heartbeats.set(k, updated);
      return updated;
    }
    const created: FactoryLeaseHeartbeatRecord = {
      generation: input.generation,
      lastHeartbeatAt: input.now,
      leaseExpiresAt: nextExpiresAt,
    };
    this.heartbeats.set(k, created);
    return created;
  }

  clear(projectKey: string, issueId: string, expectedGeneration?: number): void {
    const k = this.key(projectKey, issueId);
    if (expectedGeneration !== undefined) {
      const existing = this.heartbeats.get(k);
      if (existing && existing.generation !== expectedGeneration) {
        return;
      }
    }
    this.heartbeats.delete(k);
  }

  clearProject(projectKey: string): void {
    const prefix = `${projectKey}\0`;
    for (const k of this.heartbeats.keys()) {
      if (k.startsWith(prefix)) {
        this.heartbeats.delete(k);
      }
    }
  }

  /** Computes the effective lease expiry combining persisted lease and in-memory heartbeat. */
  effectiveExpiresAt(projectKey: string, issueId: string, lease: FactoryExecutionLease): number {
    const live = this.get(projectKey, issueId, lease.generation);
    return live ? Math.max(lease.leaseExpiresAt, live.leaseExpiresAt) : lease.leaseExpiresAt;
  }
}

/**
 * Computes the next strictly monotonic lease generation for a work item.
 */
export function nextFactoryLeaseGeneration(
  issue: Pick<FactoryDeliveryLoopIssueInput, "leaseGeneration" | "executionLease">,
): number {
  const highest = Math.max(
    issue.leaseGeneration ?? 0,
    issue.executionLease?.generation ?? 0,
  );
  return highest + 1;
}

/**
 * CAS generation guard ensuring stale reapers or late completions from an
 * earlier lease generation can never clobber a newer lease.
 */
export function canMutateFactoryLease(
  currentLease: FactoryExecutionLease | undefined,
  expectedGeneration: number,
): boolean {
  return Boolean(currentLease && currentLease.generation === expectedGeneration);
}

/**
 * Acquires a fresh durable execution lease for a work item with a monotonically
 * increasing generation. Refuses if an unexpired lease is already held unless
 * `replaceExpiredOrReclaimed` is explicitly set.
 */
export function acquireFactoryExecutionLease(input: {
  projectKey: string;
  issue: Pick<FactoryDeliveryLoopIssueInput, "id" | "leaseGeneration" | "executionLease">;
  hostInstanceId: string;
  hostLabel?: string;
  machineId?: string;
  ownerProjectKey?: string;
  isContainedOutpost?: boolean;
  threadRef: string;
  worktreePath?: string;
  role: FactoryDeliveryLoopTaskRole;
  category: FactoryDeliveryLoopAttemptCategory | "preflight";
  refineryEpoch: number;
  now: number;
  ttlMs?: number;
  cpuCheckoutRequestId?: string;
  heartbeatTracker?: FactoryLeaseHeartbeatTracker;
  allowReplaceExisting?: boolean;
}): { ok: true; lease: FactoryExecutionLease; leaseGeneration: number } | { ok: false; reason: string } {
  const existing = input.issue.executionLease;
  if (existing && !input.allowReplaceExisting) {
    const effectiveExpiry = input.heartbeatTracker
      ? input.heartbeatTracker.effectiveExpiresAt(input.projectKey, input.issue.id, existing)
      : existing.leaseExpiresAt;
    if (effectiveExpiry > input.now) {
      return {
        ok: false,
        reason: `Work item already holds active lease generation ${existing.generation} on ${existing.hostLabel ?? existing.hostInstanceId} until ${effectiveExpiry}.`,
      };
    }
  }

  const generation = nextFactoryLeaseGeneration(input.issue);
  const ttlMs = Math.max(1_000, input.ttlMs ?? DEFAULT_FACTORY_LEASE_TTL_MS);
  const lease: FactoryExecutionLease = {
    generation,
    hostInstanceId: input.hostInstanceId,
    ...(input.hostLabel ? { hostLabel: input.hostLabel } : {}),
    ...(input.machineId ? { machineId: input.machineId } : {}),
    ...(input.ownerProjectKey ? { ownerProjectKey: input.ownerProjectKey } : {}),
    ...(input.isContainedOutpost !== undefined ? { isContainedOutpost: input.isContainedOutpost } : {}),
    threadRef: input.threadRef,
    ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
    role: input.role,
    category: input.category,
    refineryEpoch: input.refineryEpoch,
    acquiredAt: input.now,
    lastHeartbeatAt: input.now,
    leaseExpiresAt: input.now + ttlMs,
    ...(input.cpuCheckoutRequestId ? { cpuCheckoutRequestId: input.cpuCheckoutRequestId } : {}),
  };

  input.heartbeatTracker?.recordHeartbeat({
    projectKey: input.projectKey,
    issueId: input.issue.id,
    generation,
    now: input.now,
    ttlMs,
  });

  return { ok: true, lease, leaseGeneration: generation };
}

/**
 * Returns whether `lease` has exceeded its effective expiration plus grace
 * window, guarding cleanly against backward wall-clock jumps.
 */
export function isFactoryLeasePastGrace(input: {
  projectKey: string;
  issueId: string;
  lease: FactoryExecutionLease;
  now: number;
  graceMs?: number;
  heartbeatTracker?: FactoryLeaseHeartbeatTracker;
}): { pastGrace: boolean; expiredMs: number; effectiveExpiresAt: number } {
  const graceMs = Math.max(0, input.graceMs ?? DEFAULT_FACTORY_LEASE_GRACE_MS);
  const effectiveExpiresAt = input.heartbeatTracker
    ? input.heartbeatTracker.effectiveExpiresAt(input.projectKey, input.issueId, input.lease)
    : input.lease.leaseExpiresAt;
  const expiredMs = input.now - effectiveExpiresAt;
  return {
    pastGrace: input.now >= effectiveExpiresAt + graceMs,
    expiredMs,
    effectiveExpiresAt,
  };
}

export type FactoryLeaseRealityCheck =
  | { kind: "thread_active"; detail?: string }
  | { kind: "thread_completed"; detail?: string }
  | { kind: "pr_opened"; prNumber: number; prUrl?: string; detail?: string }
  | { kind: "abandoned"; reason: string; clearOwningThread?: boolean }
  | { kind: "uncertain"; reason: string };

export interface ReclaimStaleFactoryLeasesInput {
  projectKey: string;
  issues: readonly FactoryDeliveryLoopIssueInput[];
  now: number;
  ttlMs?: number;
  graceMs?: number;
  maxReclaim?: number;
  dryRun?: boolean;
  heartbeatTracker?: FactoryLeaseHeartbeatTracker;
  /**
   * Owner & forge reality oracle invoked ONLY for leases past grace expiry.
   * Must verify whether the owning thread is still running or already opened a PR
   * before permitting reclamation.
   */
  checkOwnerAndForgeReality: (
    issue: FactoryDeliveryLoopIssueInput,
    lease: FactoryExecutionLease,
  ) => Promise<FactoryLeaseRealityCheck>;
  /** Optional hook to release a physical-machine CPU checkout after confirmed reclaim. */
  releaseCpuCheckout?: (lease: FactoryExecutionLease) => Promise<void>;
}

/**
 * Bounded stale-lease reaper (Beads `LeaseReclaimer` semantics):
 * - Inspects at most `maxReclaim` expired-past-grace leases per pass.
 * - Verifies owner/forge reality before reclaiming:
 *   - Healthy active turn -> extends lease in-memory (0 SQLite writes), never stolen.
 *   - Already-opened PR -> clears lease without retrying/duplicating builder worktree.
 *   - Completed turn -> leaves settlement to normal tick reconciliation.
 *   - Uncertain probe -> fails closed (never steals lease on transient error).
 *   - Confirmed abandoned -> reclaims with CAS generation check (preserving monotonic
 *     `leaseGeneration` and recording an infra-classified cancelled/failed task so
 *     attempt budgets refund cleanly).
 * - In `dryRun` mode: mutates zero issues, invokes zero CPU release hooks, and
 *   causes zero SQLite writes.
 */
export async function reclaimStaleFactoryLeases(
  input: ReclaimStaleFactoryLeasesInput,
): Promise<{
  issues: FactoryDeliveryLoopIssueInput[];
  mutatedIssues: FactoryDeliveryLoopIssueInput[];
  result: FactoryLeaseReclaimResult;
}> {
  const dryRun = input.dryRun === true;
  const maxReclaim = Math.max(1, Math.min(100, input.maxReclaim ?? DEFAULT_FACTORY_LEASE_RECLAIM_LIMIT));
  const ttlMs = Math.max(1_000, input.ttlMs ?? DEFAULT_FACTORY_LEASE_TTL_MS);
  const entries: FactoryLeaseReclaimEntry[] = [];
  const nextIssues = [...input.issues];
  const mutatedIssues: FactoryDeliveryLoopIssueInput[] = [];

  let inspected = 0;
  let reclaimedCount = 0;
  let extendedCount = 0;
  let settledPrCount = 0;
  let uncertainCount = 0;

  for (let i = 0; i < nextIssues.length; i += 1) {
    const issue = nextIssues[i]!;
    const lease = issue.executionLease;
    if (!lease) continue;

    const expiry = isFactoryLeasePastGrace({
      projectKey: input.projectKey,
      issueId: issue.id,
      lease,
      now: input.now,
      graceMs: input.graceMs,
      heartbeatTracker: input.heartbeatTracker,
    });
    if (!expiry.pastGrace) continue;
    if (inspected >= maxReclaim) break;
    inspected += 1;

    // If an open/merged PR is already observed on the issue snapshot, settle cleanly
    // without touching the builder or creating a duplicate worktree.
    if (issue.pr && (issue.pr.state === "open" || issue.pr.state === "merged") && lease.category === "implement") {
      settledPrCount += 1;
      entries.push({
        issueId: issue.id,
        issueKey: issue.key,
        leaseGeneration: lease.generation,
        hostInstanceId: lease.hostInstanceId,
        ...(lease.hostLabel ? { hostLabel: lease.hostLabel } : {}),
        threadRef: lease.threadRef,
        disposition: "settled_pr_opened",
        reason: `PR #${issue.pr.number} is already ${issue.pr.state}; releasing expired implement lease without duplicate retry.`,
        expiredMs: expiry.expiredMs,
      });
      if (!dryRun) {
        input.heartbeatTracker?.clear(input.projectKey, issue.id, lease.generation);
        if (input.releaseCpuCheckout) {
          await input.releaseCpuCheckout(lease).catch(() => undefined);
        }
        const cleared = clearLeaseWithoutStealingWorktree(issue, lease, input.now);
        nextIssues[i] = cleared;
        mutatedIssues.push(cleared);
      }
      continue;
    }

    let reality: FactoryLeaseRealityCheck;
    try {
      reality = await input.checkOwnerAndForgeReality(issue, lease);
    } catch (error) {
      reality = {
        kind: "uncertain",
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    // Re-check CAS generation in case the issue's lease changed while reality probe ran.
    if (!canMutateFactoryLease(nextIssues[i]?.executionLease, lease.generation)) {
      continue;
    }

    if (reality.kind === "thread_active") {
      extendedCount += 1;
      if (!dryRun) {
        // Strictly in-memory heartbeat extension -> 0 SQLite commits.
        input.heartbeatTracker?.recordHeartbeat({
          projectKey: input.projectKey,
          issueId: issue.id,
          generation: lease.generation,
          now: input.now,
          ttlMs,
        });
      }
      entries.push({
        issueId: issue.id,
        issueKey: issue.key,
        leaseGeneration: lease.generation,
        hostInstanceId: lease.hostInstanceId,
        ...(lease.hostLabel ? { hostLabel: lease.hostLabel } : {}),
        threadRef: lease.threadRef,
        disposition: "extended_active",
        reason: reality.detail ?? "Owning thread is still actively running; extended lease in memory.",
        expiredMs: expiry.expiredMs,
      });
      continue;
    }

    if (reality.kind === "pr_opened") {
      settledPrCount += 1;
      entries.push({
        issueId: issue.id,
        issueKey: issue.key,
        leaseGeneration: lease.generation,
        hostInstanceId: lease.hostInstanceId,
        ...(lease.hostLabel ? { hostLabel: lease.hostLabel } : {}),
        threadRef: lease.threadRef,
        disposition: "settled_pr_opened",
        reason: reality.detail ?? `PR #${reality.prNumber} already opened; releasing lease without duplicate dispatch.`,
        expiredMs: expiry.expiredMs,
      });
      if (!dryRun) {
        input.heartbeatTracker?.clear(input.projectKey, issue.id, lease.generation);
        if (input.releaseCpuCheckout) {
          await input.releaseCpuCheckout(lease).catch(() => undefined);
        }
        const cleared = clearLeaseWithoutStealingWorktree(issue, lease, input.now);
        nextIssues[i] = cleared;
        mutatedIssues.push(cleared);
      }
      continue;
    }

    if (reality.kind === "thread_completed") {
      entries.push({
        issueId: issue.id,
        issueKey: issue.key,
        leaseGeneration: lease.generation,
        hostInstanceId: lease.hostInstanceId,
        ...(lease.hostLabel ? { hostLabel: lease.hostLabel } : {}),
        threadRef: lease.threadRef,
        disposition: "skipped_completed",
        reason: reality.detail ?? "Owning thread already completed; deferring to normal settlement.",
        expiredMs: expiry.expiredMs,
      });
      continue;
    }

    if (reality.kind === "uncertain") {
      uncertainCount += 1;
      entries.push({
        issueId: issue.id,
        issueKey: issue.key,
        leaseGeneration: lease.generation,
        hostInstanceId: lease.hostInstanceId,
        ...(lease.hostLabel ? { hostLabel: lease.hostLabel } : {}),
        threadRef: lease.threadRef,
        disposition: "held_uncertain",
        reason: `Holding expired lease fail-closed because reality check was uncertain: ${reality.reason}`,
        expiredMs: expiry.expiredMs,
      });
      continue;
    }

    // Confirmed abandoned past grace expiry.
    reclaimedCount += 1;
    entries.push({
      issueId: issue.id,
      issueKey: issue.key,
      leaseGeneration: lease.generation,
      hostInstanceId: lease.hostInstanceId,
      ...(lease.hostLabel ? { hostLabel: lease.hostLabel } : {}),
      threadRef: lease.threadRef,
      disposition: dryRun ? "would_reclaim" : "reclaimed",
      reason: reality.reason,
      expiredMs: expiry.expiredMs,
    });

    if (!dryRun) {
      input.heartbeatTracker?.clear(input.projectKey, issue.id, lease.generation);
      if (input.releaseCpuCheckout) {
        await input.releaseCpuCheckout(lease).catch(() => undefined);
      }
      const reclaimed = applyAbandonedLeaseReclaim(issue, lease, reality.reason, input.now, reality.clearOwningThread);
      nextIssues[i] = reclaimed;
      mutatedIssues.push(reclaimed);
    }
  }

  return {
    issues: nextIssues,
    mutatedIssues,
    result: {
      dryRun,
      evaluatedAt: input.now,
      inspected,
      reclaimedCount,
      extendedCount,
      settledPrCount,
      uncertainCount,
      entries,
    },
  };
}

function clearLeaseWithoutStealingWorktree(
  issue: FactoryDeliveryLoopIssueInput,
  lease: FactoryExecutionLease,
  now: number,
): FactoryDeliveryLoopIssueInput {
  const { executionLease: _removedLease, liveTask: _removedTask, ...rest } = issue;
  return {
    ...rest,
    leaseGeneration: Math.max(issue.leaseGeneration ?? 0, lease.generation),
    updatedAt: now,
  };
}

function applyAbandonedLeaseReclaim(
  issue: FactoryDeliveryLoopIssueInput,
  lease: FactoryExecutionLease,
  reason: string,
  now: number,
  clearOwningThread = true,
): FactoryDeliveryLoopIssueInput {
  const { executionLease: _removedLease, liveTask: prevLiveTask, ...rest } = issue;
  const reclaimedTask = prevLiveTask
    ? {
      ...prevLiveTask,
      status: "cancelled" as const,
      lastUpdatedAt: now,
      failureReason: `Lease reclaimed (gen ${lease.generation} on ${lease.hostLabel ?? lease.hostInstanceId}): ${reason}`,
      madeProgress: false,
    }
    : {
      taskId: lease.threadRef,
      runId: `${lease.threadRef}@lease-gen-${lease.generation}`,
      role: lease.role,
      category: lease.category,
      startedAt: lease.acquiredAt,
      lastUpdatedAt: now,
      status: "cancelled" as const,
      ...(lease.hostLabel ? { hostLabel: lease.hostLabel } : {}),
      hostInstanceId: lease.hostInstanceId,
      ...(lease.machineId ? { machineId: lease.machineId } : {}),
      ...(lease.ownerProjectKey ? { ownerProjectKey: lease.ownerProjectKey } : {}),
      ...(lease.isContainedOutpost !== undefined ? { isContainedOutpost: lease.isContainedOutpost } : {}),
      leaseGeneration: lease.generation,
      leaseExpiresAt: lease.leaseExpiresAt,
      failureReason: `Lease reclaimed (gen ${lease.generation} on ${lease.hostLabel ?? lease.hostInstanceId}): ${reason}`,
      madeProgress: false,
    };

  const next: FactoryDeliveryLoopIssueInput = {
    ...rest,
    leaseGeneration: Math.max(issue.leaseGeneration ?? 0, lease.generation),
    lastCompletedTask: reclaimedTask,
    updatedAt: now,
  };
  if (clearOwningThread && !issue.adoptedThread) {
    delete next.owningThreadId;
    delete next.owningWorktreePath;
  }
  return next;
}

export interface ReconcileRefineryHandoffInput {
  projectKey: string;
  newRefineryEpoch: number;
  issues: readonly FactoryDeliveryLoopIssueInput[];
  now: number;
  ttlMs?: number;
  graceMs?: number;
  heartbeatTracker?: FactoryLeaseHeartbeatTracker;
  checkOwnerAndForgeReality: (
    issue: FactoryDeliveryLoopIssueInput,
    lease: FactoryExecutionLease,
  ) => Promise<FactoryLeaseRealityCheck>;
  releaseCpuCheckout?: (lease: FactoryExecutionLease) => Promise<void>;
}

export interface ReconcileRefineryHandoffResult {
  issues: FactoryDeliveryLoopIssueInput[];
  mutatedIssues: FactoryDeliveryLoopIssueInput[];
  adoptedActiveCount: number;
  settledPrCount: number;
  reclaimedCount: number;
  heldUncertainCount: number;
  /** True only when all active leases were cleanly reconciled (no blocking uncertainty). */
  readyForAdmission: boolean;
}

/**
 * Reconciles existing active remote/local leases immediately upon Singleton
 * Refinery handoff/failover (`epoch` bump) BEFORE admitting any new work:
 * - Healthy active turns on peers are adopted (lease extended in-memory,
 *   `refineryEpoch` bumped on durable boundary only if needed, never duplicated).
 * - Already-opened PRs release the expired/stale lease cleanly.
 * - Confirmed abandoned leases past grace expiry are reclaimed.
 * - Unreachable peers whose lease has NOT yet expired past grace are held
 *   fail-closed so the new Refinery never split-brain dispatches duplicate work.
 */
export async function reconcileLeasesOnRefineryHandoff(
  input: ReconcileRefineryHandoffInput,
): Promise<ReconcileRefineryHandoffResult> {
  const ttlMs = Math.max(1_000, input.ttlMs ?? DEFAULT_FACTORY_LEASE_TTL_MS);
  const nextIssues = [...input.issues];
  const mutatedIssues: FactoryDeliveryLoopIssueInput[] = [];

  let adoptedActiveCount = 0;
  let settledPrCount = 0;
  let reclaimedCount = 0;
  let heldUncertainCount = 0;

  for (let i = 0; i < nextIssues.length; i += 1) {
    const issue = nextIssues[i]!;
    const lease = issue.executionLease;
    if (!lease) continue;

    let reality: FactoryLeaseRealityCheck;
    try {
      reality = await input.checkOwnerAndForgeReality(issue, lease);
    } catch (error) {
      reality = {
        kind: "uncertain",
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    if (!canMutateFactoryLease(nextIssues[i]?.executionLease, lease.generation)) {
      continue;
    }

    if (reality.kind === "thread_active") {
      adoptedActiveCount += 1;
      input.heartbeatTracker?.recordHeartbeat({
        projectKey: input.projectKey,
        issueId: issue.id,
        generation: lease.generation,
        now: input.now,
        ttlMs,
      });
      if (lease.refineryEpoch < input.newRefineryEpoch) {
        const adopted: FactoryDeliveryLoopIssueInput = {
          ...issue,
          executionLease: {
            ...lease,
            refineryEpoch: input.newRefineryEpoch,
            lastHeartbeatAt: Math.max(lease.lastHeartbeatAt, input.now),
            leaseExpiresAt: Math.max(lease.leaseExpiresAt, input.now + ttlMs),
          },
          updatedAt: input.now,
        };
        nextIssues[i] = adopted;
        mutatedIssues.push(adopted);
      }
      continue;
    }

    if (reality.kind === "pr_opened") {
      settledPrCount += 1;
      input.heartbeatTracker?.clear(input.projectKey, issue.id, lease.generation);
      if (input.releaseCpuCheckout) {
        await input.releaseCpuCheckout(lease).catch(() => undefined);
      }
      const cleared = clearLeaseWithoutStealingWorktree(issue, lease, input.now);
      nextIssues[i] = cleared;
      mutatedIssues.push(cleared);
      continue;
    }

    if (reality.kind === "thread_completed") {
      // Leave liveTask for normal completion observation; clear lease only if no liveTask.
      if (!issue.liveTask || issue.liveTask.status !== "running") {
        input.heartbeatTracker?.clear(input.projectKey, issue.id, lease.generation);
        if (input.releaseCpuCheckout) {
          await input.releaseCpuCheckout(lease).catch(() => undefined);
        }
        const cleared = clearLeaseWithoutStealingWorktree(issue, lease, input.now);
        nextIssues[i] = cleared;
        mutatedIssues.push(cleared);
      }
      continue;
    }

    if (reality.kind === "abandoned") {
      const expiry = isFactoryLeasePastGrace({
        projectKey: input.projectKey,
        issueId: issue.id,
        lease,
        now: input.now,
        graceMs: input.graceMs,
        heartbeatTracker: input.heartbeatTracker,
      });
      // Immediately reclaim confirmed missing/deleted threads, or abandoned hosts once past grace.
      if (expiry.pastGrace || reality.clearOwningThread === true) {
        reclaimedCount += 1;
        input.heartbeatTracker?.clear(input.projectKey, issue.id, lease.generation);
        if (input.releaseCpuCheckout) {
          await input.releaseCpuCheckout(lease).catch(() => undefined);
        }
        const reclaimed = applyAbandonedLeaseReclaim(
          issue,
          lease,
          `Refinery handoff (epoch ${input.newRefineryEpoch}): ${reality.reason}`,
          input.now,
          reality.clearOwningThread ?? true,
        );
        nextIssues[i] = reclaimed;
        mutatedIssues.push(reclaimed);
      } else {
        heldUncertainCount += 1;
      }
      continue;
    }

    // Uncertain: fail closed so we never duplicate an in-flight remote turn on a partitioned peer.
    heldUncertainCount += 1;
  }

  return {
    issues: nextIssues,
    mutatedIssues,
    adoptedActiveCount,
    settledPrCount,
    reclaimedCount,
    heldUncertainCount,
    readyForAdmission: heldUncertainCount === 0,
  };
}
