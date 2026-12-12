import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  ArchiveThreadCleanupResult,
  RemoveLockedThreadWorktreeResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  allOutcomes,
  ArchiveSettledLedger,
  archiveSettledRunText,
  groupOutcomes,
  OUTCOME_GROUPS,
  outcomeAsMaintenanceItem,
} from "../archive-settled-run";
import { itemAfterUnlockAndRemove, offersUnlockAndRemove } from "../thread-maintenance-run-items";

const KEPT = { removedWorktree: false, deletedBranch: false, worktreePath: "/contrived/kept", skippedReason: "Uncommitted changes over the snapshot limit." };

type Plan = { key: string; archived: boolean; lostReply: boolean; pending: boolean; kept: boolean };

/** Every report a thread can send, each possibly twice, in any order; a
 * pending completion may land before the reply that announces it. */
const plans = fc.uniqueArray(fc.nat({ max: 40 }), { minLength: 1, maxLength: 20 }).chain((ids) =>
  fc.tuple(...ids.map((id) => fc.record({
    key: fc.constant(`codex:t${id}`), archived: fc.boolean(), lostReply: fc.boolean(), pending: fc.boolean(), kept: fc.boolean(),
  }))));

describe("ArchiveSettledLedger", () => {
  it("retains an unconfirmed archive when the owner commits before the connection drops", () => {
    const ledger = new ArchiveSettledLedger(2);
    const thread = { id: "a", source: "codex" as const, title: "Harbor" };
    const key = "remote:peer:codex:a";
    // The owner archived the child, but its reply was lost. The parent was never sent.
    ledger.failed(key, thread, "Federation peer “Studio” is not connected.");
    ledger.finishArchiving();
    const view = ledger.view();
    expect(view).toMatchObject({ archived: 0, failed: 0, unconfirmed: 1, notArchived: 1, finished: true });
    expect(allOutcomes(view)).toMatchObject([{ key, threadId: "a", title: "Harbor", kind: "unconfirmed", reason: expect.any(String) }]);
    const text = archiveSettledRunText(view, "Project");
    expect(text).toContain("1 stayed in Settled");
    expect(text).toContain("1 unconfirmed");
    expect(text).toContain("Harbor");
    expect(text).toContain("codex:a");
  });

  it("counts a gateway refusal before forwarding as skipped", () => {
    const ledger = new ArchiveSettledLedger(1);
    ledger.failed("remote:peer:codex:a", { id: "a", source: "codex", title: "A" },
      "target_unavailable: Target federation peer is not connected.");
    ledger.finishArchiving();
    expect(ledger.view()).toMatchObject({ failed: 0, unconfirmed: 0, notArchived: 1, groups: [] });
  });

  it("counts each thread once however its reports interleave or repeat", () => {
    fc.assert(fc.property(plans.chain((threads) => {
      const events = threads.flatMap((plan): { plan: Plan; kind: "reply" | "completion" | "failure" }[] => plan.archived && !plan.lostReply
        ? [{ plan, kind: "reply" }, ...(plan.pending ? [{ plan, kind: "completion" as const }] : [])]
        : [{ plan, kind: "failure" }]);
      return fc.tuple(fc.constant(threads), fc.shuffledSubarray([...events, ...events], { minLength: events.length * 2 }));
    }), ([threads, events]) => {
      const ledger = new ArchiveSettledLedger(threads.length);
      for (const { plan, kind } of events) {
        const thread = { id: plan.key, source: "codex" as const, title: plan.key };
        const cleanup = plan.kept ? [KEPT] : [];
        if (kind === "reply") ledger.archived(thread, { key: plan.key, cleanup: plan.pending ? [] : cleanup, cleanupPending: plan.pending });
        else if (kind === "completion") ledger.cleanupCompleted(plan.key, { cleanup });
        else ledger.failed(plan.key, thread, plan.lostReply ? "Federation peer peer disconnected." : "Provider refused the archive.");
      }
      ledger.finishArchiving();
      const view = ledger.view();
      const archived = threads.filter((plan) => plan.archived && !plan.lostReply);
      const unknown = threads.filter((plan) => plan.lostReply);
      expect(view.processed).toBe(threads.length);
      expect(view.unconfirmed).toBe(unknown.length);
      expect(allOutcomes(view).filter((item) => item.kind === "unconfirmed").map((item) => item.key).sort())
        .toEqual(unknown.map((plan) => plan.key).sort());
      expect(view.archived).toBe(archived.length);
      expect(view.failed).toBe(threads.length - archived.length - unknown.length);
      expect(view.cleaned).toBe(archived.length);
      expect(view.cleaning).toBe(0);
      expect(view.finished).toBe(true);
      expect(view.notArchived).toBe(0);
      expect(allOutcomes(view).filter((outcome) => outcome.kind === "kept").map((outcome) => outcome.key).sort())
        .toEqual(archived.filter((plan) => plan.kept).map((plan) => plan.key).sort());
    }));
  });

  it("stays unfinished until every pending cleanup reports, and counts the unarchived rest", () => {
    const ledger = new ArchiveSettledLedger(4);
    ledger.archived({ id: "a", source: "codex", title: "A" }, { key: "codex:a", cleanup: [], cleanupPending: true });
    ledger.archived({ id: "b", source: "codex", title: "B" }, { key: "codex:b", cleanup: [KEPT], cleanupPending: false });
    ledger.stop();
    ledger.finishArchiving();
    expect(ledger.view()).toMatchObject({ archived: 2, cleaned: 1, cleaning: 1, finished: false, notArchived: 2, stopRequested: true });
    ledger.cleanupCompleted("codex:a", { cleanup: [], error: "Cleanup worker exited." });
    const view = ledger.view();
    expect(view.finished).toBe(true);
    expect(groupOutcomes(view, "kept").map((group) => [group.reason, group.count])).toEqual([
      ["Cleanup worker exited.", 1], ["Uncommitted changes over the snapshot limit.", 1],
    ]);
    expect(archiveSettledRunText(view, "PwrAgnt")).toContain("2 stayed in Settled");
  });

  it("never turns an archived thread into a failure when a later step fails", () => {
    const ledger = new ArchiveSettledLedger(1);
    const thread = { id: "a", source: "codex" as const, title: "A" };
    ledger.archived(thread, { key: "codex:a", cleanup: [], cleanupPending: false });
    ledger.failed("codex:a", thread, "Removing the viewer pin failed.");
    expect(ledger.view()).toMatchObject({ archived: 1, failed: 0, kept: 0, groups: [] });
  });

  it("keeps locked flag, lock reason, and federation target only for locked kept worktrees", () => {
    const cleanupArb: fc.Arbitrary<ArchiveThreadCleanupResult> = fc.oneof(
      fc.string().map((lockReason): ArchiveThreadCleanupResult => ({
        removedWorktree: false,
        deletedBranch: false,
        worktreePath: "/contrived/locked",
        skippedReason: "Locked worktree",
        kept: { reason: "worktree-locked", worktreePath: "/contrived/locked", lockReason },
      })),
      fc.constant<ArchiveThreadCleanupResult>({
        removedWorktree: false,
        deletedBranch: false,
        worktreePath: "/contrived/older-owner",
        skippedReason: "Git has it locked.",
      }),
      fc.constant<ArchiveThreadCleanupResult>(KEPT),
      fc.constant<ArchiveThreadCleanupResult>({
        removedWorktree: false,
        deletedBranch: false,
        worktreePath: "/contrived/err",
        error: "Permission denied",
      }),
    );
    fc.assert(fc.property(cleanupArb, fc.boolean(), (cleanup, remote) => {
      const target = remote ? { scope: "remote" as const, instanceId: "peer-1" } : undefined;
      const ledger = new ArchiveSettledLedger(1);
      ledger.archived(
        { id: "t1", source: "codex", title: "Thread 1", ...(target ? { federationTarget: target } : {}) },
        { key: "codex:t1", cleanup: [cleanup], cleanupPending: false },
      );
      ledger.finishArchiving();
      const [outcome] = allOutcomes(ledger.view());
      expect(outcome).toBeDefined();
      const expectLocked = Boolean(cleanup.kept && !cleanup.removedWorktree);
      expect(outcome!.locked).toBe(expectLocked ? true : undefined);
      expect(outcome!.lockReason).toBe(expectLocked ? cleanup.kept!.lockReason : undefined);
      expect(outcome!.federationTarget).toEqual(target);
      expect(offersUnlockAndRemove(outcomeAsMaintenanceItem(outcome!))).toBe(expectLocked);
    }));
  });

  it("updates kept count and copy text after Unlock and Remove without breaking group bounds", () => {
    const responseArb = fc.oneof(
      fc.constant<RemoveLockedThreadWorktreeResponse>({ status: "removed", worktreePath: "/contrived/locked" }),
      fc.string().map((message): RemoveLockedThreadWorktreeResponse => ({ status: "failed", worktreePath: "/contrived/locked", message })),
      fc.option(fc.string(), { nil: undefined }).map((lockReason): RemoveLockedThreadWorktreeResponse => ({
        status: "kept",
        worktreePath: "/contrived/locked",
        reason: "Locked worktree",
        ...(lockReason !== undefined ? { kept: { reason: "worktree-locked" as const, worktreePath: "/contrived/locked", lockReason } } : {}),
      })),
    );
    fc.assert(fc.property(fc.array(responseArb, { minLength: 1, maxLength: 5 }), (responses) => {
      const ledger = new ArchiveSettledLedger(2);
      ledger.archived({ id: "a", source: "codex", title: "Locked" }, {
        key: "codex:a", cleanupPending: false,
        cleanup: [{
          removedWorktree: false, deletedBranch: false, worktreePath: "/contrived/locked",
          skippedReason: "Locked worktree",
          kept: { reason: "worktree-locked", worktreePath: "/contrived/locked", lockReason: "release prep" },
        }],
      });
      ledger.archived({ id: "b", source: "codex", title: "Other" }, {
        key: "codex:b", cleanupPending: false, cleanup: [KEPT],
      });
      ledger.finishArchiving();
      const [lockedOutcome, otherOutcome] = allOutcomes(ledger.view());
      // Non-locked rows are ignored by recordUnlock.
      ledger.recordUnlock(otherOutcome!.order, itemAfterUnlockAndRemove(outcomeAsMaintenanceItem(otherOutcome!), {
        status: "removed", worktreePath: "/contrived/kept",
      }, 1, 100));
      expect(ledger.view().kept).toBe(2);

      let current = outcomeAsMaintenanceItem(lockedOutcome!);
      let removedSeen = false;
      for (const [step, response] of responses.entries()) {
        const started = ledger.startUnlock(lockedOutcome!.order);
        expect(started).toBe(!removedSeen);
        // Duplicate start while already in flight (or after done) is refused.
        expect(ledger.startUnlock(lockedOutcome!.order)).toBe(false);
        expect(ledger.view().unlocking?.has(lockedOutcome!.order)).toBe(!removedSeen);
        const next = itemAfterUnlockAndRemove(current, response, step + 1, 200 + step);
        ledger.recordUnlock(lockedOutcome!.order, next);
        expect(ledger.view().unlocking?.has(lockedOutcome!.order)).toBe(false);
        if (!removedSeen) {
          current = next;
          if (next.status === "done") removedSeen = true;
        }
      }
      const view = ledger.view();
      const expectedKept = removedSeen ? 1 : 2;
      expect(view.kept).toBe(expectedKept);
      expect(view.unlocked?.get(lockedOutcome!.order)?.status).toBe(removedSeen ? "done" : current.status);
      const text = archiveSettledRunText(view, "harbor");
      if (removedSeen) expect(text).toContain("Locked (/contrived/locked) — Removed");
      else if (current.status === "failed") expect(text).toContain("Removal failed");
    }));
  });
});

