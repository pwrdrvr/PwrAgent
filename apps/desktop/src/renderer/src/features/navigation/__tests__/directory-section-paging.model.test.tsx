import "@testing-library/jest-dom/vitest";
import fc from "fast-check";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useMemo, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  NavigationDirectoryRow,
  NavigationIdentity,
  NavigationQueryPage,
  NavigationQueryRequest,
  NavigationRow,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { DirectoriesList } from "../DirectoriesList";
import { Sidebar } from "../Sidebar";
import { SubthreadPagination } from "../SubthreadPagination";
import { createNavigationPageState } from "../../../lib/navigation-query-state";
import type { NavigationWindowResource } from "../../../lib/navigation-window-queries";
import { useBoundedNavigationWindow } from "../../../lib/useBoundedNavigationWindow";

/**
 * Invariant: whenever a directory section (Pinned, Unpinned, Snoozed, or
 * Settled) is open and showing a partial slice of its threads — including a
 * terminal tail page seeked to an off-page selected thread (`rangeStart > 0`,
 * `nextCursor: undefined`) — the rendered sidebar must offer controls that
 * let the operator reach every thread in that section from index 0 to N-1.
 */

type Section = "pinned" | "unpinned" | "snoozed" | "settled";

const NOW = Date.now();
const DIR_KEY = "directory:/repo";
const PAGE_SIZE = 3;

const BUTTON_LABELS: Record<Section, { fromStart: string; loadMore: string; reload: string }> = {
  pinned: {
    fromStart: "Show pinned threads from beginning",
    loadMore: "Load more pinned threads",
    reload: "Reload pinned threads",
  },
  unpinned: {
    fromStart: "Show threads from beginning",
    loadMore: "Load more threads",
    reload: "Reload this directory",
  },
  snoozed: {
    fromStart: "Show snoozed threads from beginning",
    loadMore: "Load more snoozed threads",
    reload: "Reload snoozed threads",
  },
  settled: {
    fromStart: "Show settled threads from beginning",
    loadMore: "Load more settled threads",
    reload: "Reload settled threads",
  },
};

function makeRow(section: Section, index: number): NavigationRow {
  const id = `${section}-${index}`;
  return {
    id,
    source: "codex",
    title: `${section} thread ${index}`,
    titleSource: "explicit",
    ref: { backend: "codex", threadId: id },
    rowRevision: `rev-${id}`,
    createdAt: NOW - index * 1_000,
    updatedAt: NOW - index * 1_000,
    linkedDirectories: [{ id: "/repo", kind: "local", label: "Repo", path: "/repo" }],
    inbox: { inInbox: false },
    ordinaryChildCount: 0,
    nativeSubAgentGroupPresent: false,
    queueCount: 0,
    queueState: "unknown",
    ...(section === "pinned" ? { pinnedRank: String(index + 1).padStart(4, "0") } : {}),
    ...(section === "snoozed" ? { snoozedAt: NOW - 10_000, snoozedUntil: NOW + 3_600_000 + index * 1_000 } : {}),
    ...(section === "settled" ? { settledAt: NOW - 5_000 - index * 1_000 } : {}),
  };
}

