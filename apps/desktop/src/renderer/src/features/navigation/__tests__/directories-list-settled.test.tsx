import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { buildThreadIdentityKey, type NavigationQueryPage, type NavigationQueryRequest, type NavigationRow } from "@pwragent/shared/contracts/navigation";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import { DirectoriesList as RawDirectoriesList } from "../DirectoriesList";
import { threadSummaryIdentityKey } from "../../../lib/federated-thread-events";
import { createNavigationPageState, navigationThreadSelectionKey } from "../../../lib/navigation-query-state";
import type { NavigationWindowResource } from "../../../lib/navigation-window-queries";
import { FixtureDirectoriesList as DirectoriesList } from "../../../test/navigation-presentation-fixture";
import { buildLargeDirectoryFixture } from "./fixtures/directory-performance";
import { SETTLED_AUTO_FOLD_MS, SETTLED_AUTO_FOLD_SAMPLE_MS } from "../settled-auto-fold";

/**
 * A project draws pins, then Unpinned, then Settled. Settled shows only while
 * the project has settled threads, starts folded, and folds on its own key. A
 * row is drawn once, in its own section: a sub-thread settled while its parent
 * is not leaves that tray and heads its own in Settled.
 */

afterEach(cleanup);

function renderProject(options: { settled: number; settledCollapsed?: boolean; directoryThreadsCollapsed?: boolean;
  /** Thread 3 is thread 2's child and thread 4 thread 3's; settle these by number. */
  tray?: { settle: number[] } }) {
  const fixture = buildLargeDirectoryFixture({
    pinnedThreadsPerDirectory: 1,
    unpinnedThreadsPerDirectory: 4,
    directoryThreadsCollapsed: options.directoryThreadsCollapsed ?? false,
  });
  // The last unpinned roots are the settled ones.
  fixture.threads.slice(fixture.threads.length - options.settled).forEach((thread, index) => {
    thread.settledAt = 1_000 + index;
  });
  if (options.tray) {
    const [, two, three, four] = fixture.threads;
    Object.assign(three!, { parentThreadId: two!.id, parentThreadBackend: two!.source });
    Object.assign(four!, { parentThreadId: three!.id, parentThreadBackend: three!.source });
    for (const number of options.tray.settle) fixture.threads[number - 1]!.settledAt = 2_000 + number;
  }
  const directories = fixture.directories.map((directory) => ({
    ...directory,
    ...(options.settledCollapsed !== undefined ? { settledCollapsed: options.settledCollapsed } : {}),
  }));
  const onSetDirectorySettledCollapsed = vi.fn(async () => undefined);
  const onSetDirectoryThreadsCollapsed = vi.fn(async () => undefined);
  const pinned = fixture.threads[0]!;
  render(
    <DirectoriesList
      directories={directories}
      selectedItemKey={buildThreadIdentityKey(pinned.source, pinned.id)}
      threads={fixture.threads}
      onOpenLaunchpad={async () => undefined}
      onOpenThreadContextMenu={() => undefined}
      onReorderThreadPins={async () => undefined}
      onSelectThread={() => undefined}
      onSetDirectoryThreadsCollapsed={onSetDirectoryThreadsCollapsed}
      onSetDirectorySettledCollapsed={onSetDirectorySettledCollapsed}
      onSetSubthreadsCollapsed={async () => undefined}
      onUpdateSubthreadOrder={async () => undefined}
    />,
  );
  const list = screen.getByRole("list", { name: "Threads in Project 1" });
  // A row in a tray is prefixed with one › per level.
  const order = () => [...list.querySelectorAll<HTMLElement>("[data-thread-row-key], .directory-row__thread-divider")]
    .map((node) => node.dataset.section ? `[${node.dataset.section}]`
      : `${"›".repeat(Number(node.dataset.nestedDepth ?? 0))}${node.textContent?.match(/thread \d+/)?.[0] ?? "?"}`);
  return { list, order, onSetDirectorySettledCollapsed, onSetDirectoryThreadsCollapsed };
}

