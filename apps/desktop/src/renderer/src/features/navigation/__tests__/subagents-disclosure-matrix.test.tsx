import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  NavigationDirectoryRow,
  NavigationQueryPage,
  NavigationQueryRequest,
  NavigationRow,
} from "@pwragent/shared/contracts/navigation";
import { Sidebar } from "../Sidebar";
import { createNavigationPageState } from "../../../lib/navigation-query-state";
import type { NavigationWindowResource } from "../../../lib/navigation-window-queries";
import { subthreadTrayContent } from "../subthread-trays";

// A row's chevron folds its child threads, and only those. A thread's own
// sub-agents are not threads: their "Sub-agents" line has its own disclosure.
// Before this rule, a thread whose only children were sub-agents drew a
// chevron, and folding it hid the Sub-agents line — two disclosures for one
// list, and a fold that looked like it owned threads that did not exist.
//
// The oracle, for every lens, pin state, and combination of child threads,
// sub-agents and saved fold:
// - the row draws a chevron exactly when it has child threads;
// - its Sub-agents line shows exactly when it has sub-agents, folded or not;
// - a child row shows exactly when it exists and the fold is open.

const directory: NavigationDirectoryRow = { key: "directory:/repo", label: "Repo", path: "/repo", kind: "directory",
  counts: { total: 1, pinned: 1, active: 0, unread: 0, review: 0 }, pinnedRootCount: 1, unpinnedRootCount: 1,
  launchpadPresent: false };

function navRow(id: string, extra: Partial<NavigationRow> = {}): NavigationRow {
  return { id, source: "claude", title: id, titleSource: "explicit", ref: { backend: "claude", threadId: id },
    rowRevision: "r", linkedDirectories: [{ id: "/repo", kind: "local", label: "Repo", path: "/repo" }],
    inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false, queueCount: 0,
    queueState: "unknown", ...extra };
}

function resource(
  id: string,
  query: NavigationQueryRequest["query"],
  patch: Partial<NavigationQueryPage>,
): NavigationWindowResource {
  const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", pageSize: 10, query };
  return { id, loading: false, state: { ...createNavigationPageState(request), page: {
    protocol: 2, queryKey: id, generation: "g", ownerEpoch: "owner", countsRevision: "r",
    coverage: { state: "complete" }, counts: directory.counts, entries: [], directories: [], complete: true, ...patch,
  } } };
}

type Case = {
  browseMode: "directories" | "inbox";
  pinned: boolean;
  childThreads: boolean;
  subAgents: boolean;
  collapsed: boolean;
};

function mount(c: Case) {
  const parent = navRow("parent", {
    title: "Parent",
    ordinaryChildCount: c.childThreads ? 1 : 0,
    nativeSubAgentGroupPresent: c.subAgents,
    nativeSubAgentCount: c.subAgents ? 1 : 0,
    subthreadsCollapsed: c.collapsed,
    ...(c.pinned ? { pinnedRank: "1" } : {}),
  });
  const child = navRow("child", { title: "Child", parentThreadId: "parent" });
  const rootEntries = [{ row: parent, placement: { kind: "root" as const }, orderKey: "0" }];
  const directoryKey = c.browseMode === "directories" ? directory.key : undefined;
  const childrenId = 'children:[null,"claude","parent"]';
  const resources = new Map<string, NavigationWindowResource>([
    ["directory-index", resource("directory-index", { kind: "directory-index" }, { directories: [directory] })],
    [`directory-pins:${directory.key}`, resource(`directory-pins:${directory.key}`,
      { kind: "directory", directoryKey: directory.key, roots: "pinned" },
      { entries: c.pinned ? rootEntries : [] })],
    [`directory:${directory.key}`, resource(`directory:${directory.key}`,
      { kind: "directory", directoryKey: directory.key, roots: "unpinned" },
      { entries: c.pinned ? [] : rootEntries })],
    ["lens", resource("lens", { kind: "lens", lens: "inbox" }, { entries: rootEntries })],
  ]);
  if (c.childThreads) {
    resources.set(childrenId, resource(childrenId, { kind: "children", parent: parent.ref, directoryKey }, {
      entries: [{ row: child, placement: { kind: "child" as const, parent: parent.ref }, orderKey: "0" }],
    }));
  }
  const navigation = { resources, presentationReady: true, directories: [directory],
    selectedDirectoryKeys: [directory.key], connected: true, invalidate: () => undefined,
    refresh: async () => undefined, loadMore: vi.fn(async () => undefined), rebaseline: async () => undefined,
    restart: async () => undefined, setVisibleAnchor: () => undefined };
  return render(<Sidebar backends={[]} browseMode={c.browseMode} directories={[directory]}
    threads={c.childThreads ? [parent, child] : [parent]}
    loading={false} selectedItemKey="claude:parent" selectedThreadDirectoryKeys={[directory.key]}
    pagedNavigation={navigation} onBrowseModeChange={() => undefined} onSelectThread={() => undefined}
    onCreateThread={async () => undefined} onOpenLaunchpad={async () => undefined}
    onSetSubthreadsCollapsed={vi.fn(async () => undefined)} />);
}