function makeFixtureData(counts: Record<Section, number>) {
  const rowsBySection: Record<Section, NavigationRow[]> = {
    pinned: Array.from({ length: counts.pinned }, (_, i) => makeRow("pinned", i)),
    unpinned: Array.from({ length: counts.unpinned }, (_, i) => makeRow("unpinned", i)),
    snoozed: Array.from({ length: counts.snoozed }, (_, i) => makeRow("snoozed", i)),
    settled: Array.from({ length: counts.settled }, (_, i) => makeRow("settled", i)),
  };
  const allRows = [
    ...rowsBySection.pinned,
    ...rowsBySection.unpinned,
    ...rowsBySection.snoozed,
    ...rowsBySection.settled,
  ];
  const byId = new Map(allRows.map((row) => [row.id, row]));
  const total = allRows.length;
  const directory: NavigationDirectoryRow = {
    key: DIR_KEY,
    kind: "directory",
    label: "Repo",
    path: "/repo",
    counts: { total, pinned: counts.pinned, active: 0, unread: 0, review: 0 },
    pinnedRootCount: counts.pinned,
    unpinnedRootCount: counts.unpinned + counts.settled + counts.snoozed,
    unpinnedThreadCount: counts.unpinned + counts.settled + counts.snoozed,
    directoryThreadsCollapsed: true,
    ...(counts.settled > 0
      ? {
          settledRootCount: counts.settled,
          settledThreadCount: counts.settled,
          settledUnpinnedRootCount: counts.settled,
          settledUnpinnedThreadCount: counts.settled,
          settledCollapsed: true,
        }
      : {}),
    ...(counts.snoozed > 0
      ? {
          snoozedRootCount: counts.snoozed,
          snoozedThreadCount: counts.snoozed,
          snoozedUnpinnedRootCount: counts.snoozed,
          snoozedUnpinnedThreadCount: counts.snoozed,
          snoozedCollapsed: true,
          nextSnoozeWakeAt: NOW + 3_600_000,
        }
      : {}),
    launchpadPresent: false,
  };
  return { rowsBySection, allRows, byId, directory };
}

function makeDesktopApi(data: ReturnType<typeof makeFixtureData>) {
  let generation = 1;
  const getNavigationQueryPage = vi.fn(async (request: NavigationQueryRequest): Promise<NavigationQueryPage> => {
    const base: Omit<NavigationQueryPage, "entries" | "directories" | "complete"> = {
      protocol: 2,
      queryKey: JSON.stringify(request.query),
      generation: `g-${generation}`,
      ownerEpoch: "owner-1",
      countsRevision: `rev-${generation}`,
      coverage: { state: "complete" },
      counts: data.directory.counts,
    };
    if (request.query.kind === "directory-index") {
      return { ...base, entries: [], directories: [data.directory], complete: true };
    }
    if (request.query.kind === "exact") {
      const entries = request.query.identities
        .map((ref) => data.byId.get(ref.threadId))
        .filter((row): row is NavigationRow => Boolean(row))
        .map((row) => ({ row, placement: { kind: "root" as const }, orderKey: row.id }));
      return { ...base, selectionDirectory: data.directory, entries, directories: [], complete: true };
    }
    if (request.query.kind === "directory") {
      const section: Section = request.query.roots === "pinned"
        ? "pinned"
        : request.query.settled === "only"
          ? "settled"
          : request.query.snoozed === "only"
            ? "snoozed"
            : "unpinned";
      const list = data.rowsBySection[section];
      let offset = 0;
      if (request.cursor) {
        offset = Number(request.cursor);
      } else if (request.anchor?.kind === "thread") {
        const anchorThreadId = request.anchor.ref.threadId;
        const idx = list.findIndex((row) => row.id === anchorThreadId);
        offset = idx >= 0 ? idx : 0;
      }
      const pageSize = Math.min(request.pageSize ?? PAGE_SIZE, PAGE_SIZE);
      const slice = list.slice(offset, offset + pageSize);
      const nextOffset = offset + slice.length;
      const nextCursor = nextOffset < list.length ? String(nextOffset) : undefined;
      return {
        ...base,
        selectionDirectory: data.directory,
        entries: slice.map((row, i) => ({ row, placement: { kind: "root" as const }, orderKey: String(offset + i) })),
        directories: [],
        complete: !nextCursor,
        ...(offset > 0 ? { rangeStart: offset } : {}),
        ...(nextCursor ? { nextCursor } : {}),
      };
    }
    return { ...base, entries: [], directories: [], complete: true };
  });
  const releaseNavigationQuery = vi.fn(async () => undefined);
  return {
    desktopApi: { getNavigationQueryPage, releaseNavigationQuery },
    bumpGeneration: () => { generation += 1; },
  };
}

type HarnessControls = {
  select: (ref: NavigationIdentity | undefined) => void;
  setSectionOpen: (section: "unpinned" | "snoozed" | "settled", open: boolean) => void;
  reveal: () => void;
  invalidateAndRefresh: () => Promise<void>;
  getReady: () => boolean;
  getResource: (id: string) => ReturnType<typeof useBoundedNavigationWindow>["resources"] extends ReadonlyMap<string, infer R> ? R | undefined : never;
};

