import { act, render, renderHook, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  NavigationDirectoryRow,
  NavigationQueryPage,
  NavigationRow,
} from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../desktop-api";
import { useBoundedNavigationWindow } from "../useBoundedNavigationWindow";
import { Sidebar } from "../../features/navigation/Sidebar";
import { navigationQueryFixture } from "../../test/navigation-query-fixture";
import { navigationIdentityKey, navigationThreadSelectionKey } from "../navigation-query-state";
import { navigationResumeQueryKey } from "../navigation-window-queries";

const directory: NavigationDirectoryRow = { key: "directory:off-page", kind: "directory", label: "Project",
  counts: { total: 1000, active: 20, unread: 30, review: 10 }, pinnedRootCount: 4, unpinnedRootCount: 996, launchpadPresent: false };
const base = { browseMode: "directories" as const, attentionView: { id: "window", promoteOnTurnEnd: true },
  expandedByKey: {}, unpinnedExpandedByKey: {}, enabled: true, visible: true };
function page(patch: Partial<NavigationQueryPage> = {}): NavigationQueryPage {
  return { protocol: 2, queryKey: "query", generation: "g", ownerEpoch: "owner", countsRevision: "r",
    counts: { total: 1000, active: 20, unread: 30, review: 10 }, coverage: { state: "complete" }, entries: [], complete: true, ...patch };
}
function api() {
  let listener: ((event: AgentEvent) => void) | undefined;
  const read = vi.fn<NonNullable<DesktopApi["getNavigationQueryPage"]>>(async (request) => page({
    directories: request.query.kind === "directory-index" ? request.query.keys ? [directory] : [] : undefined,
  }));
  const release = vi.fn(async () => undefined);
  return { read, release, emit: (event: AgentEvent) => act(() => listener?.(event)),
    desktopApi: { getNavigationQueryPage: read, releaseNavigationQuery: release,
      onAgentEvent: (callback: (event: AgentEvent) => void) => { listener = callback; return () => { listener = undefined; }; },
    } satisfies DesktopApi };
}

it.each(["drafts", "directories"] as const)("waits for the demand transition even when %s is empty", async (destination) => {
  const fixture = api();
  const renders: boolean[] = [];
  const { result, rerender, unmount } = renderHook(({ mode }: { mode: "inbox" | typeof destination }) => {
    const navigation = useBoundedNavigationWindow({ ...base, browseMode: mode, desktopApi: fixture.desktopApi });
    if (mode === destination) renders.push(navigation.presentationReady);
    return navigation;
  }, { initialProps: { mode: "inbox" } });
  await waitFor(() => expect(result.current.presentationReady).toBe(true));
  rerender({ mode: destination });
  expect(renders[0]).toBe(false);
  await waitFor(() => expect(result.current.presentationReady).toBe(true));
  unmount();
});

it("reads every instance's drafts in one viewer request and shows the rows main resolved", async () => {
  const fixture = api();
  const row = (threadId: string, owner?: { instanceId: string; peerStatus: "connected" | "disconnected" }): NavigationRow => ({
    id: threadId, source: "codex", title: `Draft ${threadId}`, titleSource: "explicit",
    ref: { backend: "codex", threadId, ...(owner ? { ownerInstanceId: owner.instanceId } : {}) }, rowRevision: "r",
    linkedDirectories: [], inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false,
    queueCount: 0, queueState: "unknown",
    ...(owner ? { federation: { instanceLabel: owner.instanceId, peerStatus: owner.peerStatus,
      ref: { backend: "codex", threadId, target: { scope: "remote", instanceId: owner.instanceId } } } } : {}),
  });
  // An offline peer's row arrives from main already dimmed; it is not an error here.
  const rows = [row("local"), row("online", { instanceId: "peer-online", peerStatus: "connected" }),
    row("held", { instanceId: "peer-offline", peerStatus: "disconnected" })];
  fixture.read.mockImplementation(async (request) => page({
    entries: request.query.kind === "exact" ? rows.map((entry) => ({ row: entry, placement: { kind: "root" }, orderKey: entry.id })) : [],
  }));
  let navigation!: ReturnType<typeof useBoundedNavigationWindow>;
  function Window() {
    navigation = useBoundedNavigationWindow({ ...base, browseMode: "drafts", desktopApi: fixture.desktopApi,
      draftRefs: rows.map((entry) => entry.ref) });
    const threads = [...navigation.resources.values()].flatMap((resource) => resource.state.page?.entries.map(({ row: entry }) => entry) ?? []);
    return <Sidebar backends={[]} browseMode="drafts" directories={[]} threads={threads} inboxThreads={threads}
      pagedNavigation={navigation} loading={false} onBrowseModeChange={() => undefined} onSelectThread={() => undefined}
      onCreateThread={async () => undefined} onOpenLaunchpad={async () => undefined} />;
  }
  const mounted = render(<Window />);
  try {
    await waitFor(() => expect(mounted.getAllByText(/^Draft /).map((title) => title.textContent)).toEqual(
      ["Draft local", "Draft online", "Draft held"]));
    const drafts = fixture.read.mock.calls.map(([request]) => request).filter((request) => request.query.kind === "exact");
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ inventory: "viewer", query: { identities: rows.map((entry) => entry.ref), resolveFromOwners: true } });
    expect(fixture.read.mock.calls.some(([request]) => request.federationTarget?.scope === "remote")).toBe(false);
    expect([...navigation.resources.keys()].filter((id) => id.startsWith("drafts:"))).toEqual(["drafts:0"]);
  } finally {
    mounted.unmount();
  }
});

it("waits for the expanded unpinned section after directory descriptors and pins arrive", async () => {
  const fixture = api();
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  fixture.read.mockImplementation(async (request) => {
    if (request.query.kind === "directory" && request.query.roots === "unpinned") await pending;
    return page({ directories: request.query.kind === "directory-index" ? [directory] : undefined });
  });
  const { result, unmount } = renderHook(() => useBoundedNavigationWindow({ ...base,
    desktopApi: fixture.desktopApi, expandedByKey: { [directory.key]: true } }));
  await waitFor(() => expect(result.current.resources.get(`directory-pins:${directory.key}`)?.state.page).toBeDefined());
  expect(result.current.presentationReady).toBe(false);
  await act(async () => finish());
  await waitFor(() => expect(result.current.presentationReady).toBe(true));
  unmount();
});