const cases: Case[] = [];
for (const browseMode of ["directories", "inbox"] as const) {
  for (const pinned of [true, false]) {
    for (const childThreads of [false, true]) {
      for (const subAgents of [false, true]) {
        for (const collapsed of [false, true]) {
          cases.push({ browseMode, pinned, childThreads, subAgents, collapsed });
        }
      }
    }
  }
}

function label(c: Case): string {
  return `${c.browseMode} ${c.pinned ? "pinned" : "unpinned"}: `
    + `${c.childThreads ? "child thread" : "no child thread"}, `
    + `${c.subAgents ? "sub-agents" : "no sub-agents"}, ${c.collapsed ? "folded" : "open"}`;
}

describe("a row's chevron folds child threads, never sub-agents", () => {
  it.each(cases.map((c) => [label(c), c] as const))("%s", (_name, c) => {
    const view = mount(c);
    try {
      const chevron = screen.queryByRole("button", { name: /sub-threads for Parent$/ });
      const subAgentsLine = screen.queryByRole("button", { name: /sub-agents for Parent$/ });
      const childRow = screen.queryByRole("button", { name: "Child" });
      const tray = document.querySelector<HTMLElement>('[data-subthread-tray="claude:parent"]');
      const childRowShown = c.childThreads && !c.collapsed;
      expect({
        chevron: chevron !== null,
        subAgentsLine: subAgentsLine !== null,
        childRow: childRow !== null,
        // A tray is named for what it holds: no thread rows, no "Sub-threads".
        trayLabel: tray?.getAttribute("aria-label") ?? null,
      }).toEqual({
        chevron: c.childThreads,
        subAgentsLine: c.subAgents,
        childRow: childRowShown,
        trayLabel: childRowShown
          ? "Sub-threads of Parent"
          : c.subAgents ? "Sub-agents of Parent" : null,
      });
    } finally {
      view.unmount();
    }
  });
});

describe("subthreadTrayContent", () => {
  const inputs = [0, 2].flatMap((ordinaryChildCount) => [false, true].flatMap((hasNativeSubAgents) =>
    [false, true].flatMap((collapsed) => [false, true].map((startsSubthread) =>
      ({ ordinaryChildCount, hasNativeSubAgents, collapsed, startsSubthread })))));

  it.each(inputs)("sub-agents never decide whether child rows show: %o", (input) => {
    expect(subthreadTrayContent(input).childRows)
      .toBe(subthreadTrayContent({ ...input, hasNativeSubAgents: !input.hasNativeSubAgents }).childRows);
  });

  it.each(inputs)("the fold never hides the Sub-agents line: %o", (input) => {
    if (input.hasNativeSubAgents) expect(subthreadTrayContent(input).drawn).toBe(true);
  });

  it.each(inputs)("a fold hides child rows unless a sub-thread is starting: %o", (input) => {
    if (input.collapsed && !input.startsSubthread) expect(subthreadTrayContent(input).childRows).toBe(false);
    if (input.startsSubthread) expect(subthreadTrayContent(input).childRows).toBe(true);
  });

  it.each(inputs)("an open fold shows the child rows that exist: %o", (input) => {
    if (!input.collapsed && input.ordinaryChildCount > 0) expect(subthreadTrayContent(input).childRows).toBe(true);
    if (input.ordinaryChildCount === 0 && !input.startsSubthread) expect(subthreadTrayContent(input).childRows).toBe(false);
  });

  it.each(inputs)("a tray with nothing in it is not drawn: %o", (input) => {
    const { drawn, childRows } = subthreadTrayContent(input);
    expect(drawn).toBe(childRows || input.hasNativeSubAgents);
  });
});