const ATTENTION_VIEW = { id: "view-1", promoteOnTurnEnd: false } as const;
const EXPANDED_BY_KEY: Readonly<Record<string, boolean>> = { [DIR_KEY]: true };
const SELECTED_DIRECTORY_KEYS: readonly string[] = [DIR_KEY];

function Harness(props: {
  data: ReturnType<typeof makeFixtureData>;
  desktopApi: ReturnType<typeof makeDesktopApi>["desktopApi"];
  initialSelected?: NavigationIdentity;
  initialOpen: Record<"unpinned" | "snoozed" | "settled", boolean>;
  onControls: (controls: HarnessControls) => void;
}) {
  const [selectedRef, setSelectedRef] = useState<NavigationIdentity | undefined>(props.initialSelected);
  const [unpinnedOpen, setUnpinnedOpen] = useState(props.initialOpen.unpinned);
  const [snoozedOpen, setSnoozedOpen] = useState(props.initialOpen.snoozed);
  const [settledOpen, setSettledOpen] = useState(props.initialOpen.settled);
  const [revealSeq, setRevealSeq] = useState(0);

  const unpinnedExpandedByKey = useMemo(() => ({ [DIR_KEY]: unpinnedOpen }), [unpinnedOpen]);
  const snoozedExpandedByKey = useMemo(() => ({ [DIR_KEY]: snoozedOpen }), [snoozedOpen]);
  const settledExpandedByKey = useMemo(() => ({ [DIR_KEY]: settledOpen }), [settledOpen]);

  const pagedNavigation = useBoundedNavigationWindow({
    desktopApi: props.desktopApi,
    enabled: true,
    visible: true,
    browseMode: "directories",
    attentionView: ATTENTION_VIEW,
    expandedByKey: EXPANDED_BY_KEY,
    unpinnedExpandedByKey,
    snoozedExpandedByKey,
    settledExpandedByKey,
    selectedRef,
    selectedDirectoryKeys: SELECTED_DIRECTORY_KEYS,
  });

  const directory: NavigationDirectoryRow = {
    ...(pagedNavigation.directories[0] ?? props.data.directory),
    directoryThreadsCollapsed: !unpinnedOpen,
    ...(props.data.rowsBySection.snoozed.length > 0 ? { snoozedCollapsed: !snoozedOpen } : {}),
    ...(props.data.rowsBySection.settled.length > 0 ? { settledCollapsed: !settledOpen } : {}),
  };

  props.onControls({
    select: setSelectedRef,
    setSectionOpen: (section, open) => {
      if (section === "unpinned") setUnpinnedOpen(open);
      else if (section === "snoozed") setSnoozedOpen(open);
      else setSettledOpen(open);
    },
    reveal: () => setRevealSeq((n) => n + 1),
    invalidateAndRefresh: async () => {
      pagedNavigation.invalidate();
      await pagedNavigation.refresh();
    },
    getReady: () => pagedNavigation.presentationReady,
    getResource: (id) => pagedNavigation.resources.get(id),
  });

  const threads: NavigationThreadSummary[] = props.data.allRows;
  const selectedItemKey = selectedRef ? buildThreadIdentityKey(selectedRef.backend, selectedRef.threadId) : undefined;

  return (
    <DirectoriesList
      directories={[directory]}
      threads={threads}
      selectedItemKey={selectedItemKey}
      selectedThreadDirectoryKeys={[DIR_KEY]}
      pagedNavigation={pagedNavigation}
      snoozeClockNow={NOW}
      revealSelectedThreadRequest={revealSeq > 0 ? revealSeq : undefined}
      onOpenLaunchpad={async () => undefined}
      onOpenThreadContextMenu={() => undefined}
      onReorderThreadPins={async () => undefined}
      onSelectThread={(thread) => setSelectedRef({ backend: thread.source, threadId: thread.id })}
      onSetDirectoryThreadsCollapsed={async (_dir, collapsed) => { setUnpinnedOpen(!collapsed); }}
      onSetDirectorySnoozedCollapsed={async (_dir, collapsed) => { setSnoozedOpen(!collapsed); }}
      onSetDirectorySettledCollapsed={async (_dir, collapsed) => { setSettledOpen(!collapsed); }}
      onSetSubthreadsCollapsed={async () => undefined}
      onUpdateSubthreadOrder={async () => undefined}
    />
  );
}

