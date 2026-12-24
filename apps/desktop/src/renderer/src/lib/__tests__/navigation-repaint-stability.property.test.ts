import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  NavigationDirectoryRow,
  NavigationQueryEntry,
  NavigationQueryPage,
  NavigationQueryRequest,
  NavigationReactionFilter,
  NavigationRow,
} from "@pwragent/shared/contracts/navigation";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { passesNavigationReactionFilter } from "@pwragent/shared/navigation-reaction-filter";
import { isThreadWoken } from "@pwragent/shared/contracts/thread-snooze";
import type { NavigationLoadedRows, NavigationPresentedThread } from "../navigation-loaded-rows";
import {
  NavigationOptimisticOverlay,
  patchLoadedThreadFields,
  type NavigationThreadFieldPatch,
} from "../navigation-optimistic-overlay";
import { buildNavigationWindowDemand } from "../navigation-window-demand";
import { NavigationWindowQueries, prepareNavigationDemand } from "../navigation-window-queries";
import { NavigationWiggleTripwire } from "../navigation-wiggle-tripwire";
import { reconcileLoadedNavigationRows } from "../useThreadNavigation";

const CI_NUM_RUNS = Number(process.env.MBT_RUNS ?? 40);
const DIR_KEY = "directory:/repo/stability";
const DIR_PATH = "/repo/stability";
const THREAD_IDS = ["t1", "t2", "t3", "t4"] as const;
type ThreadId = (typeof THREAD_IDS)[number];

type ServerThread = {
  id: ThreadId;
  title: string;
  updatedAt: number;
  reactions: string[];
  pinnedRank: string | undefined;
  parentThreadId: ThreadId | undefined;
  subthreadsCollapsed: boolean;
  settledAt: number | undefined;
  snoozedUntil: number | undefined;
  snoozedAt: number | undefined;
  inInbox: boolean;
  lastSeenUpdatedAt: number | undefined;
  nativeSubAgentCount: number;
  archived: boolean;
};

type PendingRead = {
  request: NavigationQueryRequest;
  page: NavigationQueryPage;
  resolve: (page: NavigationQueryPage) => void;
};

type PendingIpc =
  | { kind: "reaction"; threadId: ThreadId; emoji: string; present: boolean; token: number }
  | { kind: "unpin"; threadId: ThreadId; token: number }
  | { kind: "parent"; threadId: ThreadId; parentThreadId: ThreadId | undefined; token: number }
  | { kind: "collapsed"; threadId: ThreadId; collapsed: boolean; token: number };

function keyFor(id: ThreadId): string {
  return buildThreadIdentityKey("codex", id);
}

function makeServerRow(thread: ServerThread, allThreads: ReadonlyMap<ThreadId, ServerThread>): NavigationRow {
  let ordinaryChildCount = 0;
  for (const candidate of allThreads.values()) {
    if (!candidate.archived && candidate.parentThreadId === thread.id) {
      ordinaryChildCount += 1;
    }
  }
  return {
    ref: { backend: "codex", threadId: thread.id },
    rowRevision: `${thread.id}:${thread.updatedAt}:${thread.reactions.join(",")}:${thread.pinnedRank ?? ""}:${thread.parentThreadId ?? ""}:${thread.subthreadsCollapsed}:${thread.settledAt ?? ""}:${thread.snoozedUntil ?? ""}:${thread.inInbox}:${thread.nativeSubAgentCount}`,
    source: "codex",
    id: thread.id,
    title: thread.title,
    titleSource: "explicit",
    updatedAt: thread.updatedAt,
    createdAt: 1_000,
    linkedDirectories: [{ id: "dir-1", kind: "local", label: "stability", path: DIR_PATH, worktreePath: DIR_PATH }],
    threadStatus: "idle",
    inbox: {
      inInbox: thread.inInbox,
      reason: thread.inInbox ? "updated-since-seen" : undefined,
      lastSeenUpdatedAt: thread.lastSeenUpdatedAt,
    },
    reactions: [...thread.reactions],
    pinnedRank: thread.pinnedRank,
    parentThreadId: thread.parentThreadId,
    parentThreadBackend: thread.parentThreadId ? "codex" : undefined,
    subthreadsCollapsed: thread.subthreadsCollapsed,
    ...(thread.settledAt !== undefined ? { settledAt: thread.settledAt } : {}),
    ...(thread.snoozedUntil !== undefined ? { snoozedUntil: thread.snoozedUntil, snoozedAt: thread.snoozedAt } : {}),
    ordinaryChildCount,
    nativeSubAgentGroupPresent: thread.nativeSubAgentCount > 0,
    nativeSubAgentCount: thread.nativeSubAgentCount,
    prCount: 0,
    prsTruncated: false,
    queueCount: 0,
    queueState: "ready",
  };
}

function makeDirectoryRow(allThreads: ReadonlyMap<ThreadId, ServerThread>): NavigationDirectoryRow {
  const active = [...allThreads.values()].filter((thread) => !thread.archived);
  return {
    key: DIR_KEY,
    kind: "directory",
    label: "stability",
    path: DIR_PATH,
    launchpadPresent: false,
    counts: {
      total: active.length,
      unread: active.filter((thread) => thread.inInbox).length,
      active: 0,
      review: 0,
    },
    pinnedRootCount: active.filter((thread) => !thread.parentThreadId && Boolean(thread.pinnedRank)).length,
    unpinnedRootCount: active.filter((thread) => !thread.parentThreadId && !thread.pinnedRank && thread.settledAt === undefined && thread.snoozedUntil === undefined).length,
    settledRootCount: active.filter((thread) => !thread.parentThreadId && thread.settledAt !== undefined).length,
    snoozedRootCount: active.filter((thread) => !thread.parentThreadId && thread.settledAt === undefined && thread.snoozedUntil !== undefined).length,
  };
}

function cloneServerState(source: ReadonlyMap<ThreadId, ServerThread>): Map<ThreadId, ServerThread> {
  const copy = new Map<ThreadId, ServerThread>();
  for (const [id, thread] of source) {
    copy.set(id, { ...thread, reactions: [...thread.reactions] });
  }
  return copy;
}

function buildPageFromSnapshot(
  request: NavigationQueryRequest,
  snapshot: ReadonlyMap<ThreadId, ServerThread>,
  revision: number,
  generation: number,
): NavigationQueryPage {
  const active = [...snapshot.values()].filter((thread) => !thread.archived);
  const directory = makeDirectoryRow(snapshot);
  let entries: NavigationQueryEntry[] = [];
  let directories: NavigationDirectoryRow[] | undefined;
  let selectionDirectory: NavigationDirectoryRow | undefined;

  switch (request.query.kind) {
    case "directory-index":
      directories = [directory];
      break;
    case "lens": {
      const reactions = request.query.reactions;
      const filtered = active.filter((thread) => {
        if (thread.settledAt !== undefined || thread.snoozedUntil !== undefined) return false;
        if (request.query.kind === "lens" && request.query.roots === "pinned") {
          return Boolean(thread.pinnedRank);
        }
        if (request.query.kind === "lens" && request.query.lens === "attention") {
          return thread.inInbox;
        }
        return true;
      }).filter((thread) => !reactions || passesNavigationReactionFilter(thread.reactions, reactions));
      entries = filtered.map((thread, index) => ({
        row: makeServerRow(thread, snapshot),
        orderKey: String(index).padStart(6, "0"),
        placement: thread.parentThreadId
          ? { kind: "child" as const, parent: { backend: "codex" as const, threadId: thread.parentThreadId } }
          : { kind: "root" as const },
      }));
      break;
    }
    case "exact": {
      const wanted = new Set(request.query.identities.map((identity) => identity.threadId));
      const matched = active.filter((thread) => wanted.has(thread.id));
      entries = matched.map((thread, index) => ({
        row: makeServerRow(thread, snapshot),
        orderKey: String(index).padStart(6, "0"),
        placement: thread.parentThreadId
          ? { kind: "child" as const, parent: { backend: "codex" as const, threadId: thread.parentThreadId } }
          : { kind: "root" as const },
      }));
      selectionDirectory = directory;
      break;
    }
    case "children": {
      const parentId = request.query.parent.threadId;
      entries = active
        .filter((thread) => thread.parentThreadId === parentId)
        .map((thread, index) => ({
          row: makeServerRow(thread, snapshot),
          orderKey: String(index).padStart(6, "0"),
          placement: { kind: "child" as const, parent: { backend: "codex" as const, threadId: parentId } },
        }));
      break;
    }
    case "directory": {
      const matched = active.filter((thread) => {
        if (thread.parentThreadId) return false;
        if (request.query.kind !== "directory") return false;
        if (request.query.settled === "only") return thread.settledAt !== undefined;
        if (request.query.snoozed === "only") return thread.settledAt === undefined && thread.snoozedUntil !== undefined;
        if (thread.settledAt !== undefined || thread.snoozedUntil !== undefined) return false;
        if (request.query.roots === "pinned") return Boolean(thread.pinnedRank);
        if (request.query.roots === "unpinned") return !thread.pinnedRank;
        return true;
      });
      entries = matched.map((thread, index) => ({
        row: makeServerRow(thread, snapshot),
        orderKey: String(index).padStart(6, "0"),
        placement: { kind: "root" as const },
      }));
      break;
    }
    default:
      break;
  }

  return {
    protocol: 2,
    queryKey: JSON.stringify(request.query),
    generation: `gen-${generation}`,
    ownerEpoch: "epoch-1",
    countsRevision: `rev-${revision}`,
    coverage: { state: "complete" },
    complete: true,
    counts: directory.counts,
    entries,
    ...(directories ? { directories } : {}),
    ...(selectionDirectory ? { selectionDirectory } : {}),
  };
}

