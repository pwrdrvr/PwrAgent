import fc from "fast-check";
import { expect, it } from "vitest";
import type {
  NavigationDirectoryRow,
  NavigationIdentity,
  NavigationQueryPage,
  NavigationRow,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { buildPagedDirectoryPresentation } from "../../features/navigation/paged-directory-presentation";
import { buildNavigationWindowDemand, visibleDisclosedNavigationParents } from "../navigation-window-demand";
import { indexLoadedDirectoryRows, indexLoadedThreadRows, type NavigationLoadedRows } from "../navigation-loaded-rows";
import { createNavigationPageState } from "../navigation-query-state";
import { NavigationWindowQueries, type NavigationWindowResource } from "../navigation-window-queries";
import { reconcileLoadedNavigationRows } from "../useThreadNavigation";

const DIRECTORY_KEY = "directory:/repo";

function makeRow(ref: NavigationIdentity, extra: Partial<NavigationRow> = {}): NavigationRow {
  return {
    ref,
    rowRevision: "1",
    id: ref.threadId,
    source: ref.backend,
    title: ref.threadId,
    titleSource: "explicit",
    linkedDirectories: [{ id: DIRECTORY_KEY, kind: "local", path: "/repo", label: "repo" }],
    inbox: { inInbox: false },
    ordinaryChildCount: 0,
    nativeSubAgentGroupPresent: false,
    queueCount: 0,
    queueState: "unknown",
    ...extra,
  };
}

function makeSummary(id: string, extra: Partial<NavigationThreadSummary> = {}): NavigationThreadSummary {
  return {
    id,
    source: "codex",
    title: id,
    titleSource: "explicit",
    linkedDirectories: [{ id: DIRECTORY_KEY, kind: "local", path: "/repo", label: "repo" }],
    inbox: { inInbox: false },
    ...extra,
  };
}

function makePage(rows: readonly NavigationRow[], directoryKey = DIRECTORY_KEY): NavigationQueryPage {
  return {
    protocol: 2,
    generation: "1",
    ownerEpoch: "owner",
    countsRevision: "1",
    queryKey: `page:${directoryKey}`,
    coverage: { state: "complete" },
    complete: true,
    counts: { total: rows.length, active: 0, unread: 0, review: 0 },
    collectionSize: rows.length,
    entries: rows.map((row) => ({ row, placement: { kind: "root" }, orderKey: row.id })),
    selectionDirectory: {
      key: directoryKey,
      kind: "directory",
      label: "repo",
      counts: { total: rows.length, active: 0, unread: 0, review: 0 },
      pinnedRootCount: 0,
      unpinnedRootCount: rows.length,
      launchpadPresent: true,
    },
  };
}

// Finding #3: row reconciliation must never discard snooze, failure, or open-question updates.
it("updates reconciled thread rows whenever snooze, failure, or open-question fields change", () => {
  const baseThread = makeRow({ backend: "codex", threadId: "t1" });
  const fieldArb = fc.record({
    snoozedUntil: fc.option(fc.integer({ min: 1_000, max: 100_000 }), { nil: undefined }),
    snoozedAt: fc.option(fc.integer({ min: 1, max: 999 }), { nil: undefined }),
    lastTurnFailedAt: fc.option(fc.integer({ min: 1, max: 100_000 }), { nil: undefined }),
    hasOpenQuestion: fc.option(fc.boolean(), { nil: undefined }),
  });
  const rowsFor = (fields: {
    snoozedUntil?: number;
    snoozedAt?: number;
    lastTurnFailedAt?: number;
    hasOpenQuestion?: boolean;
  }): NavigationLoadedRows => ({
    threadRows: indexLoadedThreadRows([{
      ...baseThread,
      ...(fields.snoozedUntil !== undefined ? { snoozedUntil: fields.snoozedUntil } : {}),
      ...(fields.snoozedAt !== undefined ? { snoozedAt: fields.snoozedAt } : {}),
      ...(fields.lastTurnFailedAt !== undefined ? { lastTurnFailedAt: fields.lastTurnFailedAt } : {}),
      ...(fields.hasOpenQuestion !== undefined ? { hasOpenQuestion: fields.hasOpenQuestion } : {}),
    }]),
    directoryRows: indexLoadedDirectoryRows([]),
  });

  fc.assert(fc.property(fieldArb, fieldArb, (before, after) => {
    const previous = rowsFor(before);
    const next = rowsFor(after);
    const reconciled = reconcileLoadedNavigationRows(previous, next);
    const row = reconciled.threadRows.get("codex:t1");
    expect(row?.snoozedUntil).toBe(after.snoozedUntil);
    expect(row?.snoozedAt).toBe(after.snoozedAt);
    expect(row?.lastTurnFailedAt).toBe(after.lastTurnFailedAt);
    expect(row?.hasOpenQuestion).toBe(after.hasOpenQuestion);
    const equal = before.snoozedUntil === after.snoozedUntil
      && before.snoozedAt === after.snoozedAt
      && before.lastTurnFailedAt === after.lastTurnFailedAt
      && before.hasOpenQuestion === after.hasOpenQuestion;
    if (equal) expect(reconciled).toBe(previous);
    else expect(reconciled).not.toBe(previous);
  }), { numRuns: 40 });
});

// Finding #8: visibleDisclosedNavigationParents must check active snooze against `now`, not raw `snoozedUntil`.
it("treats woken selected roots as active rather than snoozed when determining child demand", () => {
  const now = 5_000;
  const wokenPinned: NavigationIdentity = { backend: "codex", threadId: "woken-pinned" };
  const wokenUnpinned: NavigationIdentity = { backend: "codex", threadId: "woken-unpinned" };
  const activeSnoozed: NavigationIdentity = { backend: "codex", threadId: "active-snoozed" };

  // Woken pinned root outside pins page 1 keeps child demand even while directory-snoozed is open.
  const pinnedPages = new Map<string, NavigationQueryPage>([
    ["selected-context", makePage([makeRow(wokenPinned, { pinnedRank: "a", snoozedUntil: 3_000, ordinaryChildCount: 2 })])],
    [`directory-pins:${DIRECTORY_KEY}`, makePage([])],
    [`directory-snoozed:${DIRECTORY_KEY}`, makePage([makeRow(activeSnoozed, { snoozedUntil: 9_000 })])],
  ]);
  expect(visibleDisclosedNavigationParents({
    collectionIds: [`directory-pins:${DIRECTORY_KEY}`, `directory-snoozed:${DIRECTORY_KEY}`],
    pages: pinnedPages,
    disclosedParents: [wokenPinned],
    now,
  })).toEqual([wokenPinned]);

  // Woken unpinned root while Unpinned is open and Snoozed is folded is owned by Unpinned (not folded Snoozed).
  const unpinnedPages = new Map<string, NavigationQueryPage>([
    ["selected-context", makePage([makeRow(wokenUnpinned, { snoozedUntil: 3_000, ordinaryChildCount: 2 })])],
    [`directory-pins:${DIRECTORY_KEY}`, makePage([])],
    [`directory:${DIRECTORY_KEY}`, makePage([])],
  ]);
  expect(visibleDisclosedNavigationParents({
    collectionIds: [`directory-pins:${DIRECTORY_KEY}`, `directory:${DIRECTORY_KEY}`],
    pages: unpinnedPages,
    disclosedParents: [wokenUnpinned],
    now,
  })).toEqual([]);

  // Actively snoozed unpinned root while Snoozed is folded and Unpinned is open retains child demand.
  const snoozedPages = new Map<string, NavigationQueryPage>([
    ["selected-context", makePage([makeRow(activeSnoozed, { snoozedUntil: 9_000, ordinaryChildCount: 2 })])],
    [`directory-pins:${DIRECTORY_KEY}`, makePage([])],
    [`directory:${DIRECTORY_KEY}`, makePage([])],
  ]);
  expect(visibleDisclosedNavigationParents({
    collectionIds: [`directory-pins:${DIRECTORY_KEY}`, `directory:${DIRECTORY_KEY}`],
    pages: snoozedPages,
    disclosedParents: [activeSnoozed],
    now,
  })).toEqual([activeSnoozed]);
});

// Finding #9: buildPagedDirectoryPresentation must deduplicate overlapping rows and never promote waking sub-threads.
it("deduplicates overlapping snoozed/woken rows and never promotes waking sub-threads to roots", () => {
  const now = 5_000;
  const overlappingSnoozed = makeSummary("overlap-snoozed", { snoozedUntil: 9_000, snoozedAt: 100 });
  const overlappingWoken = makeSummary("overlap-woken", { snoozedUntil: 3_000, snoozedAt: 100 });
  const wakingSubthread = makeSummary("waking-child", {
    parentThreadId: "parent-1",
    snoozedUntil: 3_000,
    snoozedAt: 100,
  });
  const wakingPinnedSubthread = makeSummary("waking-pinned-child", {
    parentThreadId: "parent-1",
    pinnedRank: "a",
    snoozedUntil: 3_000,
    snoozedAt: 100,
  });
  const parent = makeSummary("parent-1");
  const directory: NavigationDirectoryRow = {
    key: DIRECTORY_KEY,
    kind: "directory",
    label: "repo",
    path: "/repo",
    launchpadPresent: true,
    counts: { total: 5, active: 0, unread: 0, review: 0 },
    pinnedRootCount: 0,
    unpinnedRootCount: 2,
    snoozedRootCount: 1,
    snoozedThreadCount: 1,
    snoozedCollapsed: false,
    directoryThreadsCollapsed: false,
  };
  const resource = (id: string, rows: NavigationRow[]): NavigationWindowResource => ({
    id,
    loading: false,
    state: {
      ...createNavigationPageState({ protocol: 2, consumer: "main-sidebar", query: { kind: "directory", directoryKey: DIRECTORY_KEY } }),
      page: makePage(rows),
    },
  });
  const resources = new Map<string, NavigationWindowResource>([
    [`directory:${DIRECTORY_KEY}`, resource(`directory:${DIRECTORY_KEY}`, [
      makeRow({ backend: "codex", threadId: "parent-1" }),
      makeRow({ backend: "codex", threadId: "overlap-snoozed" }, { snoozedUntil: 9_000, snoozedAt: 100 }),
      makeRow({ backend: "codex", threadId: "overlap-woken" }, { snoozedUntil: 3_000, snoozedAt: 100 }),
    ])],
    [`directory-snoozed:${DIRECTORY_KEY}`, resource(`directory-snoozed:${DIRECTORY_KEY}`, [
      makeRow({ backend: "codex", threadId: "overlap-snoozed" }, { snoozedUntil: 9_000, snoozedAt: 100 }),
      makeRow({ backend: "codex", threadId: "overlap-woken" }, { snoozedUntil: 3_000, snoozedAt: 100 }),
      makeRow({ backend: "codex", threadId: "waking-child" }, { parentThreadId: "parent-1", snoozedUntil: 3_000, snoozedAt: 100 }),
      makeRow({ backend: "codex", threadId: "waking-pinned-child" }, {
        parentThreadId: "parent-1",
        pinnedRank: "a",
        snoozedUntil: 3_000,
        snoozedAt: 100,
      }),
    ])],
  ]);
  const threadsByKey = new Map<string, NavigationThreadSummary>([
    ["codex:parent-1", parent],
    ["codex:overlap-snoozed", overlappingSnoozed],
    ["codex:overlap-woken", overlappingWoken],
    ["codex:waking-child", wakingSubthread],
    ["codex:waking-pinned-child", wakingPinnedSubthread],
  ]);

  const presented = buildPagedDirectoryPresentation({ directory, resources, threadsByKey, now });
  expect(presented.snoozedThreads.map((t) => t.id)).toEqual(["overlap-snoozed"]);
  expect(presented.unpinnedThreads.map((t) => t.id)).toEqual(["parent-1", "overlap-woken"]);
  expect(presented.directoryPinnedThreads.map((t) => t.id)).toEqual([]);
});

// Finding #10: directory-snoozed demand includes settled: "exclude" when the project has settled roots.
it("adds settled: exclude to directory-snoozed demand when the project has settled roots", () => {
  const dir: NavigationDirectoryRow = {
    key: DIRECTORY_KEY,
    kind: "directory",
    label: "repo",
    launchpadPresent: true,
    counts: { total: 4, active: 0, unread: 0, review: 0 },
    pinnedRootCount: 0,
    unpinnedRootCount: 4,
    snoozedRootCount: 1,
    settledRootCount: 1,
    snoozedCollapsed: false,
  };
  const demand = buildNavigationWindowDemand({
    browseMode: "directories",
    attentionView: { id: "win", promoteOnTurnEnd: true },
    directories: [dir],
    expandedByKey: { [DIRECTORY_KEY]: true },
    unpinnedExpandedByKey: {},
    snoozedExpandedByKey: { [DIRECTORY_KEY]: true },
  });
  expect(demand.get(`directory-snoozed:${DIRECTORY_KEY}`)?.query).toEqual({
    kind: "directory",
    directoryKey: DIRECTORY_KEY,
    snoozed: "only",
    settled: "exclude",
  });
});

// Finding #7: NavigationWindowQueries shifts anchored rows on thread/snooze/updated (including batched threadIds & remote invalidations).
it("shifts directory page anchors on batched thread/snooze/updated events", async () => {
  const t1: NavigationIdentity = { backend: "codex", threadId: "t1" };
  const t2: NavigationIdentity = { backend: "codex", threadId: "t2" };
  const t3: NavigationIdentity = { backend: "codex", threadId: "t3" };
  const capturedAnchors: Array<unknown> = [];
  const controller = new NavigationWindowQueries({
    getNavigationQueryPage: async (req) => {
      capturedAnchors.push(req.anchor);
      return makePage([makeRow(t1), makeRow(t2), makeRow(t3)]);
    },
  });
  try {
    const id = `directory-snoozed:${DIRECTORY_KEY}`;
    const demand = new Map([[id, {
      protocol: 2 as const,
      consumer: "main-sidebar" as const,
      query: { kind: "directory" as const, directoryKey: DIRECTORY_KEY, snoozed: "only" as const },
    }]]);
    controller.setDemand(demand);
    await controller.refresh();
    controller.setVisibleAnchor(id, { kind: "thread", ref: t1 });
    capturedAnchors.length = 0;

    // Batched snooze update moves both t1 and t2 out of the snoozed page -> anchor shifts to neighbor t3!
    controller.invalidate(undefined, [{ scope: "local" }], {
      backend: "codex",
      notification: {
        method: "thread/snooze/updated",
        params: { threadId: "t1", threadIds: ["t1", "t2"] },
      },
    });
    await controller.refresh(undefined, undefined, true);
    expect(capturedAnchors).toEqual([{ kind: "thread", ref: t3 }]);
  } finally {
    controller.dispose();
  }
});
