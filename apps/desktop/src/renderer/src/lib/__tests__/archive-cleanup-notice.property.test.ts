import { describe, expect, it } from "vitest";
import fc from "fast-check";
import type { ArchiveThreadCleanupResult } from "@pwragent/shared/contracts/normalized-app-server";
import type { ReactElement } from "react";
import type { ArchiveCleanupSlotRow } from "../../features/notifications/ArchiveCleanupProgressBody";
import {
  ARCHIVE_CLEANUP_SLOTS,
  assignArchiveCleanupSlots,
  formatArchiveCleanupNotice,
  formatArchiveCleanupProgress,
  shortCheckoutLabel,
} from "../archive-cleanup-notice";

describe("archive cleanup notices", () => {
  it("keeps the thread reference and every failed checkout in copied cleanup diagnostics", () => {
    fc.assert(fc.property(fc.uuid(), fc.array(fc.uuid(), { minLength: 1, maxLength: 4 }), (threadId, paths) => {
      const cleanup = paths.map((path) => ({ worktreePath: `/contrived/worktrees/${path}`,
        removedWorktree: false, deletedBranch: false, error: `Snapshot failed for ${path}` }));
      const notice = formatArchiveCleanupNotice(cleanup, {
        threadLink: { backend: "codex", threadId, title: "Repair build caching", instanceId: "fixture-peer" },
      });
      expect(notice?.threadLink?.threadId).toBe(threadId);
      for (const value of [threadId, "Repair build caching", ...cleanup.flatMap((item) => [item.worktreePath, item.error])]) {
        expect(notice?.copyText).toContain(value);
      }
      for (const item of cleanup) expect(notice?.facts?.some((fact) => fact.value.includes(item.worktreePath) && fact.value.includes(item.error))).toBe(true);
    }));
  });

  it("shows live work until the queue drains, including work that has not completed yet", () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 4 }), fc.nat({ max: 256 }), fc.nat({ max: 1000 }), (active, queued, completed) => {
      const jobs = Array.from({ length: active }, (_, i) => ({ backend: "codex" as const, threadId: `thread-${i}`, worktreePath: `/contrived/worktree-${i}` }));
      const notice = formatArchiveCleanupProgress({ batchId: "fixture", active: jobs, queued, completed, total: active + queued + completed });
      expect(Boolean(notice)).toBe(active + queued > 0);
      if (notice) {
        expect(notice.autoDismiss).toBe(false);
        expect(notice.message).toContain(`${active} active`);
        expect(notice.message).toContain(`${queued} waiting`);
        for (const job of jobs) expect(notice.copyText).toContain(job.worktreePath);
      }
    }));
  });

  // The notice sits in a bottom-anchored stack for minutes. Its rows were one
  // wrapped path per active job, so its top edge moved whenever a job started
  // or ended and whenever a path wrapped differently.
  it("draws one single-line row per cleanup slot however many jobs run and however long their paths", () => {
    const job = fc.record({
      threadId: fc.uuid(),
      worktreePath: fc.option(fc.array(fc.stringMatching(/^[a-zA-Z0-9._-]{1,40}$/), { minLength: 1, maxLength: 12 })
        .map((parts) => `/${parts.join("/")}`), { nil: undefined }),
      threadTitle: fc.option(fc.string({ maxLength: 200 }), { nil: undefined }),
    });
    fc.assert(fc.property(fc.uniqueArray(job, { maxLength: ARCHIVE_CLEANUP_SLOTS, selector: (item) => item.threadId }), fc.nat({ max: 64 }), (jobs, queued) => {
      const active = jobs.map((item) => ({ backend: "codex" as const, threadId: item.threadId,
        ...(item.worktreePath ? { worktreePath: item.worktreePath } : {}), ...(item.threadTitle !== undefined ? { threadTitle: item.threadTitle } : {}) }));
      const notice = formatArchiveCleanupProgress({ batchId: "fixture", active, queued: queued + 1, completed: 0, total: active.length + queued + 1 });
      expect(notice?.body).toBeDefined();
      const rows = (notice!.body as ReactElement<{ rows: readonly (ArchiveCleanupSlotRow | undefined)[] }>).props.rows;
      expect(rows).toHaveLength(ARCHIVE_CLEANUP_SLOTS);
      expect(rows.filter(Boolean)).toHaveLength(active.length);
      for (const row of rows) {
        if (!row) continue;
        expect(row.name).not.toMatch(/\n/);
        if (row.checkout) expect(row.checkout.length).toBeLessThanOrEqual(22);
      }
      expect(notice?.facts ?? []).toEqual([]);
    }));
  });

  it("keeps a running job in its row until it ends, and fills the lowest free row", () => {
    const keys = ["a", "b", "c", "d", "e", "f", "g"];
    const step = fc.subarray(keys, { maxLength: ARCHIVE_CLEANUP_SLOTS }).chain((subset) => fc.shuffledSubarray(subset, { minLength: subset.length }));
    fc.assert(fc.property(fc.array(step, { minLength: 1, maxLength: 12 }), (steps) => {
      let slots: (string | undefined)[] = [];
      for (const active of steps) {
        const next = assignArchiveCleanupSlots(slots, active);
        expect(next).toHaveLength(ARCHIVE_CLEANUP_SLOTS);
        expect(new Set(next.filter((key) => key !== undefined))).toEqual(new Set(active));
        slots.forEach((key, index) => {
          if (key !== undefined && active.includes(key)) expect(next[index]).toBe(key);
        });
        const arrivals = next.flatMap((key, index) => key !== undefined && !slots.includes(key) ? [index] : []);
        const freed = next.flatMap((key, index) => key === undefined ? [index] : []);
        for (const index of arrivals) expect(freed.every((free) => free > index)).toBe(true);
        slots = next;
      }
    }));
  });

  // A fifth concurrent job, should the owner ever run one, must not add a row
  // on one update and drop it on the next.
  it("never shrinks the rows within a batch", () => {
    const five = assignArchiveCleanupSlots([], ["a", "b", "c", "d", "e"]);
    expect(five).toEqual(["a", "b", "c", "d", "e"]);
    expect(assignArchiveCleanupSlots(five, ["a"])).toEqual(["a", undefined, undefined, undefined, undefined]);
  });

  it("shows the checkout label rather than a thread id used as a title", () => {
    const notice = formatArchiveCleanupProgress({ batchId: "fixture", queued: 0, completed: 0, total: 1,
      active: [{ backend: "codex", threadId: "thread-1", threadTitle: "thread-1", worktreePath: "/contrived/worktrees/mwzx9hhf/PwrAgnt" }] });
    const rows = (notice!.body as ReactElement<{ rows: readonly (ArchiveCleanupSlotRow | undefined)[] }>).props.rows;
    expect(rows[0]).toMatchObject({ name: "mwzx9hhf/PwrAgnt" });
    expect(rows[0]?.checkout).toBeUndefined();
    expect(notice?.copyText?.split("\n")).toContain("/contrived/worktrees/mwzx9hhf/PwrAgnt");
  });

  it("trims a long checkout label in the middle, keeping both ends", () => {
    fc.assert(fc.property(fc.array(fc.stringMatching(/^[a-zA-Z0-9._-]{1,40}$/), { minLength: 1, maxLength: 8 }), (parts) => {
      const label = shortCheckoutLabel(`/${parts.join("/")}`);
      const full = parts.slice(-2).join("/");
      expect(label.length).toBeLessThanOrEqual(22);
      if (full.length <= 22) expect(label).toBe(full);
      else {
        const [head, tail] = label.split("…");
        expect(full.startsWith(head!)).toBe(true);
        expect(full.endsWith(tail!)).toBe(true);
      }
    }));
  });

  it("raises a notice exactly when an outcome still needs attention, in outcome order", () => {
    const outcome = fc.record({
      kind: fc.constantFrom("removed", "absent", "shared", "unknown-workspace", "repository-missing", "failed"),
      path: fc.string({ minLength: 1 }),
      hasError: fc.boolean(),
    }).map(({ kind, path, hasError }) => {
      const result: ArchiveThreadCleanupResult = {
        worktreePath: path,
        removedWorktree: kind === "removed",
        deletedBranch: false,
        ...(kind === "absent" ? { skippedReason: "Worktree directory no longer exists." } : {}),
        ...(kind === "shared" ? { skippedReason: "Worktree is still used by another active thread: other." } : {}),
        ...(kind === "unknown-workspace" ? { skippedReason: "Worktree kept because another active thread has an unknown workspace: linked-acp." } : {}),
        ...(kind === "repository-missing" ? { skippedReason: "Its repository no longer exists; the checkout was kept." } : {}),
        ...(hasError ? { error: "Snapshot failed." } : {}),
      };
      return { result, needsAttention: hasError || kind === "unknown-workspace" || kind === "repository-missing" || kind === "failed" };
    });
    fc.assert(fc.property(fc.array(outcome, { maxLength: 30 }), (outcomes) => {
      const expected = outcomes.find((item) => item.needsAttention)?.result;
      const notice = formatArchiveCleanupNotice(outcomes.map((item) => item.result));
      expect(Boolean(notice)).toBe(Boolean(expected));
      if (expected) expect(notice?.facts?.[0]?.value).toBe(`${expected.worktreePath}\n${expected.error ?? expected.skippedReason ?? "cleanup was skipped"}`);
    }), { numRuns: 200 });
  });
});