function flushMicrotasks(turns = 4): Promise<void> {
  return (async () => {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve();
    }
  })();
}

type RepaintHarnessOptions = {
  reactionFilter?: NavigationReactionFilter;
  pinnedThreadsOnTop?: boolean;
  selectedThreadId?: ThreadId;
  browseMode?: "recents" | "attention" | "directories";
  includeChildrenResourceFor?: ThreadId;
};

class InMemoryNavigationRepaintHarness {
  readonly server = new Map<ThreadId, ServerThread>();
  readonly overlay = new NavigationOptimisticOverlay();
  readonly tripwire: NavigationWiggleTripwire;
  readonly controller: NavigationWindowQueries;
  readonly pendingReads: PendingRead[] = [];
  readonly pendingIpcs: PendingIpc[] = [];
  readonly suppressedArchived = new Set<string>();
  readonly acceptedPages = new Map<string, NavigationQueryPage>();
  readonly visibleFilteredHistory = new Map<ThreadId, boolean[]>();
  readonly intent: Map<ThreadId, {
    reactions: string[];
    pinnedRank: string | undefined;
    parentThreadId: ThreadId | undefined;
    subthreadsCollapsed: boolean;
    settledAt: number | undefined;
    snoozedUntil: number | undefined;
    inInbox: boolean;
    nativeSubAgentCount: number;
    archived: boolean;
  }> = new Map();

  rows: NavigationLoadedRows | undefined;
  revision = 1;
  generation = 1;
  clockNow = 10_000;
  currentBrowseMode: "recents" | "attention" | "directories";
  private pinRankCounter = 10;
  private settleClock = 50_000;
  private pendingFailure: unknown;
  readonly options: RepaintHarnessOptions;

  constructor(options: RepaintHarnessOptions = {}) {
    this.options = options;
    this.currentBrowseMode = options.browseMode ?? "recents";
    this.tripwire = new NavigationWiggleTripwire({ windowMs: 10_000, now: () => this.clockNow });
    const initial: ServerThread[] = [
      {
        id: "t1",
        title: "Alpha",
        updatedAt: 5_000,
        reactions: ["🚀"],
        pinnedRank: "0001",
        parentThreadId: undefined,
        subthreadsCollapsed: false,
        settledAt: undefined,
        snoozedUntil: undefined,
        snoozedAt: undefined,
        inInbox: true,
        lastSeenUpdatedAt: 4_000,
        nativeSubAgentCount: 2,
        archived: false,
      },
      {
        id: "t2",
        title: "Beta",
        updatedAt: 4_900,
        reactions: ["🚀", "👍"],
        pinnedRank: undefined,
        parentThreadId: undefined,
        subthreadsCollapsed: false,
        settledAt: undefined,
        snoozedUntil: undefined,
        snoozedAt: undefined,
        inInbox: true,
        lastSeenUpdatedAt: 4_000,
        nativeSubAgentCount: 0,
        archived: false,
      },
      {
        id: "t3",
        title: "Child",
        updatedAt: 4_800,
        reactions: [],
        pinnedRank: undefined,
        parentThreadId: "t1",
        subthreadsCollapsed: false,
        settledAt: undefined,
        snoozedUntil: undefined,
        snoozedAt: undefined,
        inInbox: false,
        lastSeenUpdatedAt: 4_800,
        nativeSubAgentCount: 0,
        archived: false,
      },
      {
        id: "t4",
        title: "Delta",
        updatedAt: 4_700,
        reactions: [],
        pinnedRank: undefined,
        parentThreadId: undefined,
        subthreadsCollapsed: false,
        settledAt: undefined,
        snoozedUntil: undefined,
        snoozedAt: undefined,
        inInbox: false,
        lastSeenUpdatedAt: 4_700,
        nativeSubAgentCount: 1,
        archived: false,
      },
    ];
    for (const thread of initial) {
      this.server.set(thread.id, thread);
      this.intent.set(thread.id, {
        reactions: [...thread.reactions],
        pinnedRank: thread.pinnedRank,
        parentThreadId: thread.parentThreadId,
        subthreadsCollapsed: thread.subthreadsCollapsed,
        settledAt: thread.settledAt,
        snoozedUntil: thread.snoozedUntil,
        inInbox: thread.inInbox,
        nativeSubAgentCount: thread.nativeSubAgentCount,
        archived: thread.archived,
      });
    }

    this.controller = new NavigationWindowQueries({
      getNavigationQueryPage: async (request) => {
        // Capture DB snapshot at read-start time so mutations that commit while
        // this IPC is held model real stale-page delivery.
        const dbSnapshot = cloneServerState(this.server);
        const rev = this.revision;
        const gen = ++this.generation;
        return await new Promise<NavigationQueryPage>((resolve) => {
          this.pendingReads.push({
            request,
            page: buildPageFromSnapshot(request, dbSnapshot, rev, gen),
            resolve,
          });
        });
      },
      releaseNavigationQuery: async () => undefined,
    });

    this.controller.subscribe(() => {
      try {
        this.foldControllerSnapshot();
      } catch (error) {
        this.pendingFailure ??= error;
      }
    });
  }

  private buildDemand() {
    const mode = this.currentBrowseMode;
    const selectedId = this.options.selectedThreadId ?? "t1";
    const disclosedParents = this.options.includeChildrenResourceFor
      ? [
          { backend: "codex" as const, threadId: this.options.includeChildrenResourceFor },
          { backend: "codex" as const, threadId: "t2" },
        ]
      : [];
    const demand = buildNavigationWindowDemand({
      browseMode: mode,
      attentionView: { id: "view-1", promoteOnTurnEnd: true },
      expandedByKey: mode === "directories" ? { [DIR_KEY]: true } : {},
      unpinnedExpandedByKey: mode === "directories" ? { [DIR_KEY]: true } : {},
      settledExpandedByKey: {},
      snoozedExpandedByKey: {},
      selectedRef: { backend: "codex", threadId: selectedId },
      removedDirectoryKeys: [],
      draftRefs: [],
      pinnedThreadsOnTop: this.options.pinnedThreadsOnTop ?? true,
      attentionScope: undefined,
      reactionFilter: mode === "directories" ? undefined : this.options.reactionFilter,
      directories: [makeDirectoryRow(this.server)],
      selectedDirectoryKeys: [DIR_KEY],
      selectedRootRef: { backend: "codex", threadId: selectedId },
      selectedContextReady: true,
      indexedDirectoryKeys: new Set([DIR_KEY]),
      disclosedParents,
    });
    return prepareNavigationDemand(demand);
  }

  switchBrowseMode(mode: "recents" | "attention" | "directories"): void {
    if (this.currentBrowseMode === mode) return;
    this.currentBrowseMode = mode;
    if (this.rows) {
      this.tripwire.observeLoadedRows(this.rows, this.rows, "mode-switch", mode);
    }
    this.controller.setPreparedDemand(this.buildDemand());
    this.listedKeys = this.currentlyListedKeys();
    this.assertFrameInvariants();
  }

  async boot(): Promise<void> {
    this.controller.setVisible(true);
    this.controller.setPreparedDemand(this.buildDemand());
    await this.drainAllPendingReads();
    this.tripwire.clear();
    if (this.rows) {
      this.tripwire.observeLoadedRows(undefined, this.rows, "boot", this.currentBrowseMode);
    }
    this.visibleFilteredHistory.clear();
  }

  private listedKeys = new Set<string>();

