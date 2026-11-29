import fc from "fast-check";
import { expect, it } from "vitest";
import type { NavigationDirectoryRow, NavigationIdentity, NavigationQueryPage, NavigationRow } from "@pwragent/shared/contracts/navigation";
import {
  addVisibleMountedOwnerDemand,
  buildNavigationWindowDemand,
  visibleDisclosedNavigationParents,
} from "../navigation-window-demand";
import { indexLoadedDirectoryRows, indexLoadedThreadRows, type NavigationLoadedRows } from "../navigation-loaded-rows";
import { navigationIdentityKey } from "../navigation-query-state";
import { reconcileLoadedNavigationRows } from "../useThreadNavigation";

/**
 * The sidebar asks the owner for a project's Settled section only when the
 * project has settled roots and the section is open, and Unpinned then asks
 * for the rest. Each open tray in such a project leaves out the sub-threads
 * settled apart from it. The Settled fold never decides Unpinned, and a
 * project with nothing settled asks exactly what it asked before Settle
 * existed.
 */

const KEYS = ["directory:a", "directory:b", "directory:c"];
const fold = fc.option(fc.boolean(), { nil: undefined });

const directoryRow = (key: string) => fc.record({
  directoryThreadsCollapsed: fold,
  settledCollapsed: fold,
  settledRootCount: fc.option(fc.integer({ min: 0, max: 3 }), { nil: undefined }),
}).map((spec): NavigationDirectoryRow => ({
  key, kind: "directory", label: key, launchpadPresent: true,
  counts: { total: 10, active: 0, unread: 0, review: 0 }, pinnedRootCount: 1, unpinnedRootCount: 9,
  ...(spec.directoryThreadsCollapsed !== undefined ? { directoryThreadsCollapsed: spec.directoryThreadsCollapsed } : {}),
  ...(spec.settledCollapsed !== undefined ? { settledCollapsed: spec.settledCollapsed } : {}),
  ...(spec.settledRootCount !== undefined ? { settledRootCount: spec.settledRootCount } : {}),
}));

const folds = fc.dictionary(fc.constantFrom(...KEYS), fc.boolean());
const scenario = fc.record({
  directories: fc.tuple(...KEYS.map(directoryRow)),
  expandedByKey: folds,
  unpinnedExpandedByKey: folds,
  settledExpandedByKey: fc.option(folds, { nil: undefined }),
});

type Scenario = typeof scenario extends fc.Arbitrary<infer T> ? T : never;

/** One open tray per project. */
const trayParent = (key: string) => ({ backend: "codex" as const, threadId: `parent-${key}` });

const demandOf = (input: Scenario, directories: readonly NavigationDirectoryRow[]) =>
  buildNavigationWindowDemand({
    browseMode: "directories", attentionView: { id: "window", promoteOnTurnEnd: true },
    directories, expandedByKey: input.expandedByKey, unpinnedExpandedByKey: input.unpinnedExpandedByKey,
    ...(input.settledExpandedByKey ? { settledExpandedByKey: input.settledExpandedByKey } : {}),
    disclosedParents: KEYS.map(trayParent),
    disclosedParentDirectoryKeys: new Map(KEYS.map((key) => [navigationIdentityKey(trayParent(key)), key])),
  });