// Each thread report publishes a view. Copying every outcome into each one
// made a run of N kept worktrees copy N²/2 rows (400 threads: 80,200).
describe("ArchiveSettledLedger view cost", () => {
  it("never copies outcomes, and carries only the largest few groups", () => {
    const ledger = new ArchiveSettledLedger(400);
    for (let index = 0; index < 400; index += 1) {
      ledger.archived({ id: `t${index}`, source: "codex", title: `T${index}` }, {
        key: `codex:t${index}`, cleanupPending: false,
        // A shared reason for most, a unique one for every fifth thread.
        cleanup: [{ ...KEPT, skippedReason: index % 5 ? "Shared reason." : `Unique reason ${index}.` }],
      });
      const view = ledger.view();
      expect(view.groups.length).toBeLessThanOrEqual(OUTCOME_GROUPS);
    }
    const view = ledger.view();
    expect(view.groups[0]).toMatchObject({ reason: "Shared reason.", count: 320 });
    expect(view.groups[0]!.items).toBe(ledger.view().groups[0]!.items);
    expect(view.otherGroups).toEqual({ groups: 80 - (OUTCOME_GROUPS - 1), outcomes: 80 - (OUTCOME_GROUPS - 1) });
    expect(allOutcomes(view)).toHaveLength(400);
  });

  // Shrunk from the property: a reason that arrives after the list is full
  // and then grows must replace the smallest group, not stay counted as other.
  it("promotes a late reason that grows past a smaller one", () => {
    const reasons = [...Array.from({ length: OUTCOME_GROUPS }, (_, index) => index), 99, 99];
    const ledger = new ArchiveSettledLedger(reasons.length);
    reasons.forEach((reason, index) => ledger.archived({ id: `t${index}`, source: "codex" }, {
      key: `codex:t${index}`, cleanupPending: false, cleanup: [{ ...KEPT, skippedReason: `Reason ${reason}.` }],
    }));
    expect(ledger.view().groups[0]).toMatchObject({ reason: "Reason 99.", count: 2 });
  });

  it("keeps view() work O(1) per unlock rather than copying O(k^2) Map/Set entries", () => {
    const measure = (k: number) => {
      const ledger = new ArchiveSettledLedger(k);
      for (let i = 0; i < k; i += 1) {
        ledger.archived({ id: `t${i}`, source: "codex", title: `Thread ${i}` }, {
          key: `codex:t${i}`,
          cleanupPending: false,
          cleanup: [{
            removedWorktree: false,
            deletedBranch: false,
            worktreePath: `/contrived/w/${i}`,
            skippedReason: "Locked worktree",
            kept: { reason: "worktree-locked", worktreePath: `/contrived/w/${i}`, lockReason: "release prep" },
          }],
        });
      }
      ledger.finishArchiving();
      const outcomes = allOutcomes(ledger.view());
      const origMap = globalThis.Map;
      const origSet = globalThis.Set;
      let copied = 0;
      class CountingMap<K, V> extends origMap<K, V> {
        constructor(iterable?: Iterable<readonly [K, V]> | null) {
          super(iterable as never);
          if (iterable) copied += this.size;
        }
      }
      class CountingSet<T> extends origSet<T> {
        constructor(iterable?: Iterable<T> | null) {
          super(iterable as never);
          if (iterable) copied += this.size;
        }
      }
      globalThis.Map = CountingMap as unknown as typeof Map;
      globalThis.Set = CountingSet as unknown as typeof Set;
      try {
        for (let i = 0; i < k; i += 1) {
          const outcome = outcomes[i]!;
          ledger.startUnlock(outcome.order);
          ledger.view();
          const next = itemAfterUnlockAndRemove(outcomeAsMaintenanceItem(outcome), {
            status: "removed", worktreePath: outcome.worktreePath!,
          }, i + 1, 1000 + i);
          ledger.recordUnlock(outcome.order, next);
          ledger.view();
        }
      } finally {
        globalThis.Map = origMap;
        globalThis.Set = origSet;
      }
      return copied;
    };
    expect({ small: measure(50), large: measure(200) }).toEqual({ small: 0, large: 0 });
  });

  it("keeps the largest groups as counts change, whatever order reasons arrive in", () => {
    // Enough entries and reasons to overflow the cap, so a reason arriving
    // late and growing has to be promoted past an earlier, smaller one.
    fc.assert(fc.property(fc.array(fc.nat({ max: 30 }), { minLength: 40, maxLength: 200, size: "max" }), (reasons) => {
      const ledger = new ArchiveSettledLedger(reasons.length);
      reasons.forEach((reason, index) => ledger.archived({ id: `t${index}`, source: "codex" }, {
        key: `codex:t${index}`, cleanupPending: false, cleanup: [{ ...KEPT, skippedReason: `Reason ${reason}.` }],
      }));
      const view = ledger.view();
      // Oracle: count every reason, then compare the counts of the largest.
      const counts = [...new Set(reasons)].map((reason) => reasons.filter((value) => value === reason).length)
        .sort((left, right) => right - left);
      expect(view.groups.map((group) => group.count)).toEqual(counts.slice(0, OUTCOME_GROUPS));
      expect(view.otherGroups.outcomes).toBe(counts.slice(OUTCOME_GROUPS).reduce((sum, count) => sum + count, 0));
    }));
  });
});