  private currentlyListedKeys(): Set<string> {
    return new Set([...this.controller.getSnapshot().resources.values()].flatMap((resource) =>
      resource.state.page?.entries.map(({ row }) => keyFor(row.id as ThreadId)) ?? []));
  }

  // A range restored from the window's cache shows its last known rows until
  // its re-read lands. An event is lost with the row that received it, or never
  // had one, so the previous value is permitted until the first current page.
  private readonly changedSinceRead = new Set<ThreadId>();
  private readonly changedWhileUnloaded = new Set<ThreadId>();

  private noteUnloadedChanges(): void {
    for (const id of this.changedSinceRead) {
      if (!this.rows?.threadRows.has(keyFor(id))) this.changedWhileUnloaded.add(id);
    }
  }

  private forgetChange(id: ThreadId): void {
    this.changedSinceRead.delete(id);
    this.changedWhileUnloaded.delete(id);
  }

  private foldControllerSnapshot(): void {
    const snapshot = this.controller.getSnapshot();
    const pages = new Map<string, NavigationQueryPage>();
    for (const [id, resource] of snapshot.resources) {
      if (resource.state.page) pages.set(id, resource.state.page);
    }
    const changedPages = [...pages].filter(([id, page]) => this.acceptedPages.get(id) !== page);
    if (changedPages.length === 0) return;

    const changedResourceIds = new Set(changedPages.map(([id]) => id));
    const acceptedResourceIds = new Set(pages.keys());
    const retainedKeys = new Set([
      ...[...pages.values()].flatMap((page) => page.entries.map(({ row }) => keyFor(row.id as ThreadId))),
      ...[...snapshot.resources.values()]
        .filter((resource) => !resource.state.page && !resource.state.error && resource.state.request.query.kind === "exact")
        .flatMap((resource) => resource.state.request.query.kind === "exact"
          ? resource.state.request.query.identities.map((ref) => keyFor(ref.threadId as ThreadId)) : []),
    ]);
    const hasLoadingCollection = [...snapshot.resources.values()].some((resource) =>
      (!resource.state.page || resource.restoredFromCache)
      && !resource.state.error
      && (resource.state.request.query.kind === "lens"
        || resource.state.request.query.kind === "directory"
        || resource.state.request.query.kind === "children"));
    const applyOverlay = this.overlay.captureFoldApplier(snapshot.resources, changedResourceIds);
    this.overlay.reconcileAcceptedResources(snapshot.resources, changedResourceIds, acceptedResourceIds);
    const retainedMoveKeys = this.overlay.retainedMoveFencedKeys();

    for (const [id, page] of changedPages) {
      this.acceptedPages.set(id, page);
    }

    const threadRows = new Map<string, NavigationPresentedThread>(
      [...(this.rows?.threadRows ?? [])].filter(
        ([key]) =>
          !this.suppressedArchived.has(key)
          && (hasLoadingCollection || retainedKeys.has(key) || retainedMoveKeys.has(key)),
      ),
    );
    for (const [id, page] of changedPages) {
      const resource = snapshot.resources.get(id);
      for (const { row } of page.entries) {
        const key = keyFor(row.id as ThreadId);
        if (this.suppressedArchived.has(key)) continue;
        if (!resource?.restoredFromCache && !resource?.state.stale) this.forgetChange(row.id as ThreadId);
        // Mirror useThreadNavigation line 4609: cached ranges supply membership,
        // never rolling an already-present live row back to stale cached metadata.
        if (threadRows.has(key) && resource?.restoredFromCache) continue;
        let presentedRow: NavigationPresentedThread = row;
        if (applyOverlay) {
          presentedRow = applyOverlay(key, presentedRow, id);
        }
        threadRows.set(key, presentedRow);
      }
    }
    for (const key of this.suppressedArchived) threadRows.delete(key);

    const nextLoaded: NavigationLoadedRows = {
      threadRows,
      directoryRows: new Map([[DIR_KEY, makeDirectoryRow(this.server)]]),
    };
    const previousRows = this.rows;
    const reconciled = reconcileLoadedNavigationRows(previousRows, nextLoaded);
    this.rows = reconciled;
    this.noteUnloadedChanges();

    if (previousRows && reconciled) {
      this.clockNow += 10;
      // The sidebar draws page entries. A row that no page listed can leave the
      // store and return when a page first lists it, and nothing repaints.
      const before = { ...previousRows, threadRows: new Map([...previousRows.threadRows].filter(([key]) =>
        this.listedKeys.has(key) || reconciled.threadRows.has(key))) };
      this.tripwire.observeLoadedRows(before, reconciled, "page-fold", this.currentBrowseMode);
    }
    this.listedKeys = this.currentlyListedKeys();
    this.assertFrameInvariants();
  }

  private commitLocalRows(nextRows: NavigationLoadedRows | undefined): void {
    const previousRows = this.rows;
    this.rows = nextRows;
    // Intentional user mutations advance the oracle baseline; we reset pending
    // tripwire drops for that intentional edit so genuine user toggles are not
    // misclassified as repaint wiggles, while any subsequent stale-page bounce
    // back IS caught!
    if (previousRows && nextRows) {
      // Advance simulated time past the wiggle window on deliberate operator
      // mutations so two distinct user edits (e.g. unlinking child A then
      // nesting child B) are not conflated with a repaint wiggle, while any
      // subsequent page-fold regression/bounce-back (which advances by 10ms)
      // still fires immediately.
      this.clockNow += 10_001;
    }
    this.recordVisibleFilteredState();
    this.assertFrameInvariants();
  }

  private recordVisibleFilteredState(): void {
    if (!this.options.reactionFilter) return;
    const lensPage = this.controller.getSnapshot().resources.get("lens")?.state.page;
    const lensKeys = new Set((lensPage?.entries ?? []).map(({ row }) => row.id as ThreadId));
    for (const id of THREAD_IDS) {
      const row = this.rows?.threadRows.get(keyFor(id));
      const visible = Boolean(
        row
        && lensKeys.has(id)
        && row.settledAt === undefined
        && row.snoozedUntil === undefined
        && passesNavigationReactionFilter(row.reactions, this.options.reactionFilter),
      );
      const history = this.visibleFilteredHistory.get(id) ?? [];
      if (history[history.length - 1] !== visible) {
        history.push(visible);
        this.visibleFilteredHistory.set(id, history);
      }
    }
  }

  assertFrameInvariants(): void {
    if (this.pendingFailure !== undefined) {
      const error = this.pendingFailure;
      this.pendingFailure = undefined;
      throw error;
    }
    this.recordVisibleFilteredState();
    if (!this.rows) return;
    for (const id of THREAD_IDS) {
      const key = keyFor(id);
      const expected = this.intent.get(id)!;
      const actual = this.rows.threadRows.get(key);
      if (expected.archived) {
        expect(actual, `${id} must stay removed while archived`).toBeUndefined();
        continue;
      }
      if (!actual) continue;

      const hasPendingReaction = this.pendingIpcs.some((ipc) => ipc.kind === "reaction" && ipc.threadId === id);
      if (hasPendingReaction) {
        expect([...(actual.reactions ?? [])].sort(), `${id} reaction set regressed against intent`).toEqual([...expected.reactions].sort());
      } else {
        expect(actual.reactions ?? [], `${id} reactions regressed against intent`).toEqual(expected.reactions);
      }
      expect(actual.pinnedRank, `${id} pinnedRank regressed against intent`).toBe(expected.pinnedRank);
      expect(actual.parentThreadId, `${id} parentThreadId regressed against intent`).toBe(expected.parentThreadId);
      expect(Boolean(actual.subthreadsCollapsed), `${id} subthreadsCollapsed regressed against intent`).toBe(expected.subthreadsCollapsed);
      expect(actual.settledAt, `${id} settledAt regressed against intent`).toBe(expected.settledAt);
      expect(actual.snoozedUntil, `${id} snoozedUntil regressed against intent`).toBe(expected.snoozedUntil);
      expect(actual.inbox.inInbox, `${id} unread state regressed against intent`).toBe(expected.inInbox);
      if (this.changedWhileUnloaded.has(id)) continue;
      expect(actual.nativeSubAgentGroupPresent, `${id} sub-agent group regressed`).toBe(expected.nativeSubAgentCount > 0);
      expect(actual.nativeSubAgentCount, `${id} sub-agent count regressed`).toBe(expected.nativeSubAgentCount);
    }
    expect(this.tripwire.snapshot().total, `unexpected navigation wiggle: ${JSON.stringify(this.tripwire.snapshot())}`).toBe(0);
  }

  private emitEvent(method: AgentEvent["notification"]["method"], params: Record<string, unknown>): void {
    const event = {
      backend: "codex",
      notification: { method, params },
    } as unknown as AgentEvent;
    this.controller.invalidate(undefined, [{ scope: "local" }], event);
  }