type Command =
  | { kind: "select"; section: Section; index: number }
  | { kind: "toggle"; section: "unpinned" | "snoozed" | "settled"; open: boolean }
  | { kind: "reveal" }
  | { kind: "clickFromStart"; section: Section }
  | { kind: "clickLoadMore"; section: Section }
  | { kind: "refresh" };

type Scenario = {
  counts: Record<Section, number>;
  initialSection: Section;
  initialIndex: number;
  commands: Command[];
};

const sectionArb = fc.constantFrom<Section>("pinned", "unpinned", "snoozed", "settled");
const collapsibleSectionArb = fc.constantFrom<"unpinned" | "snoozed" | "settled">("unpinned", "snoozed", "settled");

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("select" as const), section: sectionArb, index: fc.integer({ min: 0, max: 9 }) }),
  fc.record({ kind: fc.constant("toggle" as const), section: collapsibleSectionArb, open: fc.boolean() }),
  fc.constant({ kind: "reveal" as const }),
  fc.record({ kind: fc.constant("clickFromStart" as const), section: sectionArb }),
  fc.record({ kind: fc.constant("clickLoadMore" as const), section: sectionArb }),
  fc.constant({ kind: "refresh" as const }),
);

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  counts: fc.record({
    pinned: fc.integer({ min: 0, max: 6 }),
    unpinned: fc.integer({ min: 0, max: 8 }),
    snoozed: fc.integer({ min: 0, max: 8 }),
    settled: fc.integer({ min: 0, max: 8 }),
  }).filter((c) => c.pinned + c.unpinned + c.snoozed + c.settled > 0),
  initialSection: sectionArb,
  initialIndex: fc.integer({ min: 0, max: 9 }),
  commands: fc.array(commandArb, { minLength: 1, maxLength: 12, size: "max" }),
});

function resourceIdFor(section: Section): string {
  if (section === "pinned") return `directory-pins:${DIR_KEY}`;
  if (section === "unpinned") return `directory:${DIR_KEY}`;
  if (section === "snoozed") return `directory-snoozed:${DIR_KEY}`;
  return `directory-settled:${DIR_KEY}`;
}

