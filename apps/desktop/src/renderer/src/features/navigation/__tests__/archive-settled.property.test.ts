import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import {
  ARCHIVE_SETTLED_AGE_OPTIONS,
  selectArchiveSettledCandidates,
  type ArchiveSettledAgeOption,
} from "../archive-settled";

const DAY_MS = 86_400_000;
const NOW = new Date(2026, 4, 30, 12, 0, 0, 0).getTime();

function makeThread(id: string, overrides: Partial<NavigationThreadSummary> = {}): NavigationThreadSummary {
  return {
    id,
    title: `Thread ${id}`,
    titleSource: "explicit",
    source: "codex",
    executionMode: "default",
    createdAt: NOW - 40 * DAY_MS,
    updatedAt: NOW - 20 * DAY_MS,
    threadStatus: "idle",
    inbox: { inInbox: false, reason: "new-thread" },
    linkedDirectories: [],
    ...overrides,
  };
}

function optionById(id: ArchiveSettledAgeOption["id"]): ArchiveSettledAgeOption {
  return ARCHIVE_SETTLED_AGE_OPTIONS.find((option) => option.id === id)!;
}

describe("selectArchiveSettledCandidates", () => {
  it("filters settled roots by age cutoff, excludes non-settled/pinned/snoozed, and orders descendants before parents", () => {
    const oldSettled = makeThread("old", { settledAt: NOW - 20 * DAY_MS });
    const oldChild = makeThread("old-child", { parentThreadId: "old", parentThreadBackend: "codex" });
    const oldGrandchild = makeThread("old-grandchild", { parentThreadId: "old-child", parentThreadBackend: "codex" });
    const recentSettled = makeThread("recent", { settledAt: NOW - 2 * DAY_MS });
    const unpinned = makeThread("unpinned");
    const pinned = makeThread("pinned", { pinnedRank: "1024", settledAt: NOW - 30 * DAY_MS });
    const snoozed = makeThread("snoozed", { snoozedUntil: NOW + DAY_MS, snoozedAt: NOW - DAY_MS });
    const busySettled = makeThread("busy", { settledAt: NOW - 25 * DAY_MS, threadStatus: "active" });
    const unarchivable = makeThread("unarchivable", { settledAt: NOW - 25 * DAY_MS });

    const allRoots = [oldSettled, recentSettled, unpinned, pinned, snoozed, busySettled, unarchivable];
    const descendantsOf = (root: NavigationThreadSummary) =>
      root.id === "old" ? [oldGrandchild, oldChild] : [];

    const olderThan7 = selectArchiveSettledCandidates({
      roots: allRoots,
      now: NOW,
      option: optionById("7d"),
      canArchive: (thread) => thread.id !== "unarchivable",
      descendantsOf,
    });
    expect(olderThan7.matchedRoots.map((entry) => entry.root.id)).toEqual(["old"]);
    expect(olderThan7.archiveOrder.map((thread) => thread.id)).toEqual([
      "old-grandchild",
      "old-child",
      "old",
    ]);
    expect(olderThan7.totalCount).toBe(3);
    expect(olderThan7.descendantCount).toBe(2);
    expect(olderThan7.skippedCount).toBe(2); // busySettled + unarchivable

    const allSettled = selectArchiveSettledCandidates({
      roots: allRoots,
      now: NOW,
      option: optionById("all"),
      canArchive: (thread) => thread.id !== "unarchivable",
      descendantsOf,
    });
    expect(allSettled.matchedRoots.map((entry) => entry.root.id)).toEqual(["old", "recent"]);
    expect(allSettled.archiveOrder.map((thread) => thread.id)).toEqual([
      "old-grandchild",
      "old-child",
      "old",
      "recent",
    ]);
    expect(allSettled.skippedCount).toBe(2);
  });

  it("skips a settled root when any descendant in its tray is busy or unarchivable", () => {
    const parent = makeThread("p", { settledAt: NOW - 15 * DAY_MS });
    const workingChild = makeThread("c", { parentThreadId: "p", threadStatus: "active" });

    const result = selectArchiveSettledCandidates({
      roots: [parent],
      now: NOW,
      option: optionById("all"),
      canArchive: () => true,
      descendantsOf: () => [workingChild],
    });
    expect(result.archiveOrder).toEqual([]);
    expect(result.matchedRoots).toEqual([]);
    expect(result.skippedCount).toBe(1);
  });

  it("satisfies candidate-set invariants across arbitrary projects and age options", () => {
    const rowArb = fc.record({
      settledDaysAgo: fc.option(fc.integer({ min: 0, max: 60 }), { nil: undefined }),
      pinned: fc.boolean(),
      snoozed: fc.boolean(),
      archived: fc.boolean(),
      nativeSubAgent: fc.boolean(),
      working: fc.boolean(),
      canArchive: fc.boolean(),
      childCount: fc.integer({ min: 0, max: 2 }),
      childBlocked: fc.boolean(),
    });

    fc.assert(
      fc.property(
        fc.array(rowArb, { minLength: 0, maxLength: 10 }),
        fc.constantFrom(...ARCHIVE_SETTLED_AGE_OPTIONS),
        (rows, option) => {
          const roots: NavigationThreadSummary[] = [];
          const childrenByRootId = new Map<string, NavigationThreadSummary[]>();
          const canArchiveIds = new Set<string>();

          rows.forEach((row, index) => {
            const id = `r${index}`;
            const settledAt = row.settledDaysAgo !== undefined ? NOW - row.settledDaysAgo * DAY_MS : undefined;
            const thread = makeThread(id, {
              ...(settledAt !== undefined ? { settledAt } : {}),
              ...(row.pinned ? { pinnedRank: String((index + 1) * 1024) } : {}),
              ...(row.snoozed ? { snoozedAt: NOW - 1000, snoozedUntil: NOW + DAY_MS } : {}),
              ...(row.archived ? { archivedAt: NOW - 1000 } : {}),
              ...(row.nativeSubAgent ? { codexNativeSubAgent: { parentThreadId: "other" } } : {}),
              threadStatus: row.working ? "active" : "idle",
            });
            roots.push(thread);
            if (row.canArchive) canArchiveIds.add(id);

            const children: NavigationThreadSummary[] = [];
            for (let c = 0; c < row.childCount; c += 1) {
              const cid = `${id}-c${c}`;
              const blocked = row.childBlocked && c === 0;
              children.push(makeThread(cid, {
                parentThreadId: id,
                parentThreadBackend: "codex",
                threadStatus: blocked ? "active" : "idle",
              }));
              canArchiveIds.add(cid);
            }
            childrenByRootId.set(id, children);
          });

          const selection = selectArchiveSettledCandidates({
            roots,
            now: NOW,
            option,
            canArchive: (thread) => canArchiveIds.has(thread.id),
            descendantsOf: (root) => childrenByRootId.get(root.id) ?? [],
          });

          // Reference oracle
          const expectedRootIds: string[] = [];
          let expectedSkipped = 0;
          rows.forEach((row, index) => {
            const id = `r${index}`;
            if (row.nativeSubAgent || row.archived || row.pinned || row.settledDaysAgo === undefined) return;
            const settledAt = NOW - row.settledDaysAgo * DAY_MS;
            if (option.minAgeMs !== undefined && NOW - settledAt < option.minAgeMs) return;
            const blocked = row.working || !row.canArchive || (row.childCount > 0 && row.childBlocked);
            if (blocked) {
              expectedSkipped += 1;
              return;
            }
            expectedRootIds.push(id);
          });

          const gotRootIds = selection.matchedRoots.map((entry) => entry.root.id);
          expect([...gotRootIds].sort()).toEqual([...expectedRootIds].sort());
          expect(selection.skippedCount).toBe(expectedSkipped);

          // Oldest settled first among matched roots.
          for (let i = 1; i < selection.matchedRoots.length; i += 1) {
            const prev = selection.matchedRoots[i - 1]!.root;
            const next = selection.matchedRoots[i]!.root;
            expect(prev.settledAt!).toBeLessThanOrEqual(next.settledAt!);
          }

          // Every child appears strictly before its parent in archiveOrder, and no duplicates.
          const positions = new Map(selection.archiveOrder.map((thread, idx) => [thread.id, idx]));
          expect(positions.size).toBe(selection.archiveOrder.length);
          expect(selection.totalCount).toBe(selection.archiveOrder.length);
          for (const { root } of selection.matchedRoots) {
            const parentPos = positions.get(root.id)!;
            for (const child of childrenByRootId.get(root.id) ?? []) {
              const childPos = positions.get(child.id)!;
              expect(childPos).toBeLessThan(parentPos);
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