  startReactionToggle(threadId: ThreadId, emoji: string): void {
    const target = this.intent.get(threadId)!;
    if (target.archived) return;
    const present = !target.reactions.includes(emoji);
    const nextReactions = present
      ? [...target.reactions, emoji]
      : target.reactions.filter((item) => item !== emoji);
    target.reactions = nextReactions;

    const key = keyFor(threadId);
    const token = this.overlay.beginOptimistic(
      key,
      { field: "reactions", reactions: nextReactions },
      this.controller.snapshotReadSequences(),
    );
    this.pendingIpcs.push({ kind: "reaction", threadId, emoji, present, token });
    const patches = new Map<string, NavigationThreadFieldPatch[]>([[key, [{ field: "reactions", reactions: nextReactions }]]]);
    this.commitLocalRows(patchLoadedThreadFields(this.rows, patches));
  }

  startUnpin(threadId: ThreadId): void {
    const target = this.intent.get(threadId)!;
    if (target.archived || !target.pinnedRank) return;
    target.pinnedRank = undefined;

    const key = keyFor(threadId);
    const token = this.overlay.beginOptimistic(
      key,
      { field: "pin", pinnedRank: undefined },
      this.controller.snapshotReadSequences(),
    );
    this.pendingIpcs.push({ kind: "unpin", threadId, token });
    const patches = new Map<string, NavigationThreadFieldPatch[]>([[key, [{ field: "pin", pinnedRank: undefined }]]]);
    this.commitLocalRows(patchLoadedThreadFields(this.rows, patches));
  }

  pinThread(threadId: ThreadId): void {
    const target = this.intent.get(threadId)!;
    const serverThread = this.server.get(threadId)!;
    if (target.archived || target.settledAt !== undefined) return;
    const hasPendingUnpin = this.pendingIpcs.some((ipc) => ipc.kind === "unpin" && ipc.threadId === threadId);
    if (hasPendingUnpin) return;

    const rank = String(++this.pinRankCounter).padStart(4, "0");
    serverThread.pinnedRank = rank;
    this.revision += 1;
    target.pinnedRank = rank;

    this.emitEvent("thread/pin/added", { threadId, pinnedRank: rank });
    const key = keyFor(threadId);
    this.overlay.recordEventPatch(key, { field: "pin", pinnedRank: rank }, this.controller.snapshotReadSequences());
    const patches = new Map<string, NavigationThreadFieldPatch[]>([[key, [{ field: "pin", pinnedRank: rank }]]]);
    this.commitLocalRows(patchLoadedThreadFields(this.rows, patches));
  }

  startParentChange(threadId: ThreadId, parentThreadId: ThreadId | undefined): void {
    const target = this.intent.get(threadId)!;
    if (target.archived || threadId === parentThreadId) return;
    if (parentThreadId && this.intent.get(parentThreadId)?.archived) return;
    // Avoid cycles in parent-child graph.
    if (parentThreadId && this.intent.get(parentThreadId)?.parentThreadId === threadId) return;
    target.parentThreadId = parentThreadId;

    const key = keyFor(threadId);
    const patch: NavigationThreadFieldPatch = {
      field: "parent",
      parentThreadId,
      parentThreadBackend: parentThreadId ? "codex" : undefined,
      parentThreadInstanceId: undefined,
    };
    const token = this.overlay.beginOptimistic(key, patch, this.controller.snapshotReadSequences());
    this.pendingIpcs.push({ kind: "parent", threadId, parentThreadId, token });
    this.commitLocalRows(patchLoadedThreadFields(this.rows, new Map([[key, [patch]]])));
  }

  startCollapsedToggle(threadId: ThreadId, collapsed: boolean): void {
    const target = this.intent.get(threadId)!;
    if (target.archived) return;
    target.subthreadsCollapsed = collapsed;

    const key = keyFor(threadId);
    const patch: NavigationThreadFieldPatch = { field: "subthreadsCollapsed", collapsed };
    const token = this.overlay.beginOptimistic(key, patch, this.controller.snapshotReadSequences());
    this.pendingIpcs.push({ kind: "collapsed", threadId, collapsed, token });
    this.commitLocalRows(patchLoadedThreadFields(this.rows, new Map([[key, [patch]]])));
  }

  settleOrUnsettle(threadId: ThreadId, settled: boolean): void {
    const target = this.intent.get(threadId)!;
    const serverThread = this.server.get(threadId)!;
    if (target.archived) return;
    const hasPendingUnpin = this.pendingIpcs.some((ipc) => ipc.kind === "unpin" && ipc.threadId === threadId);
    if (hasPendingUnpin) return;

    const settledAt = settled ? ++this.settleClock : undefined;
    serverThread.settledAt = settledAt;
    if (settledAt !== undefined) {
      serverThread.pinnedRank = undefined;
      serverThread.snoozedUntil = undefined;
      serverThread.snoozedAt = undefined;
      serverThread.inInbox = false;
      serverThread.lastSeenUpdatedAt = serverThread.updatedAt;
    }
    this.revision += 1;

    target.settledAt = settledAt;
    const key = keyFor(threadId);
    const patches: NavigationThreadFieldPatch[] = [{ field: "settled", settledAt }];
    if (settledAt !== undefined) {
      target.pinnedRank = undefined;
      target.snoozedUntil = undefined;
      target.inInbox = false;
      patches.push(
        { field: "pin", pinnedRank: undefined },
        { field: "snooze", snoozedUntil: undefined, snoozedAt: undefined },
        { field: "seen", inInbox: false, seenUpdatedAt: serverThread.updatedAt },
      );
    }

    this.emitEvent("thread/settled/updated", { threadId, ...(settledAt !== undefined ? { settledAt } : {}) });
    const reads = this.controller.snapshotReadSequences();
    for (const patch of patches) this.overlay.recordEventPatch(key, patch, reads);
    this.commitLocalRows(patchLoadedThreadFields(this.rows, new Map([[key, patches]])));
  }

  snoozeOrUnsnooze(threadId: ThreadId, snoozed: boolean): void {
    const target = this.intent.get(threadId)!;
    const serverThread = this.server.get(threadId)!;
    if (target.archived) return;

    const snoozedUntil = snoozed ? 999_999 : undefined;
    const snoozedAt = snoozed ? ++this.settleClock : undefined;
    serverThread.snoozedUntil = snoozedUntil;
    serverThread.snoozedAt = snoozedAt;
    if (snoozedUntil !== undefined) serverThread.settledAt = undefined;
    this.revision += 1;

    target.snoozedUntil = snoozedUntil;
    const key = keyFor(threadId);
    const patches: NavigationThreadFieldPatch[] = [{ field: "snooze", snoozedUntil, snoozedAt }];
    if (snoozedUntil !== undefined) {
      target.settledAt = undefined;
      patches.push({ field: "settled", settledAt: undefined });
    }

    this.emitEvent("thread/snooze/updated", {
      threadId,
      ...(snoozedUntil !== undefined ? { snoozedUntil, snoozedAt } : {}),
    });
    const reads = this.controller.snapshotReadSequences();
    for (const patch of patches) this.overlay.recordEventPatch(key, patch, reads);
    this.commitLocalRows(patchLoadedThreadFields(this.rows, new Map([[key, patches]])));
  }

  markSeenOrUnread(threadId: ThreadId, inInbox: boolean): void {
    const target = this.intent.get(threadId)!;
    const serverThread = this.server.get(threadId)!;
    if (target.archived) return;

    const seenUpdatedAt = inInbox ? Math.max(0, serverThread.updatedAt - 1) : serverThread.updatedAt;
    serverThread.inInbox = inInbox;
    serverThread.lastSeenUpdatedAt = seenUpdatedAt;
    this.revision += 1;

    target.inInbox = inInbox;
    const key = keyFor(threadId);
    const patch: NavigationThreadFieldPatch = { field: "seen", inInbox, seenUpdatedAt };
    this.emitEvent("navigation/thread/seen", { threadId, seenUpdatedAt });
    this.overlay.recordEventPatch(key, patch, this.controller.snapshotReadSequences());
    this.commitLocalRows(patchLoadedThreadFields(this.rows, new Map([[key, [patch]]])));
  }