it("draws no Settled section in a project with nothing settled", () => {
  const { list, order } = renderProject({ settled: 0 });
  expect(list.querySelector('[data-section="settled"]')).toBeNull();
  expect(order()).toEqual(["thread 1", "[unpinned]", "thread 2", "thread 3", "thread 4", "thread 5"]);
});

it("starts folded, below Unpinned, with its rows out of Unpinned", () => {
  const { list, order } = renderProject({ settled: 2 });
  const divider = within(list).getByRole("button", { name: "Show settled threads for Project 1" });
  expect(divider).toHaveAttribute("aria-expanded", "false");
  // Counts are drawn by CSS from data-count; Unpinned no longer counts the settled.
  const count = (section: string) => list.querySelector(`[data-section="${section}"] .directory-row__thread-divider-count`)
    ?.getAttribute("data-count");
  expect(count("settled")).toBe("2");
  expect(count("unpinned")).toBe("2");
  expect(order()).toEqual(["thread 1", "[unpinned]", "thread 2", "thread 3", "[settled]"]);
  // Every child of the list is a listitem, the Settled section's included.
  for (const child of list.children) expect(child).toHaveAttribute("role", "listitem");
});

it.each([true, false])("keeps Unpinned reachable after settling the last pin (folded: %s)", (folded) => {
  const { directories, threads: [pinned, unpinned] } = buildLargeDirectoryFixture({
    pinnedThreadsPerDirectory: 1,
    unpinnedThreadsPerDirectory: 1,
    directoryThreadsCollapsed: folded,
  });
  const { pinnedRank: _pin, ...formerlyPinned } = pinned!;
  const settled = { ...formerlyPinned, settledAt: 1_000 };
  const setCollapsed = vi.fn(async () => undefined);
  const project = (first: NonNullable<typeof pinned>, collapsed: boolean) => (
    <DirectoriesList
      directories={directories.map((directory) => ({ ...directory, directoryThreadsCollapsed: collapsed }))}
      threads={[first, unpinned!]}
      onOpenLaunchpad={async () => undefined}
      onOpenThreadContextMenu={() => undefined}
      onSelectThread={() => undefined}
      onSetDirectoryThreadsCollapsed={setCollapsed}
    />
  );
  const view = render(project(pinned!, folded));
  fireEvent.click(screen.getByRole("button", { name: "Project 1" }));
  const list = () => within(screen.getByRole("list", { name: "Threads in Project 1" }));
  const unpinnedLabel = `${folded ? "Show" : "Hide"} unpinned threads for Project 1`;
  expect(list().getByRole("button", { name: unpinnedLabel })).toBeInTheDocument();

  view.rerender(project(settled, folded));
  expect(list().getByRole("button", { name: "Show settled threads for Project 1" })).toBeInTheDocument();
  expect(Boolean(list().queryByText(unpinned!.title))).toBe(!folded);
  if (!folded) {
    // No pins left: the open rows are the whole list and need no label.
    expect(list().queryByRole("button", { name: /unpinned threads/i })).toBeNull();
    return;
  }
  // Folded, the divider is the only way back to the rows.
  const disclosure = list().getByRole("button", { name: unpinnedLabel });
  expect(disclosure).toHaveAttribute("aria-expanded", "false");

  fireEvent.click(disclosure);
  expect(setCollapsed).toHaveBeenCalledWith(expect.objectContaining({ key: directories[0]!.key }), !folded);
  view.rerender(project(settled, !folded));
  expect(Boolean(list().queryByText(unpinned!.title))).toBe(folded);
});