async function replay(input: Scenario) {
  cleanup();
  const data = makeFixtureData(input.counts);
  const api = makeDesktopApi(data);
  const initialList = data.rowsBySection[input.initialSection];
  const initialRow = initialList.length > 0 ? initialList[input.initialIndex % initialList.length] : data.allRows[0];
  let controls!: HarnessControls;
  const openState: Record<"unpinned" | "snoozed" | "settled", boolean> = {
    unpinned: input.counts.pinned === 0 && input.counts.unpinned > 0,
    snoozed: false,
    settled: false,
  };

  render(
    <Harness
      data={data}
      desktopApi={api.desktopApi}
      initialSelected={initialRow ? initialRow.ref : undefined}
      initialOpen={openState}
      onControls={(next) => { controls = next; }}
    />,
  );

  const settle = async () => {
    // Let any post-load useEffect (e.g. off-page selection rebaseline) schedule
    // before checking that all resources are idle.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(controls.getReady()).toBe(true);
      for (const section of ["pinned", "unpinned", "snoozed", "settled"] as const) {
        const res = controls.getResource(resourceIdFor(section));
        if (res) {
          expect(res.loading).toBe(false);
          expect(res.loadingMore).toBeFalsy();
        }
      }
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(controls.getReady()).toBe(true);
      for (const section of ["pinned", "unpinned", "snoozed", "settled"] as const) {
        const res = controls.getResource(resourceIdFor(section));
        if (res) {
          expect(res.loading).toBe(false);
          expect(res.loadingMore).toBeFalsy();
        }
      }
    });
  };

  const checkSectionControls = (label: string) => {
    for (const section of ["pinned", "unpinned", "snoozed", "settled"] as const) {
      if (section !== "pinned" && !openState[section]) continue;
      if (data.rowsBySection[section].length === 0) continue;
      const res = controls.getResource(resourceIdFor(section));
      const page = res?.state.page;
      if (!res || !page) continue;
      const labels = BUTTON_LABELS[section];
      if ((page.rangeStart ?? 0) > 0 && !res.state.rebaselineRequired) {
        expect(
          screen.queryByRole("button", { name: labels.fromStart }),
          `${label}: ${section} has rangeStart=${page.rangeStart} without "${labels.fromStart}" button`,
        ).toBeInTheDocument();
      }
      if (page.nextCursor && !res.state.rebaselineRequired) {
        expect(
          screen.queryByRole("button", { name: labels.loadMore }),
          `${label}: ${section} has nextCursor=${page.nextCursor} without "${labels.loadMore}" button`,
        ).toBeInTheDocument();
      }
    }
  };

  const clickAndSettle = async (button: HTMLElement, section: Section, expectChange: "fromStart" | "loadMore") => {
    const beforeLen = controls.getResource(resourceIdFor(section))?.state.page?.entries.length ?? 0;
    const beforeStart = controls.getResource(resourceIdFor(section))?.state.page?.rangeStart ?? 0;
    fireEvent.click(button);
    await waitFor(() => {
      const res = controls.getResource(resourceIdFor(section));
      expect(res?.loading).toBe(false);
      expect(res?.loadingMore).toBeFalsy();
      if (expectChange === "fromStart" && beforeStart > 0) {
        expect(res?.state.page?.rangeStart ?? 0).toBe(0);
      } else if (expectChange === "loadMore") {
        expect(
          res?.state.page?.entries.length ?? 0,
          `section=${section} rangeStart=${res?.state.page?.rangeStart} error=${res?.state.error} nextCursor=${res?.state.page?.nextCursor}`,
        ).toBeGreaterThan(beforeLen);
      }
    });
    await settle();
  };

  await settle();
  checkSectionControls("initial");

  for (const [step, cmd] of input.commands.entries()) {
    if (cmd.kind === "select") {
      const list = data.rowsBySection[cmd.section];
      if (list.length === 0) continue;
      const row = list[cmd.index % list.length]!;
      act(() => { controls.select(row.ref); });
    } else if (cmd.kind === "toggle") {
      if (cmd.section === "unpinned" && input.counts.pinned === 0) continue;
      openState[cmd.section] = cmd.open;
      act(() => { controls.setSectionOpen(cmd.section, cmd.open); });
    } else if (cmd.kind === "reveal") {
      act(() => { controls.reveal(); });
      // Reveal may open the selected thread's section.
      await settle();
      for (const section of ["unpinned", "snoozed", "settled"] as const) {
        if (controls.getResource(resourceIdFor(section))) openState[section] = true;
      }
    } else if (cmd.kind === "clickFromStart") {
      const btn = screen.queryByRole("button", { name: BUTTON_LABELS[cmd.section].fromStart });
      if (btn) await clickAndSettle(btn, cmd.section, "fromStart");
    } else if (cmd.kind === "clickLoadMore") {
      const btn = screen.queryByRole("button", { name: BUTTON_LABELS[cmd.section].loadMore });
      if (btn) await clickAndSettle(btn, cmd.section, "loadMore");
    } else if (cmd.kind === "refresh") {
      api.bumpGeneration();
      await act(async () => { await controls.invalidateAndRefresh(); });
    }
    await settle();
    checkSectionControls(`step ${step} (${cmd.kind})`);
  }

  // Final reachability check: for every open non-empty section, clicking
  // available controls must let the operator reach every single root 0..N-1.
  for (const section of ["pinned", "unpinned", "snoozed", "settled"] as const) {
    if (section !== "pinned" && !openState[section]) continue;
    const expected = data.rowsBySection[section];
    if (expected.length === 0) continue;
    const labels = BUTTON_LABELS[section];
    const fromStart = screen.queryByRole("button", { name: labels.fromStart });
    if (fromStart) {
      await clickAndSettle(fromStart, section, "fromStart");
    }
    for (let guard = 0; guard < 10; guard++) {
      const loadMore = screen.queryByRole("button", { name: labels.loadMore });
      if (!loadMore) break;
      await clickAndSettle(loadMore, section, "loadMore");
    }
    for (const row of expected) {
      expect(
        screen.queryByRole("button", { name: new RegExp(`^${row.title}(?:,|$)`) }),
        `final reachability: ${section} missing "${row.title}" after paging all controls`,
      ).toBeInTheDocument();
    }
  }
}