  resolvePendingIpc(index: number): void {
    if (this.pendingIpcs.length === 0) return;
    // Resolve FIFO per (kind, threadId) matching Electron/WebSocket channel order,
    // while still interleaving arbitrarily across different threads/kinds/reads.
    const chosen = this.pendingIpcs[index % this.pendingIpcs.length]!;
    const fifoIndex = this.pendingIpcs.findIndex(
      (candidate) => candidate.kind === chosen.kind && candidate.threadId === chosen.threadId,
    );
    const ipc = this.pendingIpcs.splice(fifoIndex >= 0 ? fifoIndex : 0, 1)[0]!;
    const serverThread = this.server.get(ipc.threadId)!;
    const key = keyFor(ipc.threadId);

    switch (ipc.kind) {
      case "reaction": {
        serverThread.reactions = ipc.present
          ? (serverThread.reactions.includes(ipc.emoji) ? serverThread.reactions : [...serverThread.reactions, ipc.emoji])
          : serverThread.reactions.filter((emoji) => emoji !== ipc.emoji);
        this.revision += 1;
        this.emitEvent("thread/reactions/updated", { threadId: ipc.threadId, reactions: [...serverThread.reactions] });
        let reconciled = [...serverThread.reactions];
        for (const rem of this.pendingIpcs) {
          if (rem.kind !== "reaction" || rem.threadId !== ipc.threadId) continue;
          reconciled = rem.present
            ? (reconciled.includes(rem.emoji) ? reconciled : [...reconciled, rem.emoji])
            : reconciled.filter((emoji) => emoji !== rem.emoji);
        }
        this.intent.get(ipc.threadId)!.reactions = reconciled;
        this.overlay.settleOptimistic(key, { field: "reactions", reactions: reconciled }, this.controller.snapshotReadSequences(), ipc.token);
        this.commitLocalRows(patchLoadedThreadFields(this.rows, new Map([[key, [{ field: "reactions", reactions: reconciled }]]])));
        break;
      }
      case "unpin": {
        serverThread.pinnedRank = undefined;
        this.revision += 1;
        this.emitEvent("thread/pin/removed", { threadId: ipc.threadId });
        const isLatest = this.overlay.settleOptimistic(key, { field: "pin", pinnedRank: undefined }, this.controller.snapshotReadSequences(), ipc.token);
        if (isLatest) {
          this.commitLocalRows(patchLoadedThreadFields(this.rows, new Map([[key, [{ field: "pin", pinnedRank: undefined }]]])));
        }
        break;
      }
      case "parent": {
        serverThread.parentThreadId = ipc.parentThreadId;
        this.revision += 1;
        this.emitEvent(
          ipc.parentThreadId ? "thread/parent/set" : "thread/parent/cleared",
          ipc.parentThreadId
            ? { threadId: ipc.threadId, parentThreadId: ipc.parentThreadId, parentThreadBackend: "codex" }
            : { threadId: ipc.threadId },
        );
        const patch: NavigationThreadFieldPatch = {
          field: "parent",
          parentThreadId: ipc.parentThreadId,
          parentThreadBackend: ipc.parentThreadId ? "codex" : undefined,
          parentThreadInstanceId: undefined,
        };
        const isLatest = this.overlay.settleOptimistic(key, patch, this.controller.snapshotReadSequences(), ipc.token);
        if (isLatest) {
          this.commitLocalRows(patchLoadedThreadFields(this.rows, new Map([[key, [patch]]])));
        }
        break;
      }
      case "collapsed": {
        serverThread.subthreadsCollapsed = ipc.collapsed;
        this.revision += 1;
        this.emitEvent("thread/subthreadsCollapsed/updated", { parentThreadId: ipc.threadId, collapsed: ipc.collapsed });
        const patch: NavigationThreadFieldPatch = { field: "subthreadsCollapsed", collapsed: ipc.collapsed };
        const isLatest = this.overlay.settleOptimistic(key, patch, this.controller.snapshotReadSequences(), ipc.token);
        if (isLatest) {
          this.commitLocalRows(patchLoadedThreadFields(this.rows, new Map([[key, [patch]]])));
        }
        break;
      }
    }
    this.assertFrameInvariants();
  }

  failPendingIpc(index: number): void {
    if (this.pendingIpcs.length === 0) return;
    const chosen = this.pendingIpcs[index % this.pendingIpcs.length]!;
    const fifoIndex = this.pendingIpcs.findIndex(
      (candidate) => candidate.kind === chosen.kind && candidate.threadId === chosen.threadId,
    );
    const ipc = this.pendingIpcs.splice(fifoIndex >= 0 ? fifoIndex : 0, 1)[0]!;
    const key = keyFor(ipc.threadId);
    const serverThread = this.server.get(ipc.threadId)!;
    const intent = this.intent.get(ipc.threadId)!;

    const remainingOfSameField = this.pendingIpcs.filter(
      (candidate) => candidate.kind === ipc.kind && candidate.threadId === ipc.threadId,
    );

    switch (ipc.kind) {
      case "reaction": {
        this.overlay.abortOptimistic(key, "reactions");
        if (remainingOfSameField.length === 0) {
          const next = [...serverThread.reactions];
          intent.reactions = next;
          this.commitLocalRows(patchLoadedThreadFields(this.rows, new Map([[key, [{ field: "reactions", reactions: next }]]])));
        }
        break;
      }
      case "unpin": {
        this.overlay.abortOptimistic(key, "pin");
        if (remainingOfSameField.length === 0) {
          intent.pinnedRank = serverThread.pinnedRank;
          this.commitLocalRows(patchLoadedThreadFields(this.rows, new Map([[key, [{ field: "pin", pinnedRank: serverThread.pinnedRank }]]])));
        }
        break;
      }
      case "parent": {
        this.overlay.abortOptimistic(key, "parent");
        if (remainingOfSameField.length === 0) {
          intent.parentThreadId = serverThread.parentThreadId;
          this.commitLocalRows(
            patchLoadedThreadFields(
              this.rows,
              new Map([[key, [{
                field: "parent",
                parentThreadId: serverThread.parentThreadId,
                parentThreadBackend: serverThread.parentThreadId ? "codex" : undefined,
                parentThreadInstanceId: undefined,
              }]]]),
            ),
          );
        }
        break;
      }
      case "collapsed": {
        this.overlay.abortOptimistic(key, "subthreadsCollapsed");
        if (remainingOfSameField.length === 0) {
          intent.subthreadsCollapsed = serverThread.subthreadsCollapsed;
          this.commitLocalRows(
            patchLoadedThreadFields(
              this.rows,
              new Map([[key, [{ field: "subthreadsCollapsed", collapsed: serverThread.subthreadsCollapsed }]]]),
            ),
          );
        }
        break;
      }
    }
    this.triggerRefresh(false);
    this.assertFrameInvariants();
  }

  updateSubAgents(threadId: ThreadId, count: number): void {
    const serverThread = this.server.get(threadId)!;
    const target = this.intent.get(threadId)!;
    if (target.archived) return;
    serverThread.nativeSubAgentCount = count;
    target.nativeSubAgentCount = count;
    this.revision += 1;
    this.changedSinceRead.add(threadId);
    this.noteUnloadedChanges();
    this.emitEvent("thread/subAgents/updated", { threadId, count });
    if (this.rows?.threadRows.has(keyFor(threadId))) {
      const nextMap = new Map(this.rows.threadRows);
      const existing = nextMap.get(keyFor(threadId))!;
      nextMap.set(keyFor(threadId), {
        ...existing,
        nativeSubAgentGroupPresent: count > 0,
        nativeSubAgentCount: count,
      });
      this.commitLocalRows({ ...this.rows, threadRows: nextMap });
    }
  }

  triggerRefresh(invalidatedOnly: boolean): void {
    void this.controller.refresh(undefined, [{ scope: "local" }], invalidatedOnly);
  }

  async releasePendingRead(index: number): Promise<void> {
    await flushMicrotasks(2);
    if (this.pendingReads.length === 0) return;
    const entry = this.pendingReads.splice(index % this.pendingReads.length, 1)[0]!;
    entry.resolve(entry.page);
    await flushMicrotasks(6);
    this.assertFrameInvariants();
  }

  async drainAllPendingReads(): Promise<void> {
    let guard = 0;
    while (guard < 64) {
      // The last reply opens its batch, and accepting it can start a
      // replacement read. Let both finish before deciding nothing is pending.
      await flushMicrotasks(24);
      if (this.pendingReads.length === 0) break;
      const next = this.pendingReads.shift()!;
      next.resolve(next.page);
      guard += 1;
    }
  }