function renderUnpinnedOnlyProject(collapsed: boolean | undefined) {
  const { directories, threads } = buildLargeDirectoryFixture({
    pinnedThreadsPerDirectory: 0,
    unpinnedThreadsPerDirectory: 2,
    directoryThreadsCollapsed: false,
  });
  const setCollapsed = vi.fn(async () => undefined);
  const project = (folded: boolean | undefined) => (
    <DirectoriesList
      directories={directories.map(({ directoryThreadsCollapsed: _saved, ...directory }) => (
        folded === undefined ? directory : { ...directory, directoryThreadsCollapsed: folded }))}
      threads={threads}
      onOpenLaunchpad={async () => undefined}
      onOpenThreadContextMenu={() => undefined}
      onSelectThread={() => undefined}
      onSetDirectoryThreadsCollapsed={setCollapsed}
    />
  );
  const view = render(project(collapsed));
  fireEvent.click(screen.getByRole("button", { name: "Project 1" }));
  const list = () => within(screen.getByRole("list", { name: "Threads in Project 1" }));
  return { view, project, list, setCollapsed, directories, threads };
}

// A saved open fold outlives the pins and sections that made the divider
// useful, and it rides to remote viewers with the owner's summary.
it.each([false, undefined])("draws no Unpinned divider when nothing needs separating (saved fold: %s)", (collapsed) => {
  const { list, threads } = renderUnpinnedOnlyProject(collapsed);
  expect(list().getByText(threads[0]!.title)).toBeInTheDocument();
  expect(list().queryByRole("button", { name: /unpinned threads/i })).toBeNull();
});