afterEach(() => {
  cleanup();
});

// Pinned counterexample: expanding Settled while the last settled root is
// selected seeks to a terminal tail page (rangeStart > 0, no nextCursor).
const terminalSettledTail: Scenario = {
  counts: { pinned: 1, unpinned: 4, snoozed: 4, settled: 5 },
  initialSection: "settled",
  initialIndex: 4,
  commands: [{ kind: "toggle", section: "settled", open: true }],
};

// Pinned counterexample: expanding Snoozed while the last snoozed root is selected.
const terminalSnoozedTail: Scenario = {
  counts: { pinned: 1, unpinned: 4, snoozed: 5, settled: 4 },
  initialSection: "snoozed",
  initialIndex: 4,
  commands: [{ kind: "toggle", section: "snoozed", open: true }],
};

// Pinned counterexample: expanding Unpinned while the last unpinned root is selected.
const terminalUnpinnedTail: Scenario = {
  counts: { pinned: 1, unpinned: 5, snoozed: 4, settled: 4 },
  initialSection: "unpinned",
  initialIndex: 4,
  commands: [{ kind: "toggle", section: "unpinned", open: true }],
};

// Pinned counterexample: project with no pins whose selected unpinned thread
// is at the end of the directory.
const terminalUnpinnedNoPinsTail: Scenario = {
  counts: { pinned: 0, unpinned: 5, snoozed: 0, settled: 0 },
  initialSection: "unpinned",
  initialIndex: 4,
  commands: [{ kind: "refresh" }],
};

it("offers a way back from a terminal seeked Settled tail page", () => replay(terminalSettledTail));
it("offers a way back from a terminal seeked Snoozed tail page", () => replay(terminalSnoozedTail));
it("offers a way back from a terminal seeked Unpinned tail page", () => replay(terminalUnpinnedTail));
it("offers a way back from a terminal seeked Unpinned tail page in a pinless project", () => replay(terminalUnpinnedNoPinsTail));

it("shows the next started root above a revealed thread without a restart button", async () => {
  const data = makeFixtureData({ pinned: 0, unpinned: 5, snoozed: 0, settled: 0 });
  const api = makeDesktopApi(data);
  const selected = data.rowsBySection.unpinned[1]!;
  let controls!: HarnessControls;
  render(<Harness data={data} desktopApi={api.desktopApi} initialSelected={selected.ref}
    initialOpen={{ unpinned: true, snoozed: false, settled: false }} onControls={(next) => { controls = next; }} />);
  await screen.findByRole("button", { name: selected.title });
  await act(async () => { controls.reveal(); });

  const started = makeRow("unpinned", -1);
  data.rowsBySection.unpinned.unshift(started);
  data.allRows = [started, ...data.allRows];
  data.byId.set(started.id, started);
  data.directory.counts.total = data.allRows.length;
  data.directory.unpinnedRootCount = data.rowsBySection.unpinned.length;
  data.directory.unpinnedThreadCount = data.rowsBySection.unpinned.length;
  api.bumpGeneration();
  await act(async () => { await controls.invalidateAndRefresh(); });
  expect(controls.getResource(resourceIdFor("unpinned"))?.state.page?.entries.map(({ row }) => row.id))
    .toEqual(data.rowsBySection.unpinned.slice(0, PAGE_SIZE).map((row) => row.id));
  expect(screen.getByRole("button", { name: started.title })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: selected.title })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: BUTTON_LABELS.unpinned.fromStart })).toBeNull();
  expect(screen.getByRole("button", { name: BUTTON_LABELS.unpinned.loadMore })).toBeInTheDocument();
});