  async settleAndVerifyEndState(): Promise<void> {
    while (this.pendingIpcs.length > 0) {
      this.resolvePendingIpc(0);
    }
    this.triggerRefresh(false);
    await this.drainAllPendingReads();
    // One extra pass in case refreshAfterPending queued a follow-up read.
    this.triggerRefresh(true);
    await this.drainAllPendingReads();

    this.assertFrameInvariants();
    // Verify eventual consistency against authoritative server DB for all loaded rows.
    for (const id of THREAD_IDS) {
      const serverThread = this.server.get(id)!;
      const row = this.rows?.threadRows.get(keyFor(id));
      if (serverThread.archived || !row) continue;
      expect(row.reactions ?? []).toEqual(serverThread.reactions);
      expect(row.pinnedRank).toBe(serverThread.pinnedRank);
      expect(row.parentThreadId).toBe(serverThread.parentThreadId);
      expect(Boolean(row.subthreadsCollapsed)).toBe(serverThread.subthreadsCollapsed);
      expect(row.settledAt).toBe(serverThread.settledAt);
      expect(row.snoozedUntil).toBe(serverThread.snoozedUntil);
      expect(row.inbox.inInbox).toBe(serverThread.inInbox);
    }
    // Every fence must retire cleanly once all resources have caught up.
    expect(this.overlay.activeFenceCount(), "all optimistic fences must retire after reads settle").toBe(0);
    this.controller.dispose();
  }
}

type Op =
  | { type: "reaction"; threadId: ThreadId; emoji: string }
  | { type: "unpin"; threadId: ThreadId }
  | { type: "pin"; threadId: ThreadId }
  | { type: "parent"; threadId: ThreadId; parentThreadId: ThreadId | undefined }
  | { type: "collapsed"; threadId: ThreadId; collapsed: boolean }
  | { type: "settle"; threadId: ThreadId; settled: boolean }
  | { type: "snooze"; threadId: ThreadId; snoozed: boolean }
  | { type: "seen"; threadId: ThreadId; inInbox: boolean }
  | { type: "subAgents"; threadId: ThreadId; count: number }
  | { type: "switchMode"; mode: "recents" | "attention" | "directories" }
  | { type: "resolveIpc"; index: number }
  | { type: "failIpc"; index: number }
  | { type: "refresh"; invalidatedOnly: boolean }
  | { type: "releaseRead"; index: number };

const threadIdArb = fc.constantFrom<ThreadId>(...THREAD_IDS);
const emojiArb = fc.constantFrom("🚀", "👍", "🔥");

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ type: fc.constant("reaction" as const), threadId: threadIdArb, emoji: emojiArb }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant("unpin" as const), threadId: threadIdArb }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant("pin" as const), threadId: threadIdArb }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant("parent" as const), threadId: threadIdArb, parentThreadId: fc.option(threadIdArb, { nil: undefined }) }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant("collapsed" as const), threadId: threadIdArb, collapsed: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant("settle" as const), threadId: threadIdArb, settled: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant("snooze" as const), threadId: threadIdArb, snoozed: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant("seen" as const), threadId: threadIdArb, inInbox: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant("subAgents" as const), threadId: threadIdArb, count: fc.integer({ min: 0, max: 3 }) }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant("switchMode" as const), mode: fc.constantFrom<"recents" | "attention" | "directories">("recents", "attention", "directories") }) },
  { weight: 4, arbitrary: fc.record({ type: fc.constant("resolveIpc" as const), index: fc.nat(8) }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant("failIpc" as const), index: fc.nat(8) }) },
  { weight: 4, arbitrary: fc.record({ type: fc.constant("refresh" as const), invalidatedOnly: fc.boolean() }) },
  { weight: 6, arbitrary: fc.record({ type: fc.constant("releaseRead" as const), index: fc.nat(8) }) },
);

type RepaintScenario = {
  browseMode: "recents" | "attention" | "directories";
  withReactionFilter: boolean;
  ops: Op[];
};

async function replayRepaintScenario({ browseMode, withReactionFilter, ops }: RepaintScenario): Promise<void> {
  const harness = new InMemoryNavigationRepaintHarness({
    browseMode,
    reactionFilter: withReactionFilter && browseMode !== "directories" ? { include: ["🚀"] } : undefined,
    pinnedThreadsOnTop: true,
    selectedThreadId: "t1",
    includeChildrenResourceFor: "t1",
  });
  await harness.boot();

  for (const op of ops) {
    switch (op.type) {
      case "reaction":
        harness.startReactionToggle(op.threadId, op.emoji);
        break;
      case "unpin":
        harness.startUnpin(op.threadId);
        break;
      case "pin":
        harness.pinThread(op.threadId);
        break;
      case "parent":
        harness.startParentChange(op.threadId, op.parentThreadId);
        break;
      case "collapsed":
        harness.startCollapsedToggle(op.threadId, op.collapsed);
        break;
      case "settle":
        harness.settleOrUnsettle(op.threadId, op.settled);
        break;
      case "snooze":
        harness.snoozeOrUnsnooze(op.threadId, op.snoozed);
        break;
      case "seen":
        harness.markSeenOrUnread(op.threadId, op.inInbox);
        break;
      case "subAgents":
        harness.updateSubAgents(op.threadId, op.count);
        break;
      case "switchMode":
        harness.switchBrowseMode(op.mode);
        break;
      case "resolveIpc":
        harness.resolvePendingIpc(op.index);
        break;
      case "failIpc":
        harness.failPendingIpc(op.index);
        break;
      case "refresh":
        harness.triggerRefresh(op.invalidatedOnly);
        break;
      case "releaseRead":
        await harness.releasePendingRead(op.index);
        break;
    }
  }

  await harness.settleAndVerifyEndState();
}