// Without pins the unpinned rows are the project's whole list: they sit under
// the project header and Settled draws its own divider below them, as in the
// Settle and Snooze review (P3c). #5361 drew an "Unpinned" label above them.
it.each([false, undefined])("draws no Unpinned divider over a project's only rows above Settled (saved fold: %s)", (collapsed) => {
  const { directories, threads } = buildLargeDirectoryFixture({
    pinnedThreadsPerDirectory: 0,
    unpinnedThreadsPerDirectory: 3,
    directoryThreadsCollapsed: false,
  });
  threads[2]!.settledAt = 1_000;
  render(
    <DirectoriesList
      directories={directories.map(({ directoryThreadsCollapsed: _saved, ...directory }) => (
        collapsed === undefined ? directory : { ...directory, directoryThreadsCollapsed: collapsed }))}
      threads={threads}
      onOpenLaunchpad={async () => undefined}
      onOpenThreadContextMenu={() => undefined}
      onSelectThread={() => undefined}
      onSetDirectoryThreadsCollapsed={async () => undefined}
      onSetDirectorySettledCollapsed={async () => undefined}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Project 1" }));
  const list = within(screen.getByRole("list", { name: "Threads in Project 1" }));
  expect(list.getByText(threads[0]!.title)).toBeInTheDocument();
  expect(list.getByRole("button", { name: "Show settled threads for Project 1" })).toBeInTheDocument();
  expect(list.queryByRole("button", { name: /unpinned threads/i })).toBeNull();
});

it("keeps a folded Unpinned divider, and keeps it after opening from it until the list remounts", () => {
  const { view, project, list, setCollapsed, directories, threads } = renderUnpinnedOnlyProject(true);
  const disclosure = list().getByRole("button", { name: "Show unpinned threads for Project 1" });
  expect(list().queryByText(threads[0]!.title)).toBeNull();

  act(() => disclosure.focus());
  fireEvent.click(disclosure);
  expect(setCollapsed).toHaveBeenCalledWith(expect.objectContaining({ key: directories[0]!.key }), false);
  view.rerender(project(false));
  expect(list().getByText(threads[0]!.title)).toBeInTheDocument();
  expect(list().getByRole("button", { name: "Hide unpinned threads for Project 1" })).toBe(disclosure);
  expect(disclosure).toHaveFocus();

  view.unmount();
  const remounted = renderUnpinnedOnlyProject(false);
  expect(remounted.list().queryByRole("button", { name: /unpinned threads/i })).toBeNull();
});

it("keeps the divider when revealing a selected thread opens a folded Unpinned", async () => {
  const { directories, threads } = buildLargeDirectoryFixture({
    pinnedThreadsPerDirectory: 0,
    unpinnedThreadsPerDirectory: 2,
    directoryThreadsCollapsed: true,
  });
  const target = threads[0]!;
  const setCollapsed = vi.fn(async () => undefined);
  const project = (folded: boolean) => (
    <DirectoriesList
      directories={directories.map((directory) => ({ ...directory, directoryThreadsCollapsed: folded }))}
      threads={threads}
      revealSelectedThreadRequest={1}
      selectedItemKey={threadSummaryIdentityKey(target)}
      onOpenLaunchpad={async () => undefined}
      onOpenThreadContextMenu={() => undefined}
      onSelectThread={() => undefined}
      onSetDirectoryThreadsCollapsed={setCollapsed}
    />
  );
  const view = render(project(true));
  await vi.waitFor(() => expect(setCollapsed).toHaveBeenCalledWith(expect.objectContaining({ key: directories[0]!.key }), false));
  view.rerender(project(false));
  const list = within(screen.getByRole("list", { name: "Threads in Project 1" }));
  expect(list.getByText(target.title)).toBeInTheDocument();
  expect(list.getByRole("button", { name: "Hide unpinned threads for Project 1" })).toBeInTheDocument();
});

it("leaves unlinked threads visible without an unsavable Unpinned toggle", () => {
  const { directories: [directory], threads } = buildLargeDirectoryFixture({
    pinnedThreadsPerDirectory: 0,
    unpinnedThreadsPerDirectory: 2,
    directoryThreadsCollapsed: false,
  });
  const [ordinary, settled] = threads.map((thread) => ({ ...thread, linkedDirectories: [] }));
  render(
    <DirectoriesList
      directories={[{ ...directory!, key: "unlinked", kind: "unlinked", label: "No linked directory" }]}
      threads={[ordinary!, { ...settled!, settledAt: 1_000 }]}
      selectedItemKey={threadSummaryIdentityKey(ordinary!)}
      onOpenLaunchpad={async () => undefined}
      onOpenThreadContextMenu={() => undefined}
      onSelectThread={() => undefined}
      onSetDirectoryThreadsCollapsed={async () => undefined}
    />,
  );
  const list = within(screen.getByRole("list", { name: "Threads in No linked directory" }));
  expect(list.getByText(ordinary!.title)).toBeInTheDocument();
  expect(list.getByRole("button", { name: "Show settled threads for No linked directory" })).toBeInTheDocument();
  expect(list.queryByRole("button", { name: /unpinned threads/i })).toBeNull();
});

it("lists settled roots once the section is opened, and folds it on its own key", () => {
  const { list, order, onSetDirectorySettledCollapsed, onSetDirectoryThreadsCollapsed } = renderProject({ settled: 2, settledCollapsed: false });
  expect(order()).toEqual(["thread 1", "[unpinned]", "thread 2", "thread 3", "[settled]", "thread 4", "thread 5"]);
  fireEvent.click(within(list).getByRole("button", { name: "Hide settled threads for Project 1" }));
  expect(onSetDirectorySettledCollapsed).toHaveBeenCalledWith(expect.objectContaining({ key: expect.any(String) }), true);
  expect(onSetDirectoryThreadsCollapsed).not.toHaveBeenCalled();
});

it("folds an open Settled section the user has left out of view, saved like a click", () => {
  vi.useFakeTimers();
  try {
    // jsdom lays nothing out, so the section's rows are never in view.
    const { onSetDirectorySettledCollapsed } = renderProject({ settled: 2, settledCollapsed: false });
    act(() => {
      vi.advanceTimersByTime(SETTLED_AUTO_FOLD_MS);
    });
    expect(onSetDirectorySettledCollapsed).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(SETTLED_AUTO_FOLD_SAMPLE_MS);
    });
    expect(onSetDirectorySettledCollapsed).toHaveBeenCalledTimes(1);
    expect(onSetDirectorySettledCollapsed).toHaveBeenCalledWith(expect.objectContaining({ key: expect.any(String) }), true);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps an open Settled section whose rows are in view (Chromium search)", () => {
  // The real markup puts the divider in its own list item. Reading the rows
  // as the divider's next sibling found none, so an open section folded
  // after two minutes while the user was reading it.
  vi.useFakeTimers();
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const box = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 100, width: 100, height, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    if (this.classList.contains("directory-list")) return box(0, 1_000);
    if (this.classList.contains("directory-row__header")) return box(0, 24);
    if (this.matches('.directory-row__thread-divider[data-section="settled"]')) return box(40, 24);
    return box(100, 20);
  });
  try {
    const { onSetDirectorySettledCollapsed } = renderProject({ settled: 2, settledCollapsed: false });
    act(() => {
      vi.advanceTimersByTime(SETTLED_AUTO_FOLD_MS * 3);
    });
    expect(onSetDirectorySettledCollapsed).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

it("keeps Settled reachable while Unpinned is folded", () => {
  const { order } = renderProject({ settled: 2, settledCollapsed: false, directoryThreadsCollapsed: true });
  expect(order()).toEqual(["thread 1", "[unpinned]", "[settled]", "thread 4", "thread 5"]);
});

it("moves a settled sub-thread out of its parent's tray and draws it with its own settled tray in Settled", () => {
  const { order } = renderProject({ settled: 0, settledCollapsed: false, tray: { settle: [3, 4] } });
  expect(order()).toEqual(["thread 1", "[unpinned]", "thread 2", "thread 5", "[settled]", "thread 3", "›thread 4"]);
});

it("detaches an unsettled sub-thread out of its settled parent's tray into Unpinned", () => {
  const { order } = renderProject({ settled: 0, settledCollapsed: false, tray: { settle: [3] } });
  expect(order()).toEqual(["thread 1", "[unpinned]", "thread 2", "thread 4", "thread 5", "[settled]", "thread 3"]);
});

it("files a settled thread's tray with it, its own settled sub-threads included", () => {
  const { order } = renderProject({ settled: 0, settledCollapsed: false, tray: { settle: [2, 3, 4] } });
  expect(order()).toEqual(["thread 1", "[unpinned]", "thread 5", "[settled]", "thread 2", "›thread 3", "››thread 4"]);
});

it("returns an unsettled sub-thread to the tray it left", () => {
  const { order } = renderProject({ settled: 0, tray: { settle: [] } });
  expect(order()).toEqual(["thread 1", "[unpinned]", "thread 2", "›thread 3", "››thread 4", "thread 5"]);
});

it("revealing a settled thread opens Settled without opening Unpinned", () => {
  const fixture = buildLargeDirectoryFixture({
    pinnedThreadsPerDirectory: 1,
    unpinnedThreadsPerDirectory: 3,
    directoryThreadsCollapsed: true,
  });
  const settledThread = fixture.threads[fixture.threads.length - 1]!;
  settledThread.settledAt = 1_500;
  const onSetDirectorySettledCollapsed = vi.fn(async () => undefined);
  const onSetDirectoryThreadsCollapsed = vi.fn(async () => undefined);
  render(
    <DirectoriesList
      directories={fixture.directories.map((directory) => ({ ...directory, settledCollapsed: true }))}
      selectedItemKey={buildThreadIdentityKey(settledThread.source, settledThread.id)}
      revealSelectedThreadRequest={1}
      threads={fixture.threads}
      onOpenLaunchpad={async () => undefined}
      onOpenThreadContextMenu={() => undefined}
      onReorderThreadPins={async () => undefined}
      onSelectThread={() => undefined}
      onSetDirectoryThreadsCollapsed={onSetDirectoryThreadsCollapsed}
      onSetDirectorySettledCollapsed={onSetDirectorySettledCollapsed}
      onSetSubthreadsCollapsed={async () => undefined}
      onUpdateSubthreadOrder={async () => undefined}
    />,
  );
  expect(onSetDirectorySettledCollapsed).toHaveBeenCalledWith(expect.objectContaining({ key: fixture.directories[0]!.key }), false);
  expect(onSetDirectoryThreadsCollapsed).not.toHaveBeenCalled();
});

it("prefers selected-viewer-mount over selected-context so revealing a locally pinned remote thread never opens Settled", () => {
  const fixture = buildLargeDirectoryFixture({
    pinnedThreadsPerDirectory: 1,
    unpinnedThreadsPerDirectory: 2,
    directoryThreadsCollapsed: true,
  });
  const directory = { ...fixture.directories[0]!, settledCollapsed: true, settledRootCount: 1, settledThreadCount: 1 };
  const ref = { backend: "codex" as const, threadId: "remote-pinned", ownerInstanceId: "peer-1" };
  const federatedRef = buildFederatedThreadRef({ backend: "codex", instanceId: "peer-1", threadId: "remote-pinned" });
  const selectedKey = navigationThreadSelectionKey(ref);
  const ownerRow: NavigationRow = {
    ref, rowRevision: "owner", id: ref.threadId, source: "codex", title: "Remote pinned", titleSource: "explicit",
    linkedDirectories: [], inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false,
    queueCount: 0, queueState: "unknown", settledAt: 1_500,
    federation: { ref: federatedRef, instanceLabel: "Peer 1" },
  };
  const viewerRow: NavigationRow = { ...ownerRow, rowRevision: "viewer", pinnedRank: "1024" };
  const makePage = (row: NavigationRow): NavigationQueryPage => ({
    protocol: 2, queryKey: "exact", generation: "g", ownerEpoch: "o", countsRevision: "c",
    coverage: { state: "complete" }, counts: { total: 1, active: 0, unread: 0, review: 0 }, complete: true,
    entries: [{ row, placement: { kind: "root" }, orderKey: "0" }],
  });
  const exactRequest = (inventory: "owner" | "viewer"): NavigationQueryRequest => ({
    protocol: 2, consumer: "main-sidebar", inventory, pageSize: 100,
    query: { kind: "exact", identities: [ref], includeAncestry: true, ancestryScope: "directory" },
  });
  const resources = new Map<string, NavigationWindowResource>([
    ["selected-context", { id: "selected-context", loading: false,
      state: { ...createNavigationPageState(exactRequest("owner")), page: makePage(ownerRow), stale: false } }],
    ["selected-viewer-mount", { id: "selected-viewer-mount", loading: false,
      state: { ...createNavigationPageState(exactRequest("viewer")), page: makePage(viewerRow), stale: false } }],
  ]);
  const rebaseline = vi.fn(async () => undefined);
  const onSetDirectorySettledCollapsed = vi.fn(async () => undefined);
  const onSetDirectoryThreadsCollapsed = vi.fn(async () => undefined);
  render(
    <RawDirectoriesList
      directories={[directory]}
      pagedNavigation={{
        resources, presentationReady: true, directories: [], selectedDirectoryKeys: [directory.key], connected: true,
        selectionAncestry: makePage(viewerRow),
        invalidate: () => undefined, refresh: async () => undefined, loadMore: async () => undefined,
        rebaseline, restart: async () => undefined, setVisibleAnchor: () => undefined,
      }}
      selectedItemKey={selectedKey}
      selectedThreadDirectoryKeys={[directory.key]}
      revealSelectedThreadRequest={1}
      threads={[viewerRow]}
      onOpenLaunchpad={async () => undefined}
      onOpenThreadContextMenu={() => undefined}
      onReorderThreadPins={async () => undefined}
      onSelectThread={() => undefined}
      onSetDirectoryThreadsCollapsed={onSetDirectoryThreadsCollapsed}
      onSetDirectorySettledCollapsed={onSetDirectorySettledCollapsed}
      onSetSubthreadsCollapsed={async () => undefined}
      onUpdateSubthreadOrder={async () => undefined}
    />,
  );
  expect(onSetDirectorySettledCollapsed).not.toHaveBeenCalled();
  expect(onSetDirectoryThreadsCollapsed).not.toHaveBeenCalled();
  expect(rebaseline).not.toHaveBeenCalled();
});

it.each(["settled", "snoozed"])("keeps the selected project root visible when its parent is %s in another project", (section) => {
  const { threads, directories } = buildLargeDirectoryFixture({
    directoryCount: 2, pinnedThreadsPerDirectory: 0, unpinnedThreadsPerDirectory: 1, directoryThreadsCollapsed: true,
  });
  const [parent, child] = threads;
  if (section === "settled") parent!.settledAt = 1_000;
  else parent!.snoozedUntil = Date.now() + 60_000;
  child!.parentThreadId = parent!.id;
  render(<DirectoriesList directories={directories} threads={threads}
    selectedItemKey={buildThreadIdentityKey(child!.source, child!.id)}
    onOpenLaunchpad={async () => undefined} onOpenThreadContextMenu={() => undefined}
    onSelectThread={() => undefined} onSetDirectoryThreadsCollapsed={async () => undefined} />);
  const list = screen.getByRole("list", { name: "Threads in Project 2" });
  expect(within(list).getByText(child!.title)).toBeVisible();
});

it.each(["settled", "snoozed"] as const)(
  "keeps a selected unpinned viewer mount in one row when its %s owner parent loads",
  (section) => {
    const { directories, threads } = buildLargeDirectoryFixture({
      pinnedThreadsPerDirectory: 1, unpinnedThreadsPerDirectory: 3, directoryThreadsCollapsed: false,
    });
    const local = threads[1]!;
    const mount = threads[2]!;
    const remoteRef = (id: string) => buildFederatedThreadRef({ backend: "codex", instanceId: "studio", threadId: id });
    mount.federation = { ref: remoteRef(mount.id), instanceLabel: "Studio" };
    mount.parentThreadId = "owner-parent";
    mount.parentThreadBackend = "codex";
    mount.snoozedUntil = 10; // A previous snooze expired before this selection.
    const filing = section === "settled" ? { settledAt: 100 } : { snoozedUntil: 10_000 };
    Object.assign(threads[3]!, filing);
    const ownerParent = { ...mount, ...filing, id: "owner-parent", parentThreadId: undefined,
      federation: { ref: remoteRef("owner-parent"), instanceLabel: "Studio" } };
    const mountKey = threadSummaryIdentityKey(mount);
    directories[0]!.threadKeys = threads.map(threadSummaryIdentityKey);
    const props = {
      directories, ownerThreads: threads, snoozeClockNow: 1_000,
      onOpenLaunchpad: vi.fn(), onOpenThreadContextMenu: vi.fn(), onReorderThreadPins: vi.fn(),
      onSelectThread: vi.fn(), onSetDirectoryThreadsCollapsed: vi.fn(),
      onSetSubthreadsCollapsed: vi.fn(), onUpdateSubthreadOrder: vi.fn(),
    };
    const view = render(<DirectoriesList {...props} threads={threads} selectedItemKey={buildThreadIdentityKey(local.source, local.id)} />);
    const list = screen.getByRole("list", { name: "Threads in Project 1" });
    const mountRows = () => list.querySelectorAll(`[data-thread-key="${mountKey}"]`);
    expect(mountRows()).toHaveLength(1);
    fireEvent.click(within(list).getByRole("button", { name: new RegExp(mount.title!) }));
    expect(props.onSelectThread).toHaveBeenCalled();
    // The separate owner read supplies metadata for its parent. Only the
    // child is mounted in the viewer's project, where it remains a root.
    view.rerender(<DirectoriesList {...props} threads={[...threads, ownerParent]} selectedItemKey={mountKey} />);
    expect(mountRows()).toHaveLength(1);
    expect(mountRows()[0]).toHaveAttribute("data-thread-pin-state", "unpinned");
    expect(mountRows()[0]!.querySelector(".thread-row.is-selected")).toBeInTheDocument();
    expect(mountRows()[0]!.querySelector(".thread-row__pin [stroke-dasharray]")).toBeNull();

    // Folding Unpinned retains the same selection above its own divider.
    view.rerender(<DirectoriesList {...props} threads={[...threads, ownerParent]} selectedItemKey={mountKey}
      directories={directories.map((directory) => ({ ...directory, directoryThreadsCollapsed: true }))} />);
    expect(mountRows()).toHaveLength(1);
    const divider = list.querySelector('[data-section="unpinned"]')!;
    expect(mountRows()[0]!.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(mountRows()[0]!.querySelector(".thread-row__pin [stroke-dasharray]")).toBeInTheDocument();
  },
);