it.each([
  [false, "owner"], [false, "viewer"], [true, "owner"], [true, "viewer"],
] as const)("keeps viewer directory counts during remote selection (same path=%s, first=%s)", async (samePath, first) => {
  const fixture = api();
  const local = { ...directory, key: "directory:/viewer/PwrSnap", label: "PwrSnap",
    counts: { total: 10, active: 2, activeRemote: 2, unread: 1, review: 1 } };
  const remote = { ...local, key: samePath ? local.key : "directory:/owner/PwrSnap",
    counts: { total: 3, active: 2, unread: 1, review: 1 } };
  const ref = { backend: "codex" as const, threadId: "remote-root", ownerInstanceId: "peer" };
  const row: NavigationRow = { id: ref.threadId, source: "codex", ref, title: "Remote root", titleSource: "explicit",
    rowRevision: "r", linkedDirectories: [{ id: "owner-project", label: "PwrSnap", path: "/owner/PwrSnap", kind: "local" }],
    inbox: { inInbox: false }, ordinaryChildCount: 1,
    nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" };
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  fixture.read.mockImplementation(async (request) => {
    if (request.query.kind === "directory-index") return page({ directories: request.query.keys ? [] : [local] });
    if (request.query.kind !== "exact") return page();
    const owner = request.federationTarget?.scope === "remote";
    if (owner !== (first === "owner")) await gate;
    return page({ selectionDirectory: owner ? remote : local,
      entries: [{ row, placement: { kind: "root" }, orderKey: "root" }] });
  });
  const { result, unmount } = renderHook(() => useBoundedNavigationWindow({ ...base,
    desktopApi: fixture.desktopApi, selectedRef: ref, selectedDirectoryKeys: [remote.key],
  }));
  try {
    const firstId = first === "owner" ? "selected-context" : "selected-viewer-mount";
    await waitFor(() => expect(result.current.resources.get(firstId)?.state.page).toBeDefined());
    expect(result.current.directories).toEqual([local]);
    expect(result.current.selectedDirectoryKeys).toEqual(first === "owner" ? [] : [local.key]);
    await act(async () => finish());
    await waitFor(() => expect(result.current.resources.get("selected-context")?.loading).toBe(false));
    await waitFor(() => expect(result.current.resources.get("selected-viewer-mount")?.loading).toBe(false));
    expect(result.current.directories).toEqual([local]);
    expect(result.current.selectedDirectoryKeys).toEqual([local.key]);
    expect(result.current.resources.get("selected-context")?.state.page?.entries[0]?.row.ordinaryChildCount).toBe(1);
    if (!samePath) expect(fixture.read.mock.calls.some(([request]) =>
      request.query.kind === "directory" && request.query.directoryKey === remote.key)).toBe(false);
  } finally {
    finish();
    unmount();
  }
});

it("uses owner directory descriptors in a window browsing that owner", async () => {
  const fixture = api();
  fixture.read.mockImplementation(async (request) => page(request.query.kind === "exact"
    ? { selectionDirectory: directory } : {}));
  const { result, unmount } = renderHook(() => useBoundedNavigationWindow({ ...base, desktopApi: fixture.desktopApi,
    target: { scope: "remote", instanceId: "peer" }, selectedRef: { backend: "codex", threadId: "root", ownerInstanceId: "peer" },
  }));
  await waitFor(() => expect(result.current.directories).toEqual([directory]));
  expect(result.current.selectedDirectoryKeys).toEqual([directory.key]);
  unmount();
});

it("restores neighbors of thread 13 when metadata fences the opening directory page", async () => {
  const fixture = api();
  const rows: NavigationRow[] = Array.from({ length: 14 }, (_, index) => ({
    id: `thread-${index + 1}`, source: "codex", ref: { backend: "codex", threadId: `thread-${index + 1}` },
    title: `Thread ${index + 1}`, titleSource: "explicit", rowRevision: "row", linkedDirectories: [],
    inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false,
    queueCount: 0, queueState: "unknown",
  }));
  const selected = rows[12]!;
  let deliver!: () => void;
  const delivery = new Promise<void>((resolve) => { deliver = resolve; });
  let opening = true;
  fixture.read.mockImplementation(async (request) => {
    if (request.query.kind === "directory-index") return page({ directories: [directory] });
    if (request.query.kind === "exact") return page({ entries: [{ row: selected, placement: { kind: "root" }, orderKey: "13" }] });
    if (request.query.kind !== "directory" || request.query.roots !== "unpinned") return page();
    if (opening) {
      opening = false;
      await delivery;
    }
    const anchor = request.anchor;
    const start = request.cursor ? Number(request.cursor)
      : anchor?.kind === "thread" ? rows.findIndex((row) => row.id === anchor.ref.threadId) : 0;
    const end = Math.min(rows.length, start + (request.pageSize ?? 10));
    return page({ entries: rows.slice(start, end).map((row) => ({ row, placement: { kind: "root" }, orderKey: row.id })),
      rangeStart: start, complete: end === rows.length, nextCursor: end < rows.length ? String(end) : undefined });
  });
  const onRangeReset = vi.fn();
  const request = { protocol: 2 as const, consumer: "main-sidebar" as const, inventory: "viewer" as const,
    query: { kind: "directory" as const, directoryKey: directory.key, roots: "unpinned" as const } };
  const { result, unmount } = renderHook(() => useBoundedNavigationWindow({ ...base, desktopApi: fixture.desktopApi,
    selectedRef: selected.ref, selectedDirectoryKeys: [directory.key], expandedByKey: { [directory.key]: true },
    loadedRowsByQuery: { [navigationResumeQueryKey(request)]: 110 }, onRangeReset,
  }));
  try {
    await waitFor(() => expect(opening).toBe(false));
    await act(async () => {
      result.current.invalidate();
      const refresh = result.current.refresh();
      deliver();
      await refresh;
    });
    await waitFor(() => expect(result.current.resources.get(`directory:${directory.key}`)?.loading).toBe(false));
    expect(result.current.resources.get(`directory:${directory.key}`)?.state.page?.entries.map(({ row }) => row.id))
      .toEqual(rows.map((row) => row.id));
    expect(onRangeReset).not.toHaveBeenCalled();
    expect(fixture.read.mock.calls.some(([sent]) => sent.anchor)).toBe(false);
  } finally { unmount(); }
});

it.each([5, 35])("restores selected root %s without discarding the first page when it already contains that root", async (index) => {
  const fixture = api();
  const selectedRef = { backend: "codex" as const, threadId: `thread-${index}` };
  const row = (position: number): NavigationRow => ({
    id: `thread-${position}`, source: "codex", title: `Thread ${position}`, titleSource: "fallback",
    ref: { backend: "codex", threadId: `thread-${position}` }, rowRevision: "row", linkedDirectories: [],
    inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false,
    queueCount: 0, queueState: "unknown", ...(position === 0 ? { pinnedRank: "1024" } : {}),
  });
  fixture.read.mockImplementation(async (request) => {
    if (request.query.kind === "directory-index") return page({ directories: [directory] });
    if (request.query.kind === "exact") return page({ entries: [{ row: row(index), placement: { kind: "root" }, orderKey: "selected" }] });
    if (request.query.kind === "directory" && request.query.roots === "pinned") return page({ entries: [{ row: row(0), placement: { kind: "root" }, orderKey: "0" }] });
    const offset = request.cursor ? Number(request.cursor) : request.anchor?.kind === "thread" ? Number(request.anchor.ref.threadId.slice("thread-".length)) : 1;
    // An owner serves the rows a request asks for: a paced first page, then
    // the block an explicit continuation asks for.
    const size = request.pageSize ?? 10;
    return page({ complete: false, nextCursor: String(offset + size), ...(offset ? { rangeStart: offset } : {}),
      entries: Array.from({ length: size }, (_, i) => ({ row: row(offset + i), placement: { kind: "root" as const }, orderKey: String(offset + i) })),
    });
  });
  const { result, unmount } = renderHook(() => useBoundedNavigationWindow({ ...base, desktopApi: fixture.desktopApi,
    selectedRef, selectedDirectoryKeys: [directory.key],
  }));
  const id = `directory:${directory.key}`;
  await waitFor(() => expect(result.current.resources.get(id)?.state.page?.entries.some((entry) => entry.row.id === selectedRef.threadId)).toBe(true));
  const reads = fixture.read.mock.calls.map(([request]) => request).filter((request) => request.query.kind === "directory" && request.query.roots === "unpinned");
  expect(reads[0]?.anchor).toBeUndefined();
  expect(reads).toHaveLength(index < 10 ? 1 : 2);
  expect(result.current.resources.get(id)?.state.page?.entries[0]?.row.id).toBe(index < 10 ? "thread-1" : "thread-35");
  if (index >= 10) expect(reads[1]?.anchor).toEqual({ kind: "thread", ref: selectedRef });
  const pinsId = `directory-pins:${directory.key}`;
  const pins = () => result.current.resources.get(pinsId)?.state.page?.entries.map((entry) => entry.row.id);
  expect(pins()).toEqual(["thread-0"]);
  await act(() => result.current.loadMore(id));
  expect(result.current.resources.get(id)?.state.page?.entries).toHaveLength(110);
  expect(pins()).toEqual(["thread-0"]);
  await act(() => result.current.refresh());
  expect(result.current.resources.get(id)?.state.page?.entries).toHaveLength(110);
  expect(pins()).toEqual(["thread-0"]);
  unmount();
});

it("retains every loaded page while a new selection in an explicitly expanded folder resolves", async () => {
  const fixture = api();
  const row = (position: number): NavigationRow => ({ id: `thread-${position}`, source: "codex", title: `Thread ${position}`,
    titleSource: "fallback", ref: { backend: "codex", threadId: `thread-${position}` }, rowRevision: "r", linkedDirectories: [],
    inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" });
  let finishSelection!: () => void;
  const pendingSelection = new Promise<void>((resolve) => { finishSelection = resolve; });
  fixture.read.mockImplementation(async (request) => {
    if (request.query.kind === "directory-index") return page({ directories: [directory] });
    if (request.query.kind === "exact") {
      const position = Number(request.query.identities[0]!.threadId.slice(7));
      if (position === 119) await pendingSelection;
      return page({ entries: [{ row: row(position), placement: { kind: "root" }, orderKey: "selected" }] });
    }
    if (request.query.kind === "directory" && request.query.roots === "pinned") return page();
    const offset = Number(request.cursor ?? 0);
    const size = request.pageSize ?? 10;
    return page({ complete: false, nextCursor: String(offset + size), entries: Array.from({ length: size }, (_, i) => ({
      row: row(offset + i), placement: { kind: "root" as const }, orderKey: String(offset + i),
    })) });
  });
  const { result, rerender, unmount } = renderHook(({ selected }) => useBoundedNavigationWindow({ ...base,
    desktopApi: fixture.desktopApi, expandedByKey: { [directory.key]: true }, selectedDirectoryKeys: [directory.key],
    selectedRef: { backend: "codex", threadId: `thread-${selected}` },
  }), { initialProps: { selected: 0 } });
  const id = `directory:${directory.key}`;
  await waitFor(() => expect(result.current.resources.get(id)?.state.page?.entries).toHaveLength(10));
  for (let i = 0; i < 2; i++) await act(() => result.current.loadMore(id));
  const retained = result.current.resources.get(id)?.state.page;
  expect(retained?.entries).toHaveLength(210);
  fixture.release.mockClear();
  rerender({ selected: 119 });
  expect(result.current.resources.get(id)?.state.page).toBe(retained);
  await act(async () => finishSelection());
  await waitFor(() => expect(result.current.resources.get("selected-context")?.loading).toBe(false));
  expect(result.current.resources.get(id)?.state.page).toBe(retained);
  // Only selected-context is replaced, never either directory section.
  expect(fixture.release).toHaveBeenCalledTimes(1);
  unmount();
});

it("resolves selected off-page descriptors exactly without repeatedly dropping their demand", async () => {
  const fixture = api();
  const { result, unmount } = renderHook(() => useBoundedNavigationWindow({ ...base, desktopApi: fixture.desktopApi,
    selectedDirectoryKeys: [directory.key],
  }));
  await waitFor(() => expect(result.current.resources.get(`directory:${directory.key}`)?.loading).toBe(false));
  expect(result.current.directories).toEqual([directory]);
  expect(fixture.read.mock.calls.map(([request]) => request.query)).toEqual([
    { kind: "directory-index" }, { kind: "directory-index", keys: [directory.key] },
    { kind: "directory", directoryKey: directory.key, roots: "pinned" },
    { kind: "directory", directoryKey: directory.key, roots: "unpinned" },
  ]);
  expect(result.current.resources.has("selected-directories")).toBe(true);
  unmount();
  expect(fixture.release).toHaveBeenCalledTimes(4);
});

it("does not fetch hidden demand, survives StrictMode restart, and retains pages when hidden", async () => {
  const fixture = api();
  const { result, rerender, unmount } = renderHook(({ visible }) => useBoundedNavigationWindow({ ...base,
    desktopApi: fixture.desktopApi, visible,
  }), { initialProps: { visible: false }, wrapper: StrictMode });
  await act(async () => undefined);
  expect(fixture.read).not.toHaveBeenCalled();
  rerender({ visible: true });
  await waitFor(() => expect(result.current.resources.get("directory-index")?.state.page).toBeDefined());
  expect(fixture.read).toHaveBeenCalledTimes(1);
  rerender({ visible: false });
  expect(result.current.resources.get("directory-index")?.state.page?.counts.total).toBe(1000);
  await act(() => result.current.refresh());
  expect(fixture.read).toHaveBeenCalledTimes(1);
  unmount();
});

it("deduplicates connected events and refreshes only the affected owner after a reconnect", async () => {
  const fixture = api();
  const { result, unmount } = renderHook(() => useBoundedNavigationWindow({ ...base, desktopApi: fixture.desktopApi,
    target: { scope: "remote", instanceId: "owner" },
  }));
  await waitFor(() => expect(result.current.resources.get("directory-index")?.loading).toBe(false));
  const peer = (instanceId: string, status: "connected" | "disconnected") => ({ backend: "codex" as const,
    notification: { method: "federation/peerStatus/changed" as const, params: { instanceId, status } },
  }) as AgentEvent;
  fixture.emit(peer("other", "disconnected"));
  fixture.emit(peer("owner", "connected"));
  fixture.emit(peer("owner", "connected"));
  expect(fixture.read).toHaveBeenCalledTimes(1);
  fixture.emit(peer("owner", "disconnected"));
  expect(result.current.connected).toBe(false);
  fixture.emit(peer("owner", "connected"));
  fixture.emit(peer("owner", "connected"));
  await waitFor(() => expect(fixture.read).toHaveBeenCalledTimes(2));
  expect(result.current.connected).toBe(true);
  unmount();
});

it("coalesces canonical owner row changes and ignores stream events and another owner", async () => {
  const fixture = api();
  const { result, unmount } = renderHook(() => useBoundedNavigationWindow({ ...base, desktopApi: fixture.desktopApi }));
  await waitFor(() => expect(result.current.resources.get("directory-index")?.loading).toBe(false));
  for (const method of ["thread/pullRequests/updated", "navigation/threadDirectories/updated", "thread/pin/added"]) {
    fixture.emit({ backend: "codex", notification: { method, params: { threadId: "off-page" } } } as AgentEvent);
  }
  fixture.emit({ backend: "codex", federationTarget: { scope: "remote", instanceId: "other" },
    notification: { method: "thread/status/changed", params: { threadId: "off-page", status: { type: "active" } } },
  } as AgentEvent);
  fixture.emit({ backend: "codex", notification: { method: "item/agentMessage/delta", params: {} } } as AgentEvent);
  expect(result.current.resources.get("directory-index")?.state.stale).toBe(true);
  await waitFor(() => expect(fixture.read).toHaveBeenCalledTimes(2));
  expect(fixture.read.mock.calls[1]?.[0].completeBaselineRevision).toBeUndefined();
  unmount();
});

it.each([false, true])("preserves the loaded pin range when selecting a new last pin during refresh=%s", async (race) => {
  const fixture = api();
  const row = (position: number): NavigationRow => ({ id: `pin-${position}`, source: "codex", title: `Pin ${position}`,
    titleSource: "explicit", ref: { backend: "codex", threadId: `pin-${position}` }, rowRevision: "r",
    pinnedRank: String((position + 1) * 1024), linkedDirectories: [], inbox: { inInbox: false },
    ordinaryChildCount: 0, nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" });
  let finishRefresh!: () => void;
  const gate = new Promise<void>((resolve) => { finishRefresh = resolve; });
  let hold = false;
  fixture.read.mockImplementation(async (request) => {
    if (request.query.kind === "directory-index") return page({ directories: [directory] });
    if (request.query.kind === "exact") {
      const position = Number(request.query.identities[0]!.threadId.slice(4));
      return page({ selectionDirectory: directory, entries: [{ row: row(position), placement: { kind: "root" }, orderKey: String(position) }] });
    }
    if (request.query.kind !== "directory" || request.query.roots !== "pinned") return page();
    if (hold && !request.cursor) { hold = false; await gate; }
    const start = request.anchor?.kind === "thread" ? Number(request.anchor.ref.threadId.slice(4)) : Number(request.cursor ?? 0);
    const end = Math.min(start + (request.pageSize ?? 10), 131);
    return page({ rangeStart: start, complete: end === 131, nextCursor: end < 131 ? String(end) : undefined,
      entries: Array.from({ length: end - start }, (_, i) => ({ row: row(start + i), placement: { kind: "root" as const }, orderKey: String(start + i) })) });
  });
  const { result, rerender, unmount } = renderHook(({ selected }) => useBoundedNavigationWindow({ ...base,
    desktopApi: fixture.desktopApi, expandedByKey: { [directory.key]: true }, selectedDirectoryKeys: [directory.key],
    selectedRef: { backend: "codex", threadId: `pin-${selected}` },
  }), { initialProps: { selected: 0 } });
  const id = `directory-pins:${directory.key}`;
  await waitFor(() => expect(result.current.resources.get(id)?.state.page?.entries).toHaveLength(10));
  await act(() => result.current.loadMore(id));
  let refreshing: Promise<void> | undefined;
  if (race) { hold = true; act(() => { refreshing = result.current.refresh(); }); }
  rerender({ selected: 130 });
  await waitFor(() => expect(result.current.resources.get("selected-context")?.state.page?.entries[0]?.row.id).toBe("pin-130"));
  if (race) await act(async () => { finishRefresh(); await refreshing; });
  await waitFor(() => expect(result.current.resources.get(id)?.loading).toBe(false));
  expect(result.current.resources.get(id)?.state.page?.entries.map((entry) => entry.row.id)).toEqual(Array.from({ length: 110 }, (_, i) => `pin-${i}`));
  expect(result.current.resources.get(id)?.state.page?.nextCursor).toBe("110");
  expect(fixture.read.mock.calls.some(([request]) => request.query.kind === "directory" && request.anchor)).toBe(false);
  await act(() => result.current.loadMore(id));
  expect(result.current.resources.get(id)?.state.page?.entries).toHaveLength(131);
  unmount();
});


it("bounds React renders for separately delivered navigation events before the refresh timer", async () => {
  const fixture = api();
  const render = vi.fn();
  const { result, unmount } = renderHook(() => {
    render();
    return useBoundedNavigationWindow({ ...base, desktopApi: fixture.desktopApi });
  });
  try {
    await waitFor(() => expect(result.current.resources.get("directory-index")?.loading).toBe(false));
    vi.useFakeTimers();
    render.mockClear();
    fixture.read.mockClear();
    for (let index = 0; index < 100; index += 1) {
      // Separate act boundaries model separately delivered IPC events, not
      // one React batch that would conceal redundant snapshot notifications.
      fixture.emit({ backend: "codex", notification: { method: "thread/status/changed",
        params: { threadId: `thread-${index}`, status: { type: "active" } } } });
    }
    expect(render).toHaveBeenCalledTimes(1);
    expect(fixture.read).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(fixture.read).toHaveBeenCalledTimes(1);
    expect(result.current.resources.get("directory-index")?.state.stale).toBe(false);
  } finally {
    unmount();
    vi.useRealTimers();
  }
});


it("loads and releases child pages for an unpinned selection retained above collapsed directory threads", async () => {
  const fixture = api();
  const home = { ...directory, directoryThreadsCollapsed: true };
  const root: NavigationRow = { id: "retained", source: "codex", title: "Retained root", titleSource: "explicit",
    ref: { backend: "codex", threadId: "retained" }, rowRevision: "r", linkedDirectories: [],
    inbox: { inInbox: false }, ordinaryChildCount: 2, nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" };
  fixture.read.mockImplementation(async (request) => {
    if (request.query.kind === "directory-index") return page({ directories: [home] });
    if (request.query.kind === "exact") return page({ selectionDirectory: home,
      entries: [{ row: root, placement: { kind: "root" }, orderKey: "root" }] });
    if (request.query.kind === "children") {
      const id = request.cursor ? "child-2" : "child-1";
      return page({ complete: Boolean(request.cursor), nextCursor: request.cursor ? undefined : "next-child",
        entries: [{ row: { ...root, id, ref: { backend: "codex", threadId: id }, ordinaryChildCount: 0 },
          placement: { kind: "child", parent: root.ref }, orderKey: id }] });
    }
    // Neither directory collection contains the selected root.
    return page();
  });
  const { result, rerender, unmount } = renderHook(({ disclosed, expanded, selected }) => useBoundedNavigationWindow({
    ...base, desktopApi: fixture.desktopApi, expandedByKey: { [home.key]: expanded },
    selectedRef: selected ? root.ref : undefined, disclosedParents: disclosed ? [root.ref] : [],
  }), { initialProps: { disclosed: false, expanded: true, selected: true } });
  const childId = 'children:[null,"codex","retained"]';
  await waitFor(() => expect(result.current.resources.get(`directory-pins:${home.key}`)?.state.page).toBeDefined());
  expect(result.current.resources.has(childId)).toBe(false);
  rerender({ disclosed: true, expanded: true, selected: true });
  await waitFor(() => expect(result.current.resources.get(childId)?.state.page?.entries[0]?.row.id).toBe("child-1"));
  await act(() => result.current.loadMore(childId));
  expect(result.current.resources.get(childId)?.state.page?.entries.map((entry) => entry.row.id)).toEqual(["child-1", "child-2"]);
  expect(fixture.read.mock.calls.filter(([request]) => request.query.kind === "directory" && request.query.roots === "unpinned")).toHaveLength(0);

  rerender({ disclosed: false, expanded: true, selected: true });
  await waitFor(() => expect(result.current.resources.has(childId)).toBe(false));
  rerender({ disclosed: true, expanded: true, selected: true });
  await waitFor(() => expect(result.current.resources.get(childId)?.state.page).toBeDefined());
  rerender({ disclosed: true, expanded: false, selected: true });
  await waitFor(() => expect(result.current.resources.has(childId)).toBe(false));
  rerender({ disclosed: true, expanded: true, selected: true });
  await waitFor(() => expect(result.current.resources.get(childId)?.state.page).toBeDefined());
  rerender({ disclosed: true, expanded: true, selected: false });
  await waitFor(() => expect(result.current.resources.has(childId)).toBe(false));
  unmount();
});

it("reveals the viewer-local root of a remote child even when its owner cannot return that ancestor", async () => {
  const fixture = api();
  const parentRef = { backend: "codex" as const, threadId: "local-parent" };
  const childRef = { backend: "codex" as const, threadId: "remote-child", ownerInstanceId: "peer" };
  const row = (ref: typeof parentRef | typeof childRef): NavigationRow => ({ id: ref.threadId, source: "codex",
    title: ref.threadId, titleSource: "explicit", ref, rowRevision: "r", linkedDirectories: [], inbox: { inInbox: false },
    ordinaryChildCount: ref === parentRef ? 1 : 0, nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" });
  fixture.read.mockImplementation(async (request) => {
    if (request.query.kind === "directory-index") return page({ directories: [directory] });
    if (request.query.kind === "exact") return page({ selectionDirectory: directory,
      entries: request.federationTarget ? [{ row: row(childRef), placement: { kind: "root" }, orderKey: "0" }]
        : [{ row: row(parentRef), placement: { kind: "root" }, orderKey: "0" },
          { row: row(childRef), placement: { kind: "child", parent: parentRef }, orderKey: "1" }] });
    return page();
  });
  const { unmount } = renderHook(() => useBoundedNavigationWindow({ ...base, desktopApi: fixture.desktopApi, selectedRef: childRef }));
  await waitFor(() => expect(fixture.read.mock.calls.some(([request]) => request.query.kind === "directory"
    && request.anchor?.kind === "thread" && request.anchor.ref.threadId === parentRef.threadId)).toBe(true));
  expect(fixture.read.mock.calls.some(([request]) => request.query.kind === "directory"
    && request.anchor?.kind === "thread" && request.anchor.ref.threadId === childRef.threadId)).toBe(false);
  unmount();
});

it("pins a mounted thread beside an unavailable federation parent and its viewer-local child without stranding the directory", async () => {
  const fixture = api();
  const home = { ...directory, key: "directory:/viewer/repo", path: "/viewer/repo" };
  const row = (id: string, owner?: string): NavigationRow => ({ id, source: "codex", title: id, titleSource: "explicit",
    ref: { backend: "codex", threadId: id, ...(owner ? { ownerInstanceId: owner } : {}) }, rowRevision: "r",
    linkedDirectories: [{ id: "repo", kind: "local", label: "Project", path: home.path }],
    inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown",
    ...(owner ? { federation: { ref: { backend: "codex", threadId: id, target: { scope: "remote", instanceId: owner } },
      instanceLabel: owner, peerStatus: owner === "offline" ? "disconnected" : "connected" } } : {}),
  });
  const parent = { ...row("Unavailable parent", "offline"), pinnedRank: "1024", ordinaryChildCount: 1, subthreadsCollapsed: false };
  const child = { ...row("Viewer child"), parentThreadId: parent.id, parentThreadBackend: "codex" as const, parentThreadInstanceId: "offline" };
  let selected = row("Selected Windows thread", "windows");
  // Selection starts beyond the first page and installs a real directory anchor.
  const neighbors = Array.from({ length: 12 }, (_, i) => ({ ...row(`Neighbor ${i}`), createdAt: i + 1 }));
  const population = () => ({ directories: [home], threads: [parent, child, ...neighbors, selected] });
  fixture.read.mockImplementation(async (request) => {
    if (request.federationTarget?.scope === "remote" && request.federationTarget.instanceId === "offline") {
      throw new Error("Federation peer offline is not connected.");
    }
    const result = navigationQueryFixture(request, request.federationTarget?.scope === "remote"
      ? { directories: [home], threads: [{ ...selected, pinnedRank: undefined }] } : population());
    return { ...result, ...(request.query.kind === "exact" ? { selectionDirectory: home } : {}) };
  });
  let navigation!: ReturnType<typeof useBoundedNavigationWindow>;
  function Window() {
    navigation = useBoundedNavigationWindow({ ...base, desktopApi: fixture.desktopApi,
      expandedByKey: { [home.key]: true }, selectedRef: selected.ref, disclosedParents: [parent.ref] });
    return <Sidebar backends={[]} browseMode="directories" directories={navigation.directories}
      threads={population().threads} pagedNavigation={navigation} selectedItemKey={navigationThreadSelectionKey(selected.ref)}
      selectedThreadDirectoryKeys={navigation.selectedDirectoryKeys} loading={false}
      onBrowseModeChange={() => undefined} onSelectThread={() => undefined}
      onCreateThread={async () => undefined} onOpenLaunchpad={async () => undefined} />;
  }
  const view = render(<Window />);
  const rootsId = `directory:${home.key}`;
  const pinsId = `directory-pins:${home.key}`;
  const childrenId = `children:${navigationIdentityKey(parent.ref)}`;
  try {
    await waitFor(() => expect(navigation.resources.get(rootsId)?.state.page?.rangeStart).toBe(12));
    await waitFor(() => expect(navigation.resources.get(childrenId)?.state.page?.entries[0]?.row.id).toBe(child.id));
    expect(navigation.resources.get(childrenId)?.state.request).toMatchObject({ inventory: "viewer",
      query: { kind: "children", parent: parent.ref, directoryKey: home.key } });
    expect(navigation.resources.get(childrenId)?.state.error).toBeUndefined();
    expect(navigation.resources.has(`${childrenId}:viewer`)).toBe(false);
    expect(view.getByRole("button", { name: /Viewer child/ })).toBeTruthy();
    selected = { ...selected, pinnedRank: "2048" };
    fixture.emit({ backend: "codex", notification: { method: "navigation/remoteThreadPins/changed",
      params: { instanceId: "windows", threadId: selected.id, pinned: true } } });
    await act(() => navigation.refresh());
    await waitFor(() => expect(navigation.resources.get(pinsId)?.state.page?.entries.map(({ row }) => row.id))
      .toEqual([parent.id, selected.id]));
    expect(navigation.resources.get(rootsId)?.state.error).toBeUndefined();
    expect(navigation.resources.get(rootsId)?.state.page?.entries.some(({ row }) => row.id === selected.id)).toBe(false);
    expect(view.queryByText(/anchor is no longer/)).toBeNull();
    expect(view.getByRole("button", { name: /Viewer child/ })).toBeTruthy();
    expect(view.getByRole("button", { name: /Selected Windows thread, pinned/ })).toBeTruthy();
    fixture.emit({ backend: "codex", notification: { method: "thread/status/changed",
      params: { threadId: neighbors[0]!.id, status: { type: "idle" } } } });
    await act(() => navigation.refresh());
    expect(navigation.resources.get(rootsId)?.state.error).toBeUndefined();
  } finally { view.unmount(); }
});

it("keeps remote reads owned by semantic demand across bridge-wrapper rerenders", async () => {
  const fixture = api();
  const releaseAttention = vi.fn(async () => undefined);
  const bridge = { ...fixture.desktopApi, releaseNavigationAttentionView: releaseAttention };
  const { result, rerender, unmount } = renderHook(({ desktopApi }) => useBoundedNavigationWindow({
    ...base, desktopApi, target: { scope: "remote", instanceId: "owner" },
  }), { initialProps: { desktopApi: bridge } });
  try {
    await waitFor(() => expect(result.current.presentationReady).toBe(true));
    const initialReads = fixture.read.mock.calls.length;
    fixture.read.mockClear();
    for (let i = 0; i < 20; i++) {
      rerender({ desktopApi: { ...bridge } });
      await act(async () => {});
    }
    expect(fixture.read).not.toHaveBeenCalled();
    expect(releaseAttention).not.toHaveBeenCalled();
    vi.useFakeTimers();
    fixture.emit({ backend: "codex", federationTarget: { scope: "remote", instanceId: "owner" },
      notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/started", threadId: "new" } } });
    // Recreating a wrapper must not cancel the timer owning this invalidation.
    rerender({ desktopApi: { ...bridge } });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(fixture.read).toHaveBeenCalledTimes(initialReads);
  } finally { unmount(); vi.useRealTimers(); }
});

it.each(["directory-index", "selected-context"] as const)(
  "keeps a removed directory pin removed while only %s has re-read",
  async (first) => {
    const fixture = api();
    const home: NavigationDirectoryRow = { ...directory, key: "directory:/home", pinnedRank: "1024" };
    const ref = { backend: "codex" as const, threadId: "selected" };
    const row: NavigationRow = { id: ref.threadId, source: "codex", ref, title: "Selected", titleSource: "explicit",
      rowRevision: "r", linkedDirectories: [], inbox: { inInbox: false }, ordinaryChildCount: 0,
      nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" };
    let current = home;
    let hold: Promise<void> | undefined;
    let finish!: () => void;
    fixture.read.mockImplementation(async (request) => {
      const owner = current;
      const second = first === "directory-index" ? "exact" : "directory-index";
      if (hold && request.query.kind === second) await hold;
      if (request.query.kind === "directory-index") return page({ directories: [owner] });
      if (request.query.kind === "exact") return page({ selectionDirectory: owner,
        entries: [{ row, placement: { kind: "root" }, orderKey: "selected" }] });
      return page();
    });
    const { result, unmount } = renderHook(() => useBoundedNavigationWindow({ ...base,
      desktopApi: fixture.desktopApi, selectedRef: ref, selectedDirectoryKeys: [home.key],
    }));
    try {
      await waitFor(() => expect(result.current.resources.get("selected-context")?.state.page).toBeDefined());
      await waitFor(() => expect(result.current.directories).toEqual([home]));

      // The owner removes the pin; one page re-reads before the other.
      current = { ...home, pinnedRank: undefined };
      hold = new Promise<void>((resolve) => { finish = resolve; });
      fixture.emit({ backend: "codex", notification: { method: "directory/pin/removed",
        params: { directoryKey: home.key } } } as AgentEvent);
      await waitFor(() => expect(result.current.resources.get(first)?.state.stale).toBe(false));
      expect(result.current.resources.get(first === "directory-index" ? "selected-context" : "directory-index")
        ?.state.stale).toBe(true);
      expect(result.current.directories.map((descriptor) => descriptor.pinnedRank)).toEqual([undefined]);

      await act(async () => finish());
      await waitFor(() => expect([...result.current.resources.values()].some((resource) => resource.state.stale)).toBe(false));
      expect(result.current.directories.map((descriptor) => descriptor.pinnedRank)).toEqual([undefined]);
    } finally {
      finish?.();
      unmount();
    }
  },
);

it("never requests Settled rows or settled parent trays while Settled is collapsed, and loads both once opened", async () => {
  const fixture = api();
  const settledParentRef = { backend: "codex" as const, threadId: "settled-parent" };
  const settledChildRef = { backend: "codex" as const, threadId: "settled-child" };
  const dir: NavigationDirectoryRow = {
    ...directory, settledRootCount: 1, settledThreadCount: 2, settledCollapsed: true,
  };
  const settledParentRow: NavigationRow = {
    id: settledParentRef.threadId, source: "codex", ref: settledParentRef, title: "Settled Parent",
    titleSource: "explicit", rowRevision: "sp", linkedDirectories: [], inbox: { inInbox: false },
    ordinaryChildCount: 1, nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown", settledAt: 1_000,
  };
  const settledChildRow: NavigationRow = {
    id: settledChildRef.threadId, source: "codex", ref: settledChildRef, title: "Settled Child",
    titleSource: "explicit", rowRevision: "sc", linkedDirectories: [], inbox: { inInbox: false },
    parentThreadId: settledParentRef.threadId, parentThreadBackend: "codex",
    ordinaryChildCount: 0, nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown",
  };
  fixture.read.mockImplementation(async (request) => {
    if (request.query.kind === "directory-index") return page({ directories: [dir] });
    if (request.query.kind === "directory" && request.query.settled === "only") {
      return page({ selectionDirectory: dir, entries: [{ row: settledParentRow, placement: { kind: "root" }, orderKey: "0" }] });
    }
    if (request.query.kind === "children" && request.query.parent.threadId === settledParentRef.threadId) {
      return page({ selectionDirectory: dir, entries: [{ row: settledChildRow, placement: { kind: "child", parent: settledParentRef }, orderKey: "0" }] });
    }
    return page({ selectionDirectory: dir });
  });
  const { result, rerender, unmount } = renderHook(
    ({ settledOpen }: { settledOpen: boolean }) => useBoundedNavigationWindow({
      ...base, desktopApi: fixture.desktopApi,
      expandedByKey: { [dir.key]: true },
      unpinnedExpandedByKey: { [dir.key]: true },
      settledExpandedByKey: { [dir.key]: settledOpen },
      disclosedParents: [settledParentRef],
    }),
    { initialProps: { settledOpen: false } },
  );
  try {
    await waitFor(() => expect(result.current.presentationReady).toBe(true));
    // Collapsed: zero settled root requests and zero settled child-tray requests.
    expect(fixture.read.mock.calls.some(([request]) =>
      (request.query.kind === "directory" && request.query.settled === "only")
      || (request.query.kind === "children" && request.query.parent.threadId === settledParentRef.threadId))).toBe(false);

    // Open Settled: loads both the settled roots and the disclosed settled parent's tray.
    rerender({ settledOpen: true });
    await waitFor(() => expect(result.current.resources.get(`directory-settled:${dir.key}`)?.state.page?.entries).toHaveLength(1));
    await waitFor(() => expect(result.current.resources.get(`children:[null,"codex","${settledParentRef.threadId}"]`)?.state.page?.entries).toHaveLength(1));

    // Fold Settled again: releases both and makes no further settled requests.
    fixture.read.mockClear();
    rerender({ settledOpen: false });
    await waitFor(() => expect(result.current.resources.has(`directory-settled:${dir.key}`)).toBe(false));
    expect(result.current.resources.has(`children:[null,"codex","${settledParentRef.threadId}"]`)).toBe(false);
    expect(fixture.read).not.toHaveBeenCalled();
  } finally {
    unmount();
  }
});

it("seeks an off-page selected settled root only inside an open Settled section and never rebaselines Unpinned", async () => {
  const fixture = api();
  const dir: NavigationDirectoryRow = {
    ...directory, settledRootCount: 30, settledThreadCount: 30, settledCollapsed: true,
  };
  const selectedRef = { backend: "codex" as const, threadId: "settled-25" };
  const makeSettled = (index: number): NavigationRow => ({
    id: `settled-${index}`, source: "codex", ref: { backend: "codex", threadId: `settled-${index}` },
    title: `Settled ${index}`, titleSource: "explicit", rowRevision: `s-${index}`, linkedDirectories: [],
    inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false,
    queueCount: 0, queueState: "unknown", settledAt: 1_000 + index,
  });
  const unpinnedRow: NavigationRow = {
    id: "unpinned-0", source: "codex", ref: { backend: "codex", threadId: "unpinned-0" },
    title: "Unpinned 0", titleSource: "explicit", rowRevision: "u-0", linkedDirectories: [],
    inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false,
    queueCount: 0, queueState: "unknown",
  };
  fixture.read.mockImplementation(async (request) => {
    if (request.query.kind === "directory-index") return page({ directories: [dir] });
    if (request.query.kind === "exact") {
      return page({ selectionDirectory: dir, entries: [{ row: makeSettled(25), placement: { kind: "root" }, orderKey: "selected" }] });
    }
    if (request.query.kind === "directory" && request.query.roots === "pinned") return page({ selectionDirectory: dir });
    if (request.query.kind === "directory" && request.query.settled === "only") {
      const offset = request.anchor?.kind === "thread" ? Number(request.anchor.ref.threadId.slice("settled-".length)) : 0;
      return page({ selectionDirectory: dir, complete: false, nextCursor: String(offset + 10), ...(offset ? { rangeStart: offset } : {}),
        entries: Array.from({ length: 10 }, (_, i) => ({ row: makeSettled(offset + i), placement: { kind: "root" as const }, orderKey: String(offset + i) })) });
    }
    return page({ selectionDirectory: dir, entries: [{ row: unpinnedRow, placement: { kind: "root" }, orderKey: "0" }] });
  });
  const { result, rerender, unmount } = renderHook(
    ({ settledOpen }: { settledOpen: boolean }) => useBoundedNavigationWindow({
      ...base, desktopApi: fixture.desktopApi,
      expandedByKey: { [dir.key]: true },
      unpinnedExpandedByKey: { [dir.key]: true },
      settledExpandedByKey: { [dir.key]: settledOpen },
      selectedRef, selectedDirectoryKeys: [dir.key],
    }),
    { initialProps: { settledOpen: false } },
  );
  try {
    await waitFor(() => expect(result.current.presentationReady).toBe(true));
    // While Settled is collapsed: Unpinned is never rebaselined to the settled
    // root, and Settled is never requested.
    const unpinnedReads = () => fixture.read.mock.calls.map(([request]) => request)
      .filter((request) => request.query.kind === "directory" && request.query.roots === "unpinned" && request.query.settled !== "only");
    expect(unpinnedReads().every((request) => request.anchor === undefined)).toBe(true);
    expect(fixture.read.mock.calls.some(([request]) => request.query.kind === "directory" && request.query.settled === "only")).toBe(false);

    // Once Settled opens, it seeks directory-settled:<key> to settled-25 without touching Unpinned.
    rerender({ settledOpen: true });
    await waitFor(() => expect(result.current.resources.get(`directory-settled:${dir.key}`)?.state.page?.entries[0]?.row.id).toBe("settled-25"));
    expect(unpinnedReads().every((request) => request.anchor === undefined)).toBe(true);
  } finally {
    unmount();
  }
});

it.each([false, true] as const)(
  "seeks an off-page selected snoozed root (pinned=%s) only inside an open Snoozed section and never rebaselines Unpinned",
  async (pinned) => {
    const fixture = api();
    const futureWake = Date.now() + 60_000;
    const dir: NavigationDirectoryRow = {
      ...directory, snoozedRootCount: 30, snoozedThreadCount: 30, snoozedCollapsed: true,
    };
    const selectedRef = { backend: "codex" as const, threadId: "snoozed-25" };
    const makeSnoozed = (index: number): NavigationRow => ({
      id: `snoozed-${index}`, source: "codex", ref: { backend: "codex", threadId: `snoozed-${index}` },
      title: `Snoozed ${index}`, titleSource: "explicit", rowRevision: `sn-${index}`, linkedDirectories: [],
      inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false,
      queueCount: 0, queueState: "unknown", snoozedAt: 1_000, snoozedUntil: futureWake + index,
      ...(pinned && index === 25 ? { pinnedRank: "a" } : {}),
    });
    const unpinnedRow: NavigationRow = {
      id: "unpinned-0", source: "codex", ref: { backend: "codex", threadId: "unpinned-0" },
      title: "Unpinned 0", titleSource: "explicit", rowRevision: "u-0", linkedDirectories: [],
      inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false,
      queueCount: 0, queueState: "unknown",
    };
    fixture.read.mockImplementation(async (request) => {
      if (request.query.kind === "directory-index") return page({ directories: [dir] });
      if (request.query.kind === "exact") {
        return page({ selectionDirectory: dir, entries: [{ row: makeSnoozed(25), placement: { kind: "root" }, orderKey: "selected" }] });
      }
      if (request.query.kind === "directory" && request.query.roots === "pinned") return page({ selectionDirectory: dir });
      if (request.query.kind === "directory" && request.query.snoozed === "only") {
        const offset = request.anchor?.kind === "thread" ? Number(request.anchor.ref.threadId.slice("snoozed-".length)) : 0;
        return page({ selectionDirectory: dir, complete: false, nextCursor: String(offset + 10), ...(offset ? { rangeStart: offset } : {}),
          entries: Array.from({ length: 10 }, (_, i) => ({ row: makeSnoozed(offset + i), placement: { kind: "root" as const }, orderKey: String(offset + i) })) });
      }
      return page({ selectionDirectory: dir, entries: [{ row: unpinnedRow, placement: { kind: "root" }, orderKey: "0" }] });
    });
    const { result, rerender, unmount } = renderHook(
      ({ snoozedOpen }: { snoozedOpen: boolean }) => useBoundedNavigationWindow({
        ...base, desktopApi: fixture.desktopApi,
        expandedByKey: { [dir.key]: true },
        unpinnedExpandedByKey: { [dir.key]: true },
        snoozedExpandedByKey: { [dir.key]: snoozedOpen },
        selectedRef, selectedDirectoryKeys: [dir.key],
      }),
      { initialProps: { snoozedOpen: false } },
    );
    try {
      await waitFor(() => expect(result.current.presentationReady).toBe(true));
      const unpinnedReads = () => fixture.read.mock.calls.map(([request]) => request)
        .filter((request) => request.query.kind === "directory" && request.query.roots === "unpinned" && request.query.snoozed !== "only");
      expect(unpinnedReads().every((request) => request.anchor === undefined)).toBe(true);
      expect(fixture.read.mock.calls.some(([request]) => request.query.kind === "directory" && request.query.snoozed === "only")).toBe(false);

      rerender({ snoozedOpen: true });
      await waitFor(() => expect(result.current.resources.get(`directory-snoozed:${dir.key}`)?.state.page?.entries[0]?.row.id).toBe("snoozed-25"));
      expect(unpinnedReads().every((request) => request.anchor === undefined)).toBe(true);
    } finally {
      unmount();
    }
  },
);