describe("Navigation repaint stability MBT (Tier A)", () => {
  it("never regresses row fields or triggers wiggles across arbitrary mutation and out-of-order page interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          browseMode: fc.constantFrom<"recents" | "attention" | "directories">("recents", "attention", "directories"),
          withReactionFilter: fc.boolean(),
          ops: fc.array(opArb, { minLength: 8, maxLength: 32 }),
        }),
        replayRepaintScenario,
      ),
      { numRuns: CI_NUM_RUNS },
    );
  });

  it("an unlisted row may leave the row store before a later page lists it", () => replayRepaintScenario({
    browseMode: "directories",
    withReactionFilter: false,
    ops: [
      { type: "refresh", invalidatedOnly: false },
      { type: "switchMode", mode: "attention" },
      { type: "refresh", invalidatedOnly: false },
      { type: "unpin", threadId: "t1" },
      { type: "subAgents", threadId: "t1", count: 0 },
      { type: "collapsed", threadId: "t1", collapsed: false },
      { type: "unpin", threadId: "t1" },
      { type: "reaction", threadId: "t1", emoji: "🚀" },
      { type: "releaseRead", index: 2 },
      { type: "seen", threadId: "t4", inInbox: true },
    ],
  }));

  it("a lens restored from cache may show an unloaded thread's previous sub-agents until its re-read", () => replayRepaintScenario({
    browseMode: "recents",
    withReactionFilter: false,
    ops: [
      { type: "switchMode", mode: "attention" },
      { type: "releaseRead", index: 0 },
      { type: "subAgents", threadId: "t4", count: 0 },
      { type: "snooze", threadId: "t1", snoozed: false },
      { type: "refresh", invalidatedOnly: false },
      { type: "collapsed", threadId: "t1", collapsed: false },
      { type: "settle", threadId: "t1", settled: false },
      { type: "switchMode", mode: "recents" },
      { type: "seen", threadId: "t1", inInbox: false },
      { type: "releaseRead", index: 0 },
      { type: "resolveIpc", index: 0 },
    ],
  }));

  it("pinned counterexample: a sub-agent event between a sibling's reply and the rest of its batch keeps the event's rows", async () => {
    const harness = new InMemoryNavigationRepaintHarness({
      browseMode: "recents",
      pinnedThreadsOnTop: true,
      selectedThreadId: "t1",
      includeChildrenResourceFor: "t1",
    });
    await harness.boot();
    // One read of the refresh has replied; the others are still in flight.
    harness.triggerRefresh(false);
    await flushMicrotasks(4);
    expect(harness.pendingReads.length).toBeGreaterThanOrEqual(2);
    await harness.releasePendingRead(0);
    // The held reply predates this event and must not replace its rows.
    harness.updateSubAgents("t1", 0);
    harness.assertFrameInvariants();
    await harness.settleAndVerifyEndState();
  });

  it("pinned counterexample: refreshAfterPending bumping pendingSequence while stale page is published by sibling resource stays fenced", async () => {
    const harness = new InMemoryNavigationRepaintHarness({
      browseMode: "recents",
      reactionFilter: { include: ["🚀"] },
      pinnedThreadsOnTop: true,
      selectedThreadId: "t1",
    });
    await harness.boot();

    // Start concurrent reads on BOTH `lens` and `selected-context` (both snapshot pre-mutation DB with 🚀).
    harness.triggerRefresh(false);
    await flushMicrotasks(4);
    expect(harness.pendingReads.length).toBeGreaterThanOrEqual(2);

    // User clicks 🚀 on t1 to remove it; IPC commits and invalidates while pre-mutation reads are held.
    harness.startReactionToggle("t1", "🚀");
    harness.resolvePendingIpc(0);
    // Queue refreshAfterPending so the stale `lens` read immediately starts R2 (bumping pendingSequence) on completion.
    harness.triggerRefresh(true);

    // Release the stale `lens` read first: R1 accepts its stale page (acceptedSequence = S) and immediately starts R2 (pendingSequence = S+1).
    const lensIndex = harness.pendingReads.findIndex((read) => read.request.query.kind === "lens" && read.request.query.lens === "recents");
    expect(lensIndex).toBeGreaterThanOrEqual(0);
    await harness.releasePendingRead(lensIndex);

    // Now release the sibling `selected-context` read, forcing controller.publish() while `lens` holds stale page with pendingSequence = S+1 > watermark!
    const exactIndex = harness.pendingReads.findIndex((read) => read.request.query.kind === "exact");
    expect(exactIndex).toBeGreaterThanOrEqual(0);
    await harness.releasePendingRead(exactIndex);

    // t1 must NEVER have resurrected 🚀 or flashed visible -> hidden -> visible -> hidden!
    expect(harness.rows?.threadRows.get(keyFor("t1"))?.reactions).toEqual([]);
    expect(harness.visibleFilteredHistory.get("t1")).toEqual([false]);

    await harness.settleAndVerifyEndState();
  });

  it("pinned counterexample: reaction-filtered lens invalidates when an off-page thread gains the filtered reaction", async () => {
    const harness = new InMemoryNavigationRepaintHarness({
      browseMode: "recents",
      reactionFilter: { include: ["🚀"] },
      pinnedThreadsOnTop: false,
      selectedThreadId: "t1",
    });
    await harness.boot();

    // t4 does not have 🚀, so it is absent from the reaction-filtered `lens` page.
    const lensBefore = harness.controller.getSnapshot().resources.get("lens")?.state.page;
    expect(lensBefore?.entries.some(({ row }) => row.id === "t4")).toBe(false);

    // t4 gains 🚀 on the server and emits `thread/reactions/updated`.
    const serverT4 = harness.server.get("t4")!;
    serverT4.reactions = ["🚀"];
    harness.intent.get("t4")!.reactions = ["🚀"];
    harness.revision += 1;
    harness.controller.invalidate(undefined, [{ scope: "local" }], {
      backend: "codex",
      notification: { method: "thread/reactions/updated", params: { threadId: "t4", reactions: ["🚀"] } },
    } as unknown as AgentEvent);

    // `lens` MUST be marked stale even though t4 was not in the prior lens page's dependencies!
    expect(harness.controller.getSnapshot().resources.get("lens")?.state.stale).toBe(true);

    harness.triggerRefresh(true);
    await harness.drainAllPendingReads();
    const lensAfter = harness.controller.getSnapshot().resources.get("lens")?.state.page;
    expect(lensAfter?.entries.some(({ row }) => row.id === "t4")).toBe(true);
    await harness.settleAndVerifyEndState();
  });

  it("pinned counterexample: multi-resource reaction removal keeps selected-context fenced even after lens drops the row", async () => {
    const harness = new InMemoryNavigationRepaintHarness({
      browseMode: "recents",
      reactionFilter: { include: ["🚀"] },
      pinnedThreadsOnTop: false,
      selectedThreadId: "t1",
    });
    await harness.boot();

    // Start pre-mutation reads for both `lens` and `selected-context`.
    harness.triggerRefresh(false);
    await flushMicrotasks(4);

    // Remove 🚀 from t1 and complete the IPC.
    harness.startReactionToggle("t1", "🚀");
    harness.resolvePendingIpc(0);

    // Release a fresh post-mutation `lens` read (which no longer contains t1!), while the stale `selected-context` read is STILL held.
    harness.triggerRefresh(true);
    await flushMicrotasks(4);
    // Drain lens reads first, keeping the earliest stale exact read last.
    const staleExactIndex = harness.pendingReads.findIndex(
      (read) => read.request.query.kind === "exact" && read.page.entries.some(({ row }) => row.id === "t1" && (row.reactions ?? []).includes("🚀")),
    );
    expect(staleExactIndex).toBeGreaterThanOrEqual(0);
    const [staleExact] = harness.pendingReads.splice(staleExactIndex, 1);

    await harness.drainAllPendingReads();
    // Now deliver the stale `selected-context` page containing t1 with 🚀!
    staleExact!.resolve(staleExact!.page);
    await flushMicrotasks(6);

    expect(harness.rows?.threadRows.get(keyFor("t1"))?.reactions).toEqual([]);
    expect(harness.tripwire.snapshot().total).toBe(0);

    await harness.settleAndVerifyEndState();
  });

  it("pinned counterexample: rapid double-click on subthreadsCollapsed does not bounce back when first IPC reply arrives", async () => {
    const harness = new InMemoryNavigationRepaintHarness({
      browseMode: "recents",
      pinnedThreadsOnTop: true,
      selectedThreadId: "t1",
      includeChildrenResourceFor: "t1",
    });
    await harness.boot();

    // Rapid double-click: collapse (true), then immediately expand (false) before first IPC answers.
    harness.startCollapsedToggle("t1", true);
    harness.startCollapsedToggle("t1", false);
    expect(harness.rows?.threadRows.get(keyFor("t1"))?.subthreadsCollapsed).toBe(false);

    // First IPC resolves with collapsed: true and triggers a refresh; a stale page also lands.
    harness.resolvePendingIpc(0);
    harness.triggerRefresh(false);
    await harness.drainAllPendingReads();
    // Must stay false — never bounce back to true while the second click is still in flight!
    expect(harness.rows?.threadRows.get(keyFor("t1"))?.subthreadsCollapsed).toBe(false);
    expect(harness.tripwire.snapshot().total).toBe(0);

    // Second IPC resolves with collapsed: false.
    harness.resolvePendingIpc(0);
    await harness.settleAndVerifyEndState();
  });

  it("pinned counterexample: reparenting a root thread under a parent in Directories does not drop-restore the row when directory lands before children", async () => {
    const harness = new InMemoryNavigationRepaintHarness({
      browseMode: "directories",
      pinnedThreadsOnTop: true,
      selectedThreadId: "t1",
      includeChildrenResourceFor: "t1",
    });
    await harness.boot();

    // Reparent root thread t4 under t1; IPC commits so t4 moves from `directory:d1` -> `children:t1`.
    harness.startParentChange("t4", "t1");
    harness.resolvePendingIpc(0);
    harness.triggerRefresh(false);
    await flushMicrotasks(4);

    // Release `directory:d1` FIRST (which no longer contains t4) while `children:t1` is still held!
    const dirIndex = harness.pendingReads.findIndex(
      (read) => read.request.query.kind === "directory" && read.request.query.roots === "unpinned",
    );
    expect(dirIndex).toBeGreaterThanOrEqual(0);
    await harness.releasePendingRead(dirIndex);

    // t4 MUST remain present in loaded rows (retained by its active parent move-fence) — zero drop-restore!
    expect(harness.rows?.threadRows.get(keyFor("t4"))?.parentThreadId).toBe("t1");
    expect(harness.tripwire.snapshot().total).toBe(0);

    // Now release `children:t1` (which brings t4 in as a child) and settle.
    await harness.settleAndVerifyEndState();
    expect(harness.tripwire.snapshot().total).toBe(0);
  });

  it("pinned counterexample: switching lenses does not drop-restore shared rows when a secondary resource lands before the new lens page", async () => {
    const harness = new InMemoryNavigationRepaintHarness({
      browseMode: "recents",
      pinnedThreadsOnTop: true,
      selectedThreadId: "t1",
      includeChildrenResourceFor: "t1",
    });
    await harness.boot();

    // Switch from Recents to Attention while t2 is unread (present in both Recents and Attention).
    harness.switchBrowseMode("attention");
    harness.triggerRefresh(false);
    await flushMicrotasks(4);

    // Release a non-lens read (`directory-index` or `selected-context`) BEFORE `lens(attention)` lands.
    const nonLensIndex = harness.pendingReads.findIndex((read) => read.request.query.kind !== "lens");
    expect(nonLensIndex).toBeGreaterThanOrEqual(0);
    await harness.releasePendingRead(nonLensIndex);

    // t2 MUST stay present while `lens(attention)` is still loading — zero drop-restore wiggle!
    expect(harness.rows?.threadRows.has(keyFor("t2"))).toBe(true);
    expect(harness.tripwire.snapshot().total).toBe(0);

    // Drain remaining reads including `lens(attention)` and settle.
    await harness.settleAndVerifyEndState();
    expect(harness.rows?.threadRows.has(keyFor("t2"))).toBe(true);
    expect(harness.tripwire.snapshot().total).toBe(0);
  });

  it("pinned counterexample: unsettling a thread does not drop-restore the row when a stale pre-unsettle lens page lands", async () => {
    const harness = new InMemoryNavigationRepaintHarness({
      browseMode: "recents",
      pinnedThreadsOnTop: true,
      selectedThreadId: "t1",
    });
    await harness.boot();

    // Settle t4, start a refresh that snapshots t4 as settled (omitted from lens), then immediately unsettle t4.
    harness.settleOrUnsettle("t4", true);
    harness.triggerRefresh(false);
    await flushMicrotasks(4);
    harness.settleOrUnsettle("t4", false);

    // Release the stale pre-unsettle lens page that omitted t4!
    const staleLensIndex = harness.pendingReads.findIndex(
      (read) => read.request.query.kind === "lens" && !read.page.entries.some(({ row }) => row.id === "t4"),
    );
    expect(staleLensIndex).toBeGreaterThanOrEqual(0);
    await harness.releasePendingRead(staleLensIndex);

    // t4 MUST remain present (retained by its unsettle fence) — zero drop-restore wiggle!
    expect(harness.rows?.threadRows.has(keyFor("t4"))).toBe(true);
    expect(harness.tripwire.snapshot().total).toBe(0);

    await harness.settleAndVerifyEndState();
    expect(harness.rows?.threadRows.has(keyFor("t4"))).toBe(true);
    expect(harness.tripwire.snapshot().total).toBe(0);
  });

  it("pinned review finding #2: reconcileAcceptedResources retires fences on page.unchanged replies and loadMore-expanded idle resources", () => {
    const overlay = new NavigationOptimisticOverlay();
    const lensRequest: NavigationQueryRequest = {
      protocol: 2,
      consumer: "main-sidebar",
      inventory: "viewer",
      query: { kind: "lens", lens: "recents" },
    };
    const pagedDirRequest: NavigationQueryRequest = {
      protocol: 2,
      consumer: "main-sidebar",
      inventory: "viewer",
      query: { kind: "directory", directoryKey: DIR_KEY, roots: "unpinned" },
    };
    const unchangedPage = { queryKey: "lens" };
    const loadMorePage = { queryKey: "directory" };

    // Record a pin move-fence when `lens` is at sequence 3 and `directory` was
    // previously expanded via `loadMore` (`pendingSequence: 5`, `acceptedSequence: 2`).
    overlay.recordEventPatch(
      keyFor("t1"),
      { field: "pin", pinnedRank: "0001" },
      new Map([
        ["lens", { request: lensRequest, sequence: 3 }],
        ["directory:d1", { request: pagedDirRequest, sequence: 5 }],
      ]),
    );
    expect(overlay.activeFenceCount()).toBe(1);
    expect(overlay.retainedMoveFencedKeys().has(keyFor("t1"))).toBe(true);

    // `lens` receives a `page.unchanged` reply (same page reference, bumped
    // acceptedSequence = 4, so changedResourceIds is empty), while `directory:d1`
    // remains idle after its earlier loadMore (pendingSequence = 5, acceptedSequence = 2).
    const activeResources = new Map([
      ["lens", {
        loading: false,
        restoredFromCache: false,
        state: {
          request: lensRequest,
          page: unchangedPage,
          pendingSequence: 4,
          acceptedSequence: 4,
          stale: false,
        },
      }],
      ["directory:d1", {
        loading: false,
        restoredFromCache: false,
        state: {
          request: pagedDirRequest,
          page: loadMorePage,
          pendingSequence: 5,
          acceptedSequence: 2,
          stale: false,
        },
      }],
    ]);

    overlay.reconcileAcceptedResources(activeResources, new Set(), new Set(["lens", "directory:d1"]));
    expect(overlay.activeFenceCount()).toBe(0);
    expect(overlay.retainedMoveFencedKeys().size).toBe(0);
  });

  it("pinned review finding #4: seen overlay patch preserves lastSeenAt so stale pages do not resurrect woken snooze state", () => {
    const overlay = new NavigationOptimisticOverlay();
    const lensRequest: NavigationQueryRequest = {
      protocol: 2,
      consumer: "main-sidebar",
      inventory: "viewer",
      query: { kind: "lens", lens: "recents" },
    };
    const nowMs = 20_000;
    const snoozedUntil = 15_000; // expired -> woken when lastSeenAt < 15_000
    overlay.recordEventPatch(
      keyFor("t1"),
      { field: "seen", inInbox: false, seenUpdatedAt: 5_000, lastSeenAt: nowMs },
      new Map([["lens", { request: lensRequest, sequence: 2 }]]),
    );

    const staleRow: NavigationPresentedThread = {
      ...makeServerRow(
        {
          id: "t1",
          title: "Woken thread",
          updatedAt: 5_000,
          reactions: [],
          pinnedRank: undefined,
          parentThreadId: undefined,
          subthreadsCollapsed: false,
          settledAt: undefined,
          snoozedUntil,
          snoozedAt: 10_000,
          inInbox: false,
          lastSeenUpdatedAt: 4_000,
          nativeSubAgentCount: 0,
          archived: false,
        },
        new Map(),
      ),
      inbox: { inInbox: false, lastSeenAt: 12_000, lastSeenUpdatedAt: 4_000 },
    };
    expect(isThreadWoken(staleRow, nowMs)).toBe(true);

    const patched = overlay.applyToIncomingRow(
      keyFor("t1"),
      staleRow,
      "lens",
      {
        loading: false,
        restoredFromCache: false,
        state: { request: lensRequest, page: {}, pendingSequence: 2, acceptedSequence: 2, stale: false },
      },
    );
    expect(patched.inbox.inInbox).toBe(false);
    expect(patched.inbox.lastSeenAt).toBeGreaterThanOrEqual(nowMs);
    expect(isThreadWoken(patched, nowMs)).toBe(false);
  });

  it("pinned review finding #1: hasUnreadSeenFence preserves markThreadUnread fence across echoing navigation/thread/seen (including updatedAt === 0)", () => {
    const overlay = new NavigationOptimisticOverlay();
    const lensRequest: NavigationQueryRequest = {
      protocol: 2,
      consumer: "main-sidebar",
      inventory: "viewer",
      query: { kind: "lens", lens: "recents" },
    };
    const reads = new Map([["lens", { request: lensRequest, sequence: 2 }]]);

    // Simulate markThreadUnread on a thread with updatedAt === 0 (seenUpdatedAt = Math.max(0, 0 - 1) = 0).
    overlay.recordEventPatch(keyFor("t1"), { field: "seen", inInbox: true, seenUpdatedAt: 0 }, reads);
    expect(overlay.hasUnreadSeenFence(keyFor("t1"), 0)).toBe(true);
    expect(overlay.hasUnreadSeenFence(keyFor("t1"), 5_000)).toBe(false);

    // Echoing navigation/thread/seen with seenUpdatedAt === 0 preserves inInbox: true
    // instead of overwriting the fence with inInbox: false.
    const marksUnread = overlay.hasUnreadSeenFence(keyFor("t1"), 0);
    overlay.recordEventPatch(
      keyFor("t1"),
      marksUnread
        ? { field: "seen", inInbox: true, seenUpdatedAt: 0 }
        : { field: "seen", inInbox: false, seenUpdatedAt: 0 },
      reads,
    );

    const staleReadRow: NavigationPresentedThread = {
      ...makeServerRow(
        {
          id: "t1",
          title: "Zero timestamp thread",
          updatedAt: 0,
          reactions: [],
          pinnedRank: undefined,
          parentThreadId: undefined,
          subthreadsCollapsed: false,
          settledAt: undefined,
          snoozedUntil: undefined,
          snoozedAt: undefined,
          inInbox: false,
          lastSeenUpdatedAt: 0,
          nativeSubAgentCount: 0,
          archived: false,
        },
        new Map(),
      ),
    };
    const patched = overlay.applyToIncomingRow(
      keyFor("t1"),
      staleReadRow,
      "lens",
      {
        loading: false,
        restoredFromCache: false,
        state: { request: lensRequest, page: {}, pendingSequence: 2, acceptedSequence: 2, stale: false },
      },
    );
    expect(patched.inbox.inInbox).toBe(true);
  });
});