it("never strands an open directory section on a partial slice", async () => {
  await fc.assert(fc.asyncProperty(scenarioArb, replay), {
    numRuns: 5,
  });
});

function makeAnchoredResource(
  id: string,
  query: NavigationQueryRequest["query"],
  entries: NavigationQueryPage["entries"],
  rangeStart: number,
): NavigationWindowResource {
  const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", pageSize: 10, query };
  return {
    id,
    loading: false,
    state: {
      ...createNavigationPageState(request),
      page: {
        protocol: 2,
        queryKey: id,
        generation: "g-1",
        ownerEpoch: "owner-1",
        countsRevision: "r-1",
        coverage: { state: "complete" },
        counts: { total: rangeStart + entries.length, pinned: 0, active: 0, unread: 0, review: 0 },
        entries,
        directories: [],
        complete: true,
        rangeStart,
      },
    },
  };
}

it("offers a way back from a terminal anchored sub-thread page", () => {
  const restart = vi.fn(async () => undefined);
  const child = makeRow("unpinned", 5);
  const resource = makeAnchoredResource(
    "children:codex:parent-0",
    { kind: "children", parent: { backend: "codex", threadId: "parent-0" } },
    [{ row: child, placement: { kind: "child", parent: { backend: "codex", threadId: "parent-0" } }, orderKey: "5" }],
    5,
  );
  const pagedNavigation = {
    resources: new Map([[resource.id, resource]]),
    presentationReady: true,
    directories: [],
    selectedDirectoryKeys: [],
    connected: true,
    invalidate: () => undefined,
    refresh: async () => undefined,
    loadMore: async () => undefined,
    rebaseline: async () => undefined,
    restart,
    setVisibleAnchor: () => undefined,
  };
  render(<SubthreadPagination resource={resource} pagedNavigation={pagedNavigation} />);
  expect(screen.queryByRole("button", { name: "Load more sub-threads" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Show sub-threads from beginning" }));
  expect(restart).toHaveBeenCalledWith(resource.id);
});

it("offers a way back from terminal anchored lens and pinned-group pages", async () => {
  const restart = vi.fn(async () => undefined);
  const pinRow = makeRow("pinned", 5);
  const lensRow = makeRow("unpinned", 5);
  const pinResource = makeAnchoredResource(
    "lens-pins",
    { kind: "lens", lens: "inbox", roots: "pinned" },
    [{ row: pinRow, placement: { kind: "root" }, orderKey: pinRow.pinnedRank! }],
    5,
  );
  const lensResource = makeAnchoredResource(
    "lens",
    { kind: "lens", lens: "inbox", roots: "unpinned" },
    [{ row: lensRow, placement: { kind: "root" }, orderKey: "5" }],
    5,
  );
  const pagedNavigation = {
    resources: new Map([
      [pinResource.id, pinResource],
      [lensResource.id, lensResource],
    ]),
    presentationReady: true,
    directories: [],
    selectedDirectoryKeys: [],
    connected: true,
    invalidate: () => undefined,
    refresh: async () => undefined,
    loadMore: async () => undefined,
    rebaseline: async () => undefined,
    restart,
    setVisibleAnchor: () => undefined,
  };
  const { unmount } = render(
    <Sidebar
      backends={[]}
      browseMode="inbox"
      directories={[]}
      threads={[pinRow, lensRow]}
      loading={false}
      pagedNavigation={pagedNavigation}
      onBrowseModeChange={() => undefined}
      onSelectThread={() => undefined}
      onCreateThread={async () => undefined}
      onOpenLaunchpad={async () => undefined}
    />,
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Show pinned threads from beginning" }));
    fireEvent.click(screen.getByRole("button", { name: "Show threads from beginning" }));
    await Promise.resolve();
  });
  expect(restart).toHaveBeenCalledWith("lens-pins");
  expect(restart).toHaveBeenCalledWith("lens");
  unmount();
});