it("asks for Settled only when a project has settled roots and the section is open", () => {
  fc.assert(fc.property(scenario, (input) => {
    const demand = demandOf(input, input.directories);
    for (const directory of input.directories) {
      const expanded = input.expandedByKey[directory.key] ?? false;
      const hasSettled = (directory.settledRootCount ?? 0) > 0;
      // Folded unless chosen open, here first, then on the owner.
      const settledOpen = input.settledExpandedByKey?.[directory.key] ?? directory.settledCollapsed === false;
      const unpinnedOpen = input.unpinnedExpandedByKey[directory.key] ?? !directory.directoryThreadsCollapsed;
      const settled = demand.get(`directory-settled:${directory.key}`);
      expect(Boolean(settled)).toBe(expanded && hasSettled && settledOpen);
      if (settled) expect(settled.query).toEqual({ kind: "directory", directoryKey: directory.key, roots: "unpinned", settled: "only" });
      const unpinned = demand.get(`directory:${directory.key}`);
      expect(Boolean(unpinned)).toBe(expanded && unpinnedOpen);
      if (unpinned) {
        expect(unpinned.query).toEqual({ kind: "directory", directoryKey: directory.key, roots: "unpinned",
          ...(hasSettled ? { settled: "exclude" } : {}) });
      }
      expect(demand.get(`children:${navigationIdentityKey(trayParent(directory.key))}`)?.query).toEqual({ kind: "children",
        parent: trayParent(directory.key), directoryKey: directory.key, ...(hasSettled ? { settled: "exclude" } : {}) });
    }
  }));
});

  it("asks exactly what it asked before Settle for projects with nothing settled (upgrade oracle)", () => {
    fc.assert(fc.property(scenario, (input) => {
      const unsettled = input.directories.map((directory) =>
        (directory.settledRootCount ?? 0) > 0 ? { ...directory, settledRootCount: 0 } : directory);
      // Before Settle, a row carried no Settled fields and the window had no Settled folds.
      const before = unsettled.map(({ settledCollapsed: _fold, settledRootCount: _count, ...rest }) => rest);
      const demand = demandOf(input, unsettled);
      expect(demand).toEqual(demandOf({ ...input, settledExpandedByKey: undefined }, before));
      expect([...demand.keys()].some((key) => key.startsWith("directory-settled:"))).toBe(false);
    }));
  });

function settledPage(directoryKey: string, rows: readonly NavigationRow[]): NavigationQueryPage {
  return {
    protocol: 2, queryKey: `q:${directoryKey}`, generation: "g", ownerEpoch: "o", countsRevision: "c",
    coverage: { state: "complete" }, counts: { total: rows.length, active: 0, unread: 0, review: 0 }, complete: true,
    selectionDirectory: {
      key: directoryKey, kind: "directory", label: directoryKey, launchpadPresent: true,
      counts: { total: rows.length, active: 0, unread: 0, review: 0 }, pinnedRootCount: 0, unpinnedRootCount: rows.length,
    },
    entries: rows.map((row) => ({ row, placement: { kind: "root" as const }, orderKey: row.id })),
  };
}

function makeRow(ref: NavigationIdentity, options: { settledAt?: number; ordinaryChildCount?: number } = {}): NavigationRow {
  return {
    ref, rowRevision: `rev:${ref.threadId}:${options.settledAt ?? "open"}`, id: ref.threadId, source: ref.backend,
    title: ref.threadId, titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false },
    ordinaryChildCount: options.ordinaryChildCount ?? 0, nativeSubAgentGroupPresent: false,
    queueCount: 0, queueState: "unknown",
    ...(options.settledAt !== undefined ? { settledAt: options.settledAt } : {}),
  };
}

