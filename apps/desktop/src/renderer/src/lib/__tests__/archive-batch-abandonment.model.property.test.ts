import fc from "fast-check";
import { expect, it } from "vitest";
import type { ArchiveThreadCleanupResult } from "@pwragent/shared/contracts/normalized-app-server";
import { ArchiveSettledLedger } from "../../features/maintenance/archive-settled-run";
import { ArchiveActionSummary } from "../archive-action-summary";

const REMOVED: ArchiveThreadCleanupResult = { removedWorktree: true, deletedBranch: true, worktreePath: "/contrived/worktrees/gone" };

// Model: per thread, an archive reply (pending), then at most one of its
// completion or its abandonment, interleaved in any order across threads.
// After archiving stops, the action settles exactly when every thread heard
// one of the two, and reports each abandoned one as not received.
type Fate = "completed" | "abandoned" | "silent";
const models = fc.array(fc.constantFrom<Fate>("completed", "abandoned", "silent"), { minLength: 1, maxLength: 12 })
  .chain((fates) => {
    const events = fates.flatMap((fate, index) => [
      { index, kind: "archived" as const },
      ...(fate === "silent" ? [] : [{ index, kind: fate }]),
    ]);
    return fc.tuple(fc.constant(fates), fc.shuffledSubarray(events, { minLength: events.length, maxLength: events.length }));
  });

it("settles a summary or a ledger exactly when every cleanup completed or was given up on", () => {
  fc.assert(fc.property(models, ([fates, events]) => {
    const summary = new ArchiveActionSummary();
    const ledger = new ArchiveSettledLedger(fates.length);
    for (const { index, kind } of events) {
      const key = `codex:t${index}`;
      const ref = { id: `t${index}`, source: "codex" as const };
      if (kind === "archived") {
        summary.archived(key, { backend: "codex", threadId: ref.id, cleanup: [], cleanupPending: true });
        ledger.archived(ref, { key, cleanup: [], cleanupPending: true });
      } else if (kind === "completed") {
        summary.cleanupCompleted(key, { backend: "codex", threadId: ref.id, cleanup: [REMOVED] });
        ledger.cleanupCompleted(key, { cleanup: [REMOVED] });
      } else {
        summary.cleanupAbandoned(key);
        ledger.cleanupAbandoned(key);
      }
    }
    summary.finishArchiving();
    ledger.finishArchiving();
    const count = (fate: Fate) => fates.filter((item) => item === fate).length;
    const settled = count("silent") === 0;
    expect(summary.settled).toBe(settled);
    expect(ledger.view()).toMatchObject({ finished: settled, cleaned: count("completed"), unreported: count("abandoned"), cleaning: count("silent") });
    const notice = summary.takeNotice();
    if (!settled) expect(notice).toBeUndefined();
    else {
      expect(notice?.message).toBe(`${count("completed")} cleanup results · ${count("completed")} worktrees removed · 0 kept · 0 failed${
        count("abandoned") ? ` · ${count("abandoned")} not received` : ""}.`);
    }
  }));
});
