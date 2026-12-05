import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ArchiveSettledLedger, archiveSettledRunText, groupOutcomes } from "../archive-settled-run";

const KEPT = { removedWorktree: false, deletedBranch: false, worktreePath: "/contrived/kept", skippedReason: "Uncommitted changes over the snapshot limit." };

type Plan = { key: string; archived: boolean; pending: boolean; kept: boolean };

/** Every report a thread can send, each possibly twice, in any order; a
 * pending completion may land before the reply that announces it. */
const plans = fc.uniqueArray(fc.nat({ max: 40 }), { minLength: 1, maxLength: 20 }).chain((ids) =>
  fc.tuple(...ids.map((id) => fc.record({
    key: fc.constant(`codex:t${id}`), archived: fc.boolean(), pending: fc.boolean(), kept: fc.boolean(),
  }))));

describe("ArchiveSettledLedger", () => {
  it("counts each thread once however its reports interleave or repeat", () => {
    fc.assert(fc.property(plans.chain((threads) => {
      const events = threads.flatMap((plan): { plan: Plan; kind: "reply" | "completion" | "failure" }[] => plan.archived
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
        else ledger.failed(plan.key, thread, "Provider refused the archive.");
      }
      ledger.finishArchiving();
      const view = ledger.view();
      const archived = threads.filter((plan) => plan.archived);
      expect(view.archived).toBe(archived.length);
      expect(view.failed).toBe(threads.length - archived.length);
      expect(view.cleaned).toBe(archived.length);
      expect(view.cleaning).toBe(0);
      expect(view.finished).toBe(true);
      expect(view.notArchived).toBe(0);
      expect(view.outcomes.filter((outcome) => outcome.kind === "kept").map((outcome) => outcome.key).sort())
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
    expect(groupOutcomes(view.outcomes, "kept").map((group) => [group.reason, group.items.length])).toEqual([
      ["Cleanup worker exited.", 1], ["Uncommitted changes over the snapshot limit.", 1],
    ]);
    expect(archiveSettledRunText(view, "PwrAgnt")).toContain("2 stayed in Settled");
  });

  it("never turns an archived thread into a failure when a later step fails", () => {
    const ledger = new ArchiveSettledLedger(1);
    const thread = { id: "a", source: "codex" as const, title: "A" };
    ledger.archived(thread, { key: "codex:a", cleanup: [], cleanupPending: false });
    ledger.failed("codex:a", thread, "Removing the viewer pin failed.");
    expect(ledger.view()).toMatchObject({ archived: 1, failed: 0, outcomes: [] });
  });
});