it("never demands settled trays or mounted owners while Settled is collapsed, and demands both once open", () => {
  fc.assert(fc.property(scenario, (input) => {
    const baseDemand = buildNavigationWindowDemand({
      browseMode: "directories", attentionView: { id: "window", promoteOnTurnEnd: true },
      directories: input.directories, expandedByKey: input.expandedByKey,
      unpinnedExpandedByKey: input.unpinnedExpandedByKey,
      ...(input.settledExpandedByKey ? { settledExpandedByKey: input.settledExpandedByKey } : {}),
      disclosedParents: [],
    });
    const pages = new Map<string, NavigationQueryPage>();
    const disclosedParents: NavigationIdentity[] = [];
    for (const directory of input.directories) {
      const settledParent: NavigationIdentity = { backend: "codex", threadId: `settled-parent-${directory.key}` };
      const settledChild: NavigationIdentity = { backend: "codex", threadId: `settled-child-${directory.key}` };
      const settledRemote: NavigationIdentity = { backend: "codex", threadId: `settled-remote-${directory.key}`, ownerInstanceId: `peer-${directory.key}` };
      disclosedParents.push(settledParent, settledChild);
      // Even when a cached settled page still sits in `pages`, collapsing
      // Settled must prevent both child-tray and mounted-owner demand.
      pages.set(`directory-settled:${directory.key}`, settledPage(directory.key, [
        makeRow(settledParent, { settledAt: 100, ordinaryChildCount: 1 }),
        makeRow(settledRemote, { settledAt: 101 }),
      ]));
      pages.set(`children:${navigationIdentityKey(settledParent)}`, {
        ...settledPage(directory.key, [makeRow(settledChild, { ordinaryChildCount: 1 })]),
        entries: [{ row: makeRow(settledChild, { ordinaryChildCount: 1 }),
          placement: { kind: "child", parent: settledParent }, orderKey: settledChild.threadId }],
      });
    }
    const directoryKeysByParent = new Map<string, string>();
    const visible = visibleDisclosedNavigationParents({
      collectionIds: baseDemand.keys(), pages, disclosedParents, directoryKeysByParent,
    });
    const fullDemand = buildNavigationWindowDemand({
      browseMode: "directories", attentionView: { id: "window", promoteOnTurnEnd: true },
      directories: input.directories, expandedByKey: input.expandedByKey,
      unpinnedExpandedByKey: input.unpinnedExpandedByKey,
      ...(input.settledExpandedByKey ? { settledExpandedByKey: input.settledExpandedByKey } : {}),
      disclosedParents: visible, disclosedParentDirectoryKeys: directoryKeysByParent,
    });
    addVisibleMountedOwnerDemand({ demand: fullDemand, pages });
    for (const directory of input.directories) {
      const expanded = input.expandedByKey[directory.key] ?? false;
      const hasSettled = (directory.settledRootCount ?? 0) > 0;
      const settledOpen = input.settledExpandedByKey?.[directory.key] ?? directory.settledCollapsed === false;
      const shouldLoad = expanded && hasSettled && settledOpen;
      const parentKey = navigationIdentityKey({ backend: "codex", threadId: `settled-parent-${directory.key}` });
      const childKey = navigationIdentityKey({ backend: "codex", threadId: `settled-child-${directory.key}` });
      expect(fullDemand.has(`directory-settled:${directory.key}`)).toBe(shouldLoad);
      expect(fullDemand.has(`children:${parentKey}`)).toBe(shouldLoad);
      expect(fullDemand.has(`children:${childKey}`)).toBe(shouldLoad);
      expect(fullDemand.has(`visible-owner:${JSON.stringify(`peer-${directory.key}`)}:0`)).toBe(shouldLoad);
      if (shouldLoad) {
        expect(fullDemand.get(`children:${parentKey}`)?.query).toEqual({
          kind: "children", parent: { backend: "codex", threadId: `settled-parent-${directory.key}` },
          directoryKey: directory.key, settled: "exclude",
        });
      }
    }
  }));
});

it("admits a selected settled root's disclosed tray when Settled is closed and Unpinned is open", () => {
  const key = "directory:a";
  const selectedSettled: NavigationIdentity = { backend: "codex", threadId: "selected-settled" };
  const otherSettled: NavigationIdentity = { backend: "codex", threadId: "other-settled" };
  const pages = new Map<string, NavigationQueryPage>([
    ["selected-context", settledPage(key, [makeRow(selectedSettled, { settledAt: 500, ordinaryChildCount: 2 })])],
    [`directory-settled:${key}`, settledPage(key, [
      makeRow(selectedSettled, { settledAt: 500, ordinaryChildCount: 2 }),
      makeRow(otherSettled, { settledAt: 501, ordinaryChildCount: 2 }),
    ])],
  ]);
  const directoryKeysByParent = new Map<string, string>();
  expect(visibleDisclosedNavigationParents({
    collectionIds: [`directory-pins:${key}`, `directory:${key}`],
    pages,
    disclosedParents: [selectedSettled, otherSettled],
    directoryKeysByParent,
  })).toEqual([selectedSettled]);
  expect(directoryKeysByParent.get(navigationIdentityKey(selectedSettled))).toBe(key);
});

it("updates reconciled thread rows whenever settledAt changes with all other fields identical", () => {
  const baseThread = makeRow({ backend: "codex", threadId: "t1" });
  const rowsFor = (settledAt?: number): NavigationLoadedRows => ({
    threadRows: indexLoadedThreadRows([settledAt !== undefined ? { ...baseThread, settledAt } : baseThread]),
    directoryRows: indexLoadedDirectoryRows([]),
  });
  fc.assert(fc.property(
    fc.option(fc.integer({ min: 1, max: 10_000 }), { nil: undefined }),
    fc.option(fc.integer({ min: 1, max: 10_000 }), { nil: undefined }),
    (before, after) => {
      const previous = rowsFor(before);
      const next = rowsFor(after);
      const reconciled = reconcileLoadedNavigationRows(previous, next);
      expect(reconciled.threadRows.get("codex:t1")?.settledAt).toBe(after);
      if (before === after) expect(reconciled).toBe(previous);
      else expect(reconciled).not.toBe(previous);
    },
  ));
});
