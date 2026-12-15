import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLayoutEffect } from "react";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  NavigationDirectorySummary,
  NavigationQueryPage,
  NavigationQueryRequest,
  NavigationReactionFilter,
  NavigationSelectedDetailRequest,
  NavigationSelectedDetailResponse,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
type CodexNativeSubAgentSummary = NonNullable<NavigationThreadSummary["codexNativeSubAgents"]>[number];
import { passesNavigationReactionFilter } from "@pwragent/shared/navigation-reaction-filter";
import { isSettledThread } from "../../features/navigation/paged-directory-presentation";
import { isThreadSnoozed } from "@pwragent/shared/contracts/thread-snooze";
import type { DesktopApi } from "../desktop-api";
import { threadSummaryIdentityKey } from "../federated-thread-events";
import { useThreadNavigation, type BrowseMode } from "../useThreadNavigation";
import { Sidebar } from "../../features/navigation/Sidebar";
import { navigationQueryFixture } from "../../test/navigation-query-fixture";
import { navigationWiggleTripwire } from "../navigation-wiggle-tripwire";

type SidebarDomFrame = {
  frameIndex: number;
  source: "commit" | "mutation";
  directoryKeys: string[];
  visibleThreadKeys: string[];
  pinnedThreadKeys: string[];
  unpinnedThreadKeys: string[];
  subagentGroups: Record<string, {
    count: number;
    expanded: boolean;
    workerLabels: string[];
    loading: boolean;
  }>;
  childTrays: Record<string, string[]>;
  reactionsByThread: Record<string, string[]>;
  unreadThreadKeys: string[];
  titlesByThread: Record<string, string>;
};

function captureSidebarDomFrame(
  root: HTMLElement,
  frameIndex: number,
  source: "commit" | "mutation",
): SidebarDomFrame {
  const rowElements = [...root.querySelectorAll<HTMLElement>("[data-thread-key]")];
  const visibleThreadKeys: string[] = [];
  const pinnedThreadKeys: string[] = [];
  const unpinnedThreadKeys: string[] = [];
  const reactionsByThread: Record<string, string[]> = {};
  const unreadThreadKeys: string[] = [];
  const titlesByThread: Record<string, string> = {};

  for (const row of rowElements) {
    const key = row.dataset.threadKey;
    if (!key) continue;
    visibleThreadKeys.push(key);
    if (row.dataset.threadPinState === "pinned") {
      pinnedThreadKeys.push(key);
    } else {
      unpinnedThreadKeys.push(key);
    }
    const reactions = [...row.querySelectorAll<HTMLElement>(".thread-row__chip--reaction")]
      .map((chip) => chip.textContent?.trim() ?? "")
      .filter(Boolean);
    reactionsByThread[key] = reactions;
    if (row.querySelector('[data-thread-status="unread"]')) {
      unreadThreadKeys.push(key);
    }
    const title = row.querySelector<HTMLElement>(".thread-row__title")?.textContent?.trim() ?? "";
    titlesByThread[key] = title;
  }

  const childTrays: Record<string, string[]> = {};
  for (const tray of root.querySelectorAll<HTMLElement>("[data-subthread-tray]")) {
    const parentKey = tray.dataset.subthreadTray;
    if (!parentKey) continue;
    childTrays[parentKey] = [...tray.querySelectorAll<HTMLElement>("[data-thread-key]")]
      .map((child) => child.dataset.threadKey ?? "")
      .filter(Boolean);
  }

  const subagentGroups: SidebarDomFrame["subagentGroups"] = {};
  for (const group of root.querySelectorAll<HTMLElement>("[data-subagents-thread]")) {
    const parentKey = group.dataset.subagentsThread;
    if (!parentKey) continue;
    const toggle = group.querySelector<HTMLButtonElement>(".native-subagents__toggle");
    const countText = group.querySelector<HTMLElement>(".native-subagents__count")?.textContent?.trim() ?? "0";
    const workerLabels = [...group.querySelectorAll<HTMLElement>(".native-subagents__agent-label")]
      .map((el) => el.textContent?.trim() ?? "")
      .filter(Boolean);
    const loading = [...group.querySelectorAll<HTMLElement>(".native-subagents__status-line")]
      .some((el) => (el.textContent ?? "").includes("Loading"));
    subagentGroups[parentKey] = {
      count: Number.parseInt(countText, 10) || 0,
      expanded: toggle?.getAttribute("aria-expanded") === "true",
      workerLabels,
      loading,
    };
  }

  return {
    frameIndex,
    source,
    directoryKeys: [...root.querySelectorAll<HTMLElement>("[data-directory-key]")].map((node) => node.dataset.directoryKey!),
    visibleThreadKeys,
    pinnedThreadKeys,
    unpinnedThreadKeys,
    subagentGroups,
    childTrays,
    reactionsByThread,
    unreadThreadKeys,
    titlesByThread,
  };
}

/** Collapse consecutive identical scalar/serialized values into a transition run. */
function distinctTransitions<T>(frames: readonly SidebarDomFrame[], project: (frame: SidebarDomFrame) => T): T[] {
  const runs: T[] = [];
  for (const frame of frames) {
    const value = project(frame);
    if (runs.length === 0 || JSON.stringify(runs[runs.length - 1]) !== JSON.stringify(value)) {
      runs.push(value);
    }
  }
  return runs;
}

/**
 * Assert a projected value never oscillates (`A -> B -> A` or `A -> B -> A -> B`)
 * across all committed React and DOM mutation frames.
 */
function expectMonotonicTransitions<T>(
  frames: readonly SidebarDomFrame[],
  project: (frame: SidebarDomFrame) => T,
  label: string,
): T[] {
  const runs = distinctTransitions(frames, project);
  const seen = new Set<string>();
  for (const value of runs) {
    const serialized = JSON.stringify(value);
    if (seen.has(serialized)) {
      throw new Error(
        `DOM repaint oscillation detected for ${label}: ${runs.map((item) => JSON.stringify(item)).join(" -> ")}`,
      );
    }
    seen.add(serialized);
  }
  return runs;
}

function makeThread(
  id: string,
  overrides: Partial<NavigationThreadSummary> = {},
): NavigationThreadSummary {
  return {
    id,
    source: "codex",
    title: `Thread ${id}`,
    titleSource: "explicit",
    createdAt: 1_000,
    updatedAt: 2_000,
    threadStatus: "idle",
    linkedDirectories: [{
      id: "dir-repo",
      kind: "local",
      label: "Repo",
      path: "/tmp/repo",
      worktreePath: "/tmp/repo",
    }],
    inbox: { inInbox: false },
    ...overrides,
  };
}

function makeDirectory(key = "directory:/tmp/repo"): NavigationDirectorySummary {
  return {
    key,
    kind: "directory",
    label: "Repo",
    path: "/tmp/repo",
    threadKeys: [],
    needsAttentionCount: 0,
  };
}

type HeldPageRead = {
  id: number;
  request: NavigationQueryRequest;
  pageSnapshot: NavigationQueryPage;
  resolve: () => void;
};

type HeldDetailRead = {
  id: number;
  request: NavigationSelectedDetailRequest;
  responseSnapshot: NavigationSelectedDetailResponse;
  resolve: () => void;
};

type HeldAction = {
  label: string;
  resolve: () => void;
};

function createControllableNavigationHarness(initial: {
  threads: NavigationThreadSummary[];
  directories?: NavigationDirectorySummary[];
  now?: () => number;
}) {
  let threads: NavigationThreadSummary[] = initial.threads.map((thread) => ({ ...thread }));
  const directories: NavigationDirectorySummary[] = (initial.directories ?? [makeDirectory()]).map((dir) => ({ ...dir }));
  const now = initial.now ?? (() => 10_000);
  const listeners = new Set<(event: AgentEvent) => void>();

  let revisionCounter = 1;
  let holdPagePredicate: ((request: NavigationQueryRequest) => boolean) | undefined;
  let holdDetailPredicate: ((request: NavigationSelectedDetailRequest) => boolean) | undefined;
  let holdActions = false;

  const heldPages: HeldPageRead[] = [];
  const heldDetails: HeldDetailRead[] = [];
  const heldActionsQueue: HeldAction[] = [];
  let nextReadId = 1;

  const emitEvent = (event: AgentEvent): void => {
    for (const listener of listeners) {
      listener(event);
    }
  };

  const buildPage = (request: NavigationQueryRequest): NavigationQueryPage => {
    const currentNow = now();
    const filteredPopulation = (() => {
      if (request.query.kind !== "lens") return threads;
      const reactionFilter = request.query.reactions;
      const base = threads.filter((thread) => !isSettledThread(thread) && !isThreadSnoozed(thread, currentNow));
      if (!reactionFilter) return base;
      return base.filter((thread) => passesNavigationReactionFilter(thread.reactions, reactionFilter));
    })();
    const page = navigationQueryFixture(request, { directories, threads: filteredPopulation }, { now: currentNow });
    const rev = `rev-${revisionCounter}`;
    return {
      ...page,
      generation: rev,
      countsRevision: rev,
      entries: page.entries.map((entry) => ({
        ...entry,
        row: { ...entry.row, rowRevision: rev },
      })),
    };
  };

  const buildDetail = (request: NavigationSelectedDetailRequest): NavigationSelectedDetailResponse => {
    const thread = threads.find((candidate) => candidate.source === request.ref.backend && candidate.id === request.ref.threadId);
    const rev = `detail-${revisionCounter}`;
    if (!thread) {
      return {
        protocol: 2,
        ref: request.ref,
        revision: rev,
        readiness: "ready",
        identity: "archived",
      };
    }
    if (request.collection) {
      const name = request.collection.name;
      const values = name === "codexNativeSubAgents" ? (thread.codexNativeSubAgents ?? []) : [];
      return {
        protocol: 2,
        ref: request.ref,
        revision: rev,
        readiness: "ready",
        identity: "present",
        collectionPage: {
          name,
          revision: `${name}-rev-${revisionCounter}`,
          values: { [name]: values },
          complete: true,
        },
      };
    }
    const { codexNativeSubAgents, ...configuration } = thread;
    const workers = codexNativeSubAgents ?? [];
    return {
      protocol: 2,
      ref: request.ref,
      revision: rev,
      readiness: "ready",
      identity: "present",
      thread: configuration,
      collections: [
        {
          name: "codexNativeSubAgents",
          revision: `codexNativeSubAgents-rev-${revisionCounter}`,
          count: workers.length,
        },
      ],
    };
  };

  const waitActionGate = async (label: string): Promise<void> => {
    if (!holdActions) return;
    await new Promise<void>((resolve) => {
      heldActionsQueue.push({ label, resolve });
    });
  };

  const api: DesktopApi = {
    getNavigationQueryPage: async (request) => {
      const snapshot = buildPage(request);
      if (holdPagePredicate?.(request)) {
        const deferred = Promise.withResolvers<void>();
        heldPages.push({
          id: nextReadId++,
          request,
          pageSnapshot: snapshot,
          resolve: () => deferred.resolve(),
        });
        await deferred.promise;
      }
      return snapshot;
    },
    getNavigationSelectedDetail: async (request) => {
      const snapshot = buildDetail(request);
      if (holdDetailPredicate?.(request)) {
        const deferred = Promise.withResolvers<void>();
        heldDetails.push({
          id: nextReadId++,
          request,
          responseSnapshot: snapshot,
          resolve: () => deferred.resolve(),
        });
        await deferred.promise;
      }
      return snapshot;
    },
    releaseNavigationQuery: async () => undefined,
    onAgentEvent: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setThreadReaction: async (params) => {
      await waitActionGate(`reaction:${params.threadId}`);
      revisionCounter += 1;
      const backend = params.backend ?? "codex";
      let nextReactions: string[] = [];
      threads = threads.map((thread) => {
        if (thread.source !== backend || thread.id !== params.threadId) return thread;
        const current = thread.reactions ?? [];
        nextReactions = params.present
          ? [...current.filter((emoji) => emoji !== params.emoji), params.emoji]
          : current.filter((emoji) => emoji !== params.emoji);
        return { ...thread, reactions: nextReactions };
      });
      return { backend, threadId: params.threadId, reactions: nextReactions };
    },
    setThreadPin: async (params) => {
      await waitActionGate(`pin:${params.threadId}`);
      revisionCounter += 1;
      const backend = params.backend ?? "codex";
      const pinnedRank = params.pinned ? `pin-${revisionCounter}` : undefined;
      threads = threads.map((thread) =>
        thread.source === backend && thread.id === params.threadId
          ? { ...thread, pinnedRank }
          : thread,
      );
      return { backend, threadId: params.threadId, pinnedRank };
    },
    setThreadParent: async (params) => {
      await waitActionGate(`parent:${params.threadId}`);
      revisionCounter += 1;
      const backend = params.backend ?? "codex";
      const parentThreadId = params.parentThreadId ?? undefined;
      const parentThreadBackend = params.parentThreadBackend ?? undefined;
      const parentThreadInstanceId = params.parentThreadInstanceId ?? undefined;
      threads = threads.map((thread) =>
        thread.source === backend && thread.id === params.threadId
          ? {
              ...thread,
              parentThreadId,
              parentThreadBackend,
              parentThreadInstanceId,
            }
          : thread,
      );
      return {
        backend,
        threadId: params.threadId,
        parentThreadId,
        parentThreadBackend,
        parentThreadInstanceId,
      };
    },
    setSubthreadsCollapsed: async (params) => {
      await waitActionGate(`collapsed:${params.parentThreadId}`);
      revisionCounter += 1;
      const backend = params.backend ?? "codex";
      threads = threads.map((thread) =>
        thread.source === backend && thread.id === params.parentThreadId
          ? { ...thread, subthreadsCollapsed: params.collapsed }
          : thread,
      );
      return {
        backend,
        parentThreadId: params.parentThreadId,
        collapsed: params.collapsed,
      };
    },
    setThreadSettled: async (params) => {
      await waitActionGate(`settle:${params.threadId}`);
      revisionCounter += 1;
      const backend = params.backend ?? "codex";
      const settledAt = params.settled ? now() : undefined;
      threads = threads.map((thread) =>
        thread.source === backend && thread.id === params.threadId
          ? {
              ...thread,
              settledAt,
              pinnedRank: params.settled ? undefined : thread.pinnedRank,
              snoozedUntil: params.settled ? undefined : thread.snoozedUntil,
              inbox: params.settled ? { ...thread.inbox, inInbox: false } : thread.inbox,
            }
          : thread,
      );
      return {
        backend,
        threadId: params.threadId,
        ...(settledAt !== undefined ? { settledAt } : {}),
      };
    },
    setThreadSnooze: async (params) => {
      await waitActionGate(`snooze:${params.threadId}`);
      revisionCounter += 1;
      const backend = params.backend ?? "codex";
      const snoozedUntil = params.snoozedUntil ?? undefined;
      const snoozedAt = snoozedUntil !== undefined ? now() : undefined;
      threads = threads.map((thread) =>
        thread.source === backend && thread.id === params.threadId
          ? {
              ...thread,
              snoozedUntil,
              snoozedAt,
              settledAt: snoozedUntil !== undefined ? undefined : thread.settledAt,
            }
          : thread,
      );
      return {
        backend,
        threadId: params.threadId,
        ...(snoozedUntil !== undefined ? { snoozedUntil, snoozedAt } : {}),
      };
    },
    markThreadSeen: async (params) => {
      await waitActionGate(`seen:${params.threadId}`);
      revisionCounter += 1;
      threads = threads.map((thread) => {
        if (thread.source !== params.backend || thread.id !== params.threadId) return thread;
        const unread = params.seenUpdatedAt !== undefined && (thread.updatedAt ?? 0) > params.seenUpdatedAt;
        return {
          ...thread,
          inbox: {
            ...thread.inbox,
            inInbox: unread,
            reason: unread ? "updated-since-seen" : undefined,
            lastSeenUpdatedAt: params.seenUpdatedAt,
          },
        };
      });
    },
    archiveThread: async (params) => {
      await waitActionGate(`archive:${params.threadId}`);
      revisionCounter += 1;
      threads = threads
        .filter((thread) => !(thread.source === params.backend && thread.id === params.threadId))
        .map((thread) =>
          thread.parentThreadId === params.threadId && (thread.parentThreadBackend ?? thread.source) === params.backend
            ? { ...thread, parentThreadId: undefined, parentThreadBackend: undefined }
            : thread,
        );
      return {
        backend: params.backend,
        threadId: params.threadId,
        cleanup: [],
        archivedAt: now(),
      };
    },
  };

  return {
    api,
    emitEvent,
    setThreads: (updater: (current: NavigationThreadSummary[]) => NavigationThreadSummary[]) => {
      revisionCounter += 1;
      threads = updater(threads);
    },
    holdPages: (predicate: (request: NavigationQueryRequest) => boolean = () => true) => {
      holdPagePredicate = predicate;
    },
    unholdPages: () => {
      holdPagePredicate = undefined;
    },
    heldPages,
    releasePage: (predicate?: (entry: HeldPageRead) => boolean): boolean => {
      const index = predicate ? heldPages.findIndex(predicate) : 0;
      if (index < 0) return false;
      const [entry] = heldPages.splice(index, 1);
      entry!.resolve();
      return true;
    },
    releaseAllPages: () => {
      while (heldPages.length > 0) {
        heldPages.shift()!.resolve();
      }
    },
    holdDetails: (predicate: (request: NavigationSelectedDetailRequest) => boolean = () => true) => {
      holdDetailPredicate = predicate;
    },
    unholdDetails: () => {
      holdDetailPredicate = undefined;
    },
    heldDetails,
    releaseAllDetails: () => {
      while (heldDetails.length > 0) {
        heldDetails.shift()!.resolve();
      }
    },
    holdActions: () => {
      holdActions = true;
    },
    unholdActions: () => {
      holdActions = false;
    },
    releaseNextAction: (): boolean => {
      const next = heldActionsQueue.shift();
      if (!next) return false;
      next.resolve();
      return true;
    },
    releaseAllActions: () => {
      holdActions = false;
      while (heldActionsQueue.length > 0) {
        heldActionsQueue.shift()!.resolve();
      }
    },
  };
}

function mountObservedSidebar(params: {
  api: DesktopApi;
  initialBrowseMode?: BrowseMode;
  initialReactionFilter?: NavigationReactionFilter;
}) {
  const frames: SidebarDomFrame[] = [];
  let frameIndex = 0;
  let navigationRef: ReturnType<typeof useThreadNavigation> | undefined;
  let containerEl: HTMLElement | null = null;

  const recordFrame = (source: "commit" | "mutation") => {
    if (!containerEl) return;
    frames.push(captureSidebarDomFrame(containerEl, frameIndex++, source));
  };

  const previousPwragent = (window as Window & { pwragent?: DesktopApi }).pwragent;
  (window as Window & { pwragent?: DesktopApi }).pwragent = params.api;

  function Harness() {
    const navigation = useThreadNavigation(params.api);
    navigationRef = navigation;

    useLayoutEffect(() => {
      recordFrame("commit");
    });

    return (
      <Sidebar
        backends={[]}
        browseMode={navigation.browseMode}
        directories={navigation.directories}
        threads={navigation.threads}
        inboxThreads={navigation.inboxThreads}
        pagedNavigation={navigation.pagedNavigation}
        pagesAwaitingRows={navigation.pagesAwaitingRows}
        directoryDisclosure={navigation.directoryDisclosure}
        loading={navigation.loading}
        selectedItemKey={navigation.selectedItemKey}
        reactionFilter={navigation.reactionFilter}
        onBrowseModeChange={navigation.setBrowseMode}
        onReactionFilterChange={navigation.setReactionFilter}
        onSelectThread={navigation.selectThread}
        onSetThreadReaction={navigation.setThreadReaction}
        onSetThreadPin={navigation.setThreadPin}
        onSetThreadParent={navigation.setThreadParent}
        onSetSubthreadsCollapsed={navigation.setSubthreadsCollapsed}
        onSetThreadSettled={navigation.setThreadSettled}
        onSetThreadSnooze={navigation.setThreadSnooze}
        onMarkThreadsSeen={navigation.markThreadsSeen}
        onArchiveThread={navigation.archiveThread}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
      />
    );
  }

  const mounted = render(<Harness />);
  containerEl = mounted.container;
  const observer = new MutationObserver(() => {
    recordFrame("mutation");
  });
  observer.observe(mounted.container, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });

  const resetFrames = () => {
    frames.length = 0;
    frameIndex = 0;
    recordFrame("commit");
    navigationWiggleTripwire.clear();
  };

  const init = async () => {
    if (params.initialBrowseMode && params.initialBrowseMode !== "inbox") {
      act(() => navigationRef!.setBrowseMode(params.initialBrowseMode!));
    }
    if (params.initialReactionFilter) {
      const lens = params.initialBrowseMode === "attention" || params.initialBrowseMode === "recents" || params.initialBrowseMode === "drafts"
        ? params.initialBrowseMode
        : "inbox";
      act(() => navigationRef!.setReactionFilter(lens, params.initialReactionFilter));
    }
    await waitFor(() => expect(navigationRef?.loaded).toBe(true));
    await waitFor(() => expect(navigationRef?.pagesAwaitingRows).toEqual([]));
    await act(async () => {
      await Promise.resolve();
    });
  };

  return {
    mounted,
    frames,
    resetFrames,
    init,
    get nav() {
      return navigationRef!;
    },
    unmount: () => {
      observer?.disconnect();
      mounted.unmount();
      (window as Window & { pwragent?: DesktopApi }).pwragent = previousPwragent;
    },
  };
}

describe("Sidebar DOM repaint stability (Tier B)", () => {
  beforeEach(() => {
    navigationWiggleTripwire.clear();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  });

  afterEach(() => {
    cleanup();
    navigationWiggleTripwire.clear();
    vi.restoreAllMocks();
  });

  it.each(["reaction removal", "turn start"] as const)("keeps an expanded project and its two siblings committed during %s", async (operation) => {
    const parent = makeThread("parent", { title: "Project parent", inbox: { inInbox: true }, subthreadsCollapsed: false });
    const child = (id: string) => makeThread(id, { title: id, parentThreadId: parent.id, parentThreadBackend: "codex", reactions: ["🔥"] });
    const sibling = child("sibling");
    const other = child("other");
    const directory = makeDirectory();
    const harness = createControllableNavigationHarness({ threads: [parent, sibling, other], directories: [directory] });
    const read = harness.api.getNavigationQueryPage!;
    let checking = false;
    const provisionalReads: NavigationQueryRequest["query"]["kind"][] = [];
    harness.api.getNavigationQueryPage = async (request) => {
      const provisional = checking;
      const page = await read(request);
      if (!provisional) return page;
      const kind = request.query.kind;
      if (kind !== "directory-index" && kind !== "children") return page;
      provisionalReads.push(kind);
      const directories = kind === "directory-index" && page.directories?.length ? [
        ...page.directories,
        ...Array.from({ length: 7 }, (_, i) => ({ ...page.directories![0]!, key: `provisional:${i}`, label: `Provisional ${i}` })),
      ] : page.directories;
      return { ...page, coverage: { state: "checking" }, directories, entries: kind === "children" ? [] : page.entries };
    };
    const view = mountObservedSidebar({ api: harness.api, initialBrowseMode: "directories" });
    try {
      await view.init();
      fireEvent.click(await screen.findByText("Repo"));
      await screen.findByText("sibling");
      await screen.findByText("other");
      const parentKey = threadSummaryIdentityKey(parent);
      const children = [threadSummaryIdentityKey(sibling), threadSummaryIdentityKey(other)].sort();
      const membership = (frame: SidebarDomFrame) => ({
        directories: frame.directoryKeys,
        rows: [...frame.visibleThreadKeys].sort(),
        children: [...(frame.childTrays[parentKey] ?? [])].sort(),
        unread: frame.unreadThreadKeys,
      });
      const expected = { directories: [directory.key], rows: [...children, parentKey].sort(), children, unread: [parentKey] };
      await waitFor(() => expect(membership(view.frames.at(-1)!)).toEqual(expected));
      view.resetFrames();

      harness.holdPages((request) => request.query.kind === "directory-index" || request.query.kind === "children");
      let staleRead!: Promise<void>;
      act(() => { staleRead = view.nav.refresh(); });
      await waitFor(() => expect(harness.heldPages.length).toBeGreaterThan(0));
      checking = true;
      await act(async () => {
        if (operation === "reaction removal") {
          await view.nav.setThreadReaction(sibling, "🔥", false);
          harness.emitEvent({ backend: "codex", notification: {
            method: "thread/reactions/updated", params: { threadId: sibling.id, reactions: [] },
          } });
        } else {
          harness.setThreads((threads) => threads.map((thread) => thread.id === sibling.id
            ? { ...thread, threadStatus: "active" } : thread));
          harness.emitEvent({ backend: "codex", notification: { method: "turn/started", params: {
            threadId: sibling.id, turn: { id: "turn" },
          } } });
        }
        harness.unholdPages();
        harness.releaseAllPages();
        await staleRead;
        await view.nav.refresh();
      });
      expect(provisionalReads).toEqual(expect.arrayContaining(["directory-index", "children"]));

      checking = false;
      await act(async () => { await view.nav.refresh(); });
      expect(distinctTransitions(view.frames, membership)).toEqual([expected]);
      const rendered = view.nav.threads.find(({ id }) => id === sibling.id);
      if (operation === "reaction removal") expect(rendered?.reactions ?? []).toEqual([]);
      else expect(rendered?.threadStatus).toBe("active");
      expect(navigationWiggleTripwire.snapshot().total).toBe(0);
    } finally {
      harness.releaseAllPages();
      view.unmount();
    }
  });

  it("emoji-click remove on reaction-filtered lens does not resurrect row when an in-flight/queued page lands", async () => {
    const t1 = makeThread("t1", { title: "Bug fix", reactions: ["🔥"] });
    const t2 = makeThread("t2", { title: "Other", reactions: ["🔥"] });
    const harness = createControllableNavigationHarness({ threads: [t1, t2] });
    const view = mountObservedSidebar({
      api: harness.api,
      initialBrowseMode: "inbox",
      initialReactionFilter: { include: ["🔥"] },
    });
    await view.init();
    await screen.findByText("Bug fix");
    // The open thread stays in a list it stops matching until another is
    // opened (list choreography); open t2 so t1 is free to leave.
    act(() => {
      view.nav.selectThread(view.nav.threads.find((row) => row.id === "t2")!);
    });
    view.resetFrames();

    // Hold the next lens refresh AND hold the setThreadReaction IPC so a stale
    // pre-mutation page is already in flight when the operator clicks the emoji.
    harness.holdPages((request) => request.query.kind === "lens");
    harness.holdActions();

    // Start a background refresh (captures pre-mutation reactions: ["🔥"]).
    let bgRefresh!: Promise<void>;
    act(() => {
      bgRefresh = view.nav.refresh();
    });
    await waitFor(() => expect(harness.heldPages.length).toBeGreaterThan(0));

    // User clicks remove 🔥 reaction on t1 -> row disappears optimistically!
    const liveT1 = view.nav.threads.find((row) => row.id === "t1")!;
    let reactionPromise!: Promise<void>;
    act(() => {
      reactionPromise = view.nav.setThreadReaction(liveT1, "🔥", false);
    });
    await waitFor(() => expect(screen.queryByText("Bug fix")).toBeNull());

    // Now the reaction IPC resolves while the stale pre-mutation page is STILL in flight.
    await act(async () => {
      harness.releaseAllActions();
      await reactionPromise;
    });

    // Now the stale pre-mutation page lands!
    harness.unholdPages();
    await act(async () => {
      harness.releaseAllPages();
      await bgRefresh;
    });

    // Emit the canonical event and refresh to final settled state.
    await act(async () => {
      harness.emitEvent({
        backend: "codex",
        notification: {
          method: "thread/reactions/updated",
          params: { threadId: "t1", reactions: [] },
        },
      });
      await view.nav.refresh();
    });

    const key = threadSummaryIdentityKey(t1);
    const presenceRuns = expectMonotonicTransitions(
      view.frames,
      (frame) => frame.visibleThreadKeys.includes(key),
      "t1 visibility after emoji removal",
    );
    expect(presenceRuns).toEqual([true, false]);
    expect(navigationWiggleTripwire.snapshot().total).toBe(0);
    view.unmount();
  });

  it("unpinning a thread does not bounce back into Pinned when a stale in-flight page lands", async () => {
    const t1 = makeThread("t1", { title: "Pinned thread", pinnedRank: "100" });
    const t2 = makeThread("t2", { title: "Other thread" });
    const harness = createControllableNavigationHarness({ threads: [t1, t2] });
    const view = mountObservedSidebar({ api: harness.api, initialBrowseMode: "inbox" });
    await view.init();
    await screen.findByText("Pinned thread");
    const key = threadSummaryIdentityKey(t1);
    expect(view.frames.at(-1)?.pinnedThreadKeys).toContain(key);
    view.resetFrames();

    // Start an in-flight background refresh capturing t1 as pinned.
    harness.holdPages((request) => request.query.kind === "lens");
    harness.holdActions();
    let bgRefresh!: Promise<void>;
    act(() => {
      bgRefresh = view.nav.refresh();
    });
    await waitFor(() => expect(harness.heldPages.length).toBeGreaterThan(0));

    // User clicks Unpin -> t1 optimistically leaves the Pinned group.
    const liveT1 = view.nav.threads.find((row) => row.id === "t1")!;
    let unpinPromise!: Promise<void>;
    act(() => {
      unpinPromise = view.nav.setThreadPin(liveT1, false);
    });
    await waitFor(() => expect(view.frames.at(-1)?.pinnedThreadKeys).not.toContain(key));

    // Stale pre-unpin page lands BEFORE setThreadPin IPC resolves!
    harness.unholdPages();
    await act(async () => {
      harness.releaseAllPages();
      await bgRefresh;
    });

    // Now unpin IPC resolves and canonical refresh finishes.
    await act(async () => {
      harness.releaseAllActions();
      await unpinPromise;
      await view.nav.refresh();
    });

    const pinnedRuns = expectMonotonicTransitions(
      view.frames,
      (frame) => frame.pinnedThreadKeys.includes(key),
      "t1 pinned state after unpin",
    );
    expect(pinnedRuns).toEqual([true, false]);
    expect(navigationWiggleTripwire.snapshot().total).toBe(0);
    view.unmount();
  });

  it("unlinking a child thread does not bounce back under its old parent when a stale page lands", async () => {
    const parent = makeThread("p1", { title: "Parent" });
    const child = makeThread("c1", { title: "Child", parentThreadId: "p1", parentThreadBackend: "codex" });
    const harness = createControllableNavigationHarness({ threads: [parent, child] });
    const view = mountObservedSidebar({ api: harness.api, initialBrowseMode: "inbox" });
    await view.init();
    await screen.findByText("Child");
    const parentKey = threadSummaryIdentityKey(parent);
    const childKey = threadSummaryIdentityKey(child);
    expect(view.frames.at(-1)?.childTrays[parentKey]).toContain(childKey);
    view.resetFrames();

    harness.holdPages((request) => request.query.kind === "lens" || request.query.kind === "children");
    harness.holdActions();
    let bgRefresh!: Promise<void>;
    act(() => {
      bgRefresh = view.nav.refresh();
    });
    await waitFor(() => expect(harness.heldPages.length).toBeGreaterThan(0));

    // Optimistically detach child from parent.
    const liveChild = view.nav.threads.find((row) => row.id === "c1")!;
    let detachPromise!: Promise<boolean>;
    act(() => {
      detachPromise = view.nav.setThreadParent(liveChild, undefined, undefined);
    });

    // Stale page arrives while setThreadParent IPC is still in flight.
    harness.unholdPages();
    await act(async () => {
      harness.releaseAllPages();
      await bgRefresh;
    });

    await act(async () => {
      harness.releaseAllActions();
      await detachPromise;
      await view.nav.refresh();
    });

    expectMonotonicTransitions(
      view.frames,
      (frame) => (frame.childTrays[parentKey] ?? []).includes(childKey),
      "child presence in parent tray after detach",
    );
    expect(navigationWiggleTripwire.snapshot().total).toBe(0);
    view.unmount();
  });

  it("collapsing a sub-thread tray does not bounce open and re-collapse when a stale page lands", async () => {
    const worker: CodexNativeSubAgentSummary = {
      threadId: "w1",
      title: "Research worker",
      agentNickname: "Researcher",
      threadStatus: "active",
    };
    const parent = makeThread("p1", {
      title: "Parent",
      subthreadsCollapsed: false,
      codexNativeSubAgents: [worker],
    });
    const child = makeThread("c1", { title: "Child", parentThreadId: "p1", parentThreadBackend: "codex" });
    const harness = createControllableNavigationHarness({ threads: [parent, child] });
    const view = mountObservedSidebar({ api: harness.api, initialBrowseMode: "inbox" });
    await view.init();
    await screen.findByText("Sub-agents");
    const parentKey = threadSummaryIdentityKey(parent);
    expect(view.frames.at(-1)?.subagentGroups[parentKey]?.count).toBe(1);
    view.resetFrames();

    harness.holdPages((request) => request.query.kind === "lens");
    harness.holdActions();
    let bgRefresh!: Promise<void>;
    act(() => {
      bgRefresh = view.nav.refresh();
    });
    await waitFor(() => expect(harness.heldPages.length).toBeGreaterThan(0));

    // User collapses the tray -> the child row hides optimistically. The
    // parent's Sub-agents line has its own disclosure and stays.
    const liveParent = view.nav.threads.find((row) => row.id === "p1")!;
    const childKey = threadSummaryIdentityKey(child);
    let collapsePromise!: Promise<void>;
    act(() => {
      collapsePromise = view.nav.setSubthreadsCollapsed(liveParent, true);
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Child" })).toBeNull());

    // Stale pre-collapse page lands while IPC is in flight!
    harness.unholdPages();
    await act(async () => {
      harness.releaseAllPages();
      await bgRefresh;
    });

    await act(async () => {
      harness.releaseAllActions();
      await collapsePromise;
      await view.nav.refresh();
    });

    const trayRuns = expectMonotonicTransitions(
      view.frames,
      (frame) => frame.childTrays[parentKey]?.includes(childKey) === true,
      "Child row visibility after collapse",
    );
    expect(trayRuns).toEqual([true, false]);
    for (const frame of view.frames) {
      expect(frame.subagentGroups[parentKey]?.count).toBe(1);
    }
    expect(navigationWiggleTripwire.snapshot().total).toBe(0);
    view.unmount();
  });

  it("settling a thread does not resurrect the row when an overlapping stale page lands", async () => {
    const t1 = makeThread("t1", { title: "Done work" });
    const t2 = makeThread("t2", { title: "Active work" });
    const harness = createControllableNavigationHarness({ threads: [t1, t2] });
    const view = mountObservedSidebar({ api: harness.api, initialBrowseMode: "inbox" });
    await view.init();
    await screen.findByText("Done work");
    const key = threadSummaryIdentityKey(t1);
    view.resetFrames();

    // Hold a stale lens refresh while settle runs and selected-context refreshes first.
    harness.holdPages((request) => request.query.kind === "lens");
    let bgRefresh!: Promise<void>;
    act(() => {
      bgRefresh = view.nav.refresh();
    });
    await waitFor(() => expect(harness.heldPages.length).toBeGreaterThan(0));

    const liveT1 = view.nav.threads.find((row) => row.id === "t1")!;
    await act(async () => {
      await view.nav.setThreadSettled?.(liveT1, true);
    });

    // Release the stale pre-settle lens page in its own commit, then refresh to canonical settled state.
    harness.unholdPages();
    await act(async () => {
      harness.releaseAllPages();
      await bgRefresh;
    });
    await act(async () => {
      await view.nav.refresh();
    });

    const presenceRuns = expectMonotonicTransitions(
      view.frames,
      (frame) => frame.visibleThreadKeys.includes(key),
      "t1 visibility after settle",
    );
    expect(presenceRuns).toEqual([true, false]);
    expect(navigationWiggleTripwire.snapshot().total).toBe(0);
    view.unmount();
  });

  it("marking an Attention thread seen does not resurrect the unread cookie when a stale page lands", async () => {
    const t1 = makeThread("t1", { title: "Review me", inbox: { inInbox: true }, updatedAt: 5_000 });
    const t2 = makeThread("t2", { title: "Still unread", inbox: { inInbox: true }, updatedAt: 4_000 });
    const harness = createControllableNavigationHarness({ threads: [t1, t2] });
    const view = mountObservedSidebar({ api: harness.api, initialBrowseMode: "attention" });
    await view.init();
    await screen.findByText("Review me");
    const key = threadSummaryIdentityKey(t1);
    expect(view.frames.at(-1)?.unreadThreadKeys).toContain(key);
    view.resetFrames();

    harness.holdPages((request) => request.query.kind === "lens");
    let bgRefresh!: Promise<void>;
    act(() => {
      bgRefresh = view.nav.refresh();
    });
    await waitFor(() => expect(harness.heldPages.length).toBeGreaterThan(0));

    const liveT1 = view.nav.threads.find((row) => row.id === "t1")!;
    await act(async () => {
      await view.nav.markThreadsSeen([liveT1]);
    });
    await waitFor(() => expect(view.frames.at(-1)?.unreadThreadKeys).not.toContain(key));

    // Stale pre-seen page lands in its own commit!
    harness.unholdPages();
    await act(async () => {
      harness.releaseAllPages();
      await bgRefresh;
    });
    await act(async () => {
      await view.nav.refresh();
    });

    const unreadRuns = expectMonotonicTransitions(
      view.frames,
      (frame) => frame.unreadThreadKeys.includes(key),
      "t1 unread cookie after markThreadsSeen",
    );
    expect(unreadRuns).toEqual([true, false]);
    expect(navigationWiggleTripwire.snapshot().total).toBe(0);
    view.unmount();
  });

  it("emoji-click remove on reaction-filtered lens does not resurrect row when a queued/invalidated read dispatches without publishing its bumped sequence", async () => {
    const t1 = makeThread("t1", { title: "Emoji target", reactions: ["🔥"] });
    const t2 = makeThread("t2", { title: "Emoji keeper", reactions: ["🔥"] });
    const harness = createControllableNavigationHarness({ threads: [t1, t2] });
    const view = mountObservedSidebar({
      api: harness.api,
      initialBrowseMode: "inbox",
      initialReactionFilter: { include: ["🔥"] },
    });
    await view.init();
    await screen.findByText("Emoji target");
    const key = threadSummaryIdentityKey(t1);
    // The open thread stays in a list it stops matching until another is
    // opened (list choreography); open t2 so t1 is free to leave.
    act(() => {
      view.nav.selectThread(view.nav.threads.find((row) => row.id === "t2")!);
    });
    view.resetFrames();

    // Hold all reads during the refresh, emit an invalidation BEFORE refresh so
    // the read sees `resource.invalidated === true` inside `acquireReadSlot`
    // and bumps `pendingSequence` on `resource.value` without publishing to React.
    harness.holdPages();
    harness.holdActions();

    let bgRefresh!: Promise<void>;
    act(() => {
      harness.emitEvent({
        backend: "codex",
        notification: { method: "thread/status/changed", params: { threadId: "t2", status: { type: "active" } } },
      });
      bgRefresh = view.nav.refresh();
    });
    await waitFor(() => expect(harness.heldPages.length).toBeGreaterThan(0));

    // User clicks remove 🔥 on t1 -> row disappears optimistically!
    const liveT1 = view.nav.threads.find((row) => row.id === "t1")!;
    let reactionPromise!: Promise<void>;
    act(() => {
      reactionPromise = view.nav.setThreadReaction(liveT1, "🔥", false);
    });
    await waitFor(() => expect(screen.queryByText("Emoji target")).toBeNull());

    // Reaction IPC finishes while the pre-mutation lens page (with the
    // unpublished bumped pendingSequence) is STILL in flight!
    await act(async () => {
      harness.releaseAllActions();
      await reactionPromise;
    });

    // Stale pre-mutation lens page lands in its own commit!
    harness.unholdPages();
    await act(async () => {
      harness.releaseAllPages();
      await bgRefresh;
    });

    await act(async () => {
      harness.emitEvent({
        backend: "codex",
        notification: { method: "thread/reactions/updated", params: { threadId: "t1", reactions: [] } },
      });
      await view.nav.refresh();
    });

    const presenceRuns = expectMonotonicTransitions(
      view.frames,
      (frame) => frame.visibleThreadKeys.includes(key),
      "t1 visibility after invalidated-read + emoji removal",
    );
    expect(presenceRuns).toEqual([true, false]);
    expect(navigationWiggleTripwire.snapshot().total).toBe(0);
    view.unmount();
  });

  it("archiving a parent thread (preserving children) does not bounce the child back under the dead parent when a stale page lands", async () => {
    const parent = makeThread("p1", { title: "Archive me" });
    const child = makeThread("c1", { title: "Surviving child", parentThreadId: "p1", parentThreadBackend: "codex" });
    const harness = createControllableNavigationHarness({ threads: [parent, child] });
    const view = mountObservedSidebar({ api: harness.api, initialBrowseMode: "inbox" });
    await view.init();
    await screen.findByText("Surviving child");
    const parentKey = threadSummaryIdentityKey(parent);
    const childKey = threadSummaryIdentityKey(child);
    view.resetFrames();

    harness.holdPages((request) => request.query.kind === "lens" || request.query.kind === "children");
    harness.holdActions();
    let bgRefresh!: Promise<void>;
    act(() => {
      bgRefresh = view.nav.refresh();
    });
    await waitFor(() => expect(harness.heldPages.length).toBeGreaterThan(0));

    const liveParent = view.nav.threads.find((row) => row.id === "p1")!;
    let archivePromise!: Promise<unknown>;
    act(() => {
      archivePromise = view.nav.archiveThread(liveParent, { includeSubthreads: false });
    });
    await waitFor(() => expect(screen.queryByText("Archive me")).toBeNull());

    // Stale page lands while archive IPC is in flight!
    harness.unholdPages();
    await act(async () => {
      harness.releaseAllPages();
      await bgRefresh;
    });

    await act(async () => {
      harness.releaseAllActions();
      await archivePromise;
      await view.nav.refresh();
    });

    const parentRuns = expectMonotonicTransitions(
      view.frames,
      (frame) => frame.visibleThreadKeys.includes(parentKey),
      "archived parent visibility",
    );
    expect(parentRuns).toEqual([true, false]);
    expect(view.frames.at(-1)?.visibleThreadKeys).toContain(childKey);
    expect(navigationWiggleTripwire.snapshot().total).toBe(0);
    view.unmount();
  });

  it("expanded NativeSubAgentsDisclosure keeps Sub-agents (N) and worker rows stable across thread start and detail collection refresh", async () => {
    const worker1: CodexNativeSubAgentSummary = {
      threadId: "w1",
      title: "Inspect sidebar",
      agentNickname: "Scout",
      threadStatus: "active",
    };
    const worker2: CodexNativeSubAgentSummary = {
      threadId: "w2",
      title: "Run tests",
      agentNickname: "Verifier",
      threadStatus: "active",
    };
    const parent = makeThread("p1", {
      title: "Coordinator",
      codexNativeSubAgents: [worker1],
    });
    const harness = createControllableNavigationHarness({ threads: [parent] });
    const view = mountObservedSidebar({ api: harness.api, initialBrowseMode: "inbox" });
    await view.init();
    await screen.findByText("Sub-agents");
    const parentKey = threadSummaryIdentityKey(parent);

    // Expand NativeSubAgentsDisclosure and wait for worker 1 to appear.
    const toggle = screen.getByRole("button", { name: /Expand 1 native Codex sub-agents for Coordinator/i });
    fireEvent.click(toggle);
    await screen.findByText("Scout");
    view.resetFrames();

    // Hold the collection detail page while a new thread starts and worker 2 spawns.
    harness.holdDetails((request) => Boolean(request.collection));
    harness.setThreads((current) => [
      { ...current[0]!, codexNativeSubAgents: [worker1, worker2] },
      makeThread("new-thread", { title: "Started thread", createdAt: 3_000, updatedAt: 3_000 }),
    ]);

    let navRefresh!: Promise<void>;
    act(() => {
      harness.emitEvent({
        backend: "codex",
        notification: { method: "thread/started", params: { threadId: "new-thread" } },
      });
      harness.emitEvent({
        backend: "codex",
        notification: {
          method: "thread/subAgents/updated",
          params: { threadId: "p1" },
        },
      });
      navRefresh = view.nav.refresh();
    });

    // Wait for detail collection refresh to pause on the held collection page.
    await waitFor(() => expect(harness.heldDetails.length).toBeGreaterThan(0));

    // Release the held detail collection page so worker 2 lands.
    harness.unholdDetails();
    await act(async () => {
      harness.releaseAllDetails();
      await navRefresh;
    });
    await screen.findByText("Verifier");

    // Verify EVERY committed DOM frame kept Sub-agents (N) mounted, expanded,
    // non-loading, and monotonically growing from 1 -> 2 workers!
    for (const frame of view.frames) {
      const group = frame.subagentGroups[parentKey];
      expect(group).toBeDefined();
      expect(group!.expanded).toBe(true);
      expect(group!.loading).toBe(false);
      expect(group!.count).toBeGreaterThanOrEqual(1);
      expect(group!.workerLabels).toContain("Scout");
    }
    const countRuns = expectMonotonicTransitions(
      view.frames,
      (frame) => frame.subagentGroups[parentKey]?.count ?? 0,
      "Sub-agents count badge",
    );
    expect(countRuns).toEqual([1, 2]);
    expect(navigationWiggleTripwire.snapshot().total).toBe(0);
    view.unmount();
  });

  it("rapid double-click on setSubthreadsCollapsed does not bounce tray visibility when first IPC reply arrives", async () => {
    const worker: CodexNativeSubAgentSummary = {
      threadId: "w1",
      title: "Scout worker",
      agentNickname: "Scout",
      threadStatus: "active",
    };
    const parent = makeThread("p1", {
      title: "Rapid parent",
      subthreadsCollapsed: false,
      codexNativeSubAgents: [worker],
    });
    const child = makeThread("c1", {
      title: "Rapid child",
      parentThreadId: "p1",
      parentThreadBackend: "codex",
    });
    const harness = createControllableNavigationHarness({ threads: [parent, child] });
    const view = mountObservedSidebar({ api: harness.api, initialBrowseMode: "inbox" });
    await view.init();
    await screen.findByText("Sub-agents");
    const parentKey = threadSummaryIdentityKey(parent);
    view.resetFrames();

    harness.holdActions();
    const liveParent = view.nav.threads.find((row) => row.id === "p1")!;

    // User clicks collapse (true), then immediately clicks expand (false) before IPC #1 resolves.
    // The fold hides the child row only; the parent's Sub-agents line stays.
    const childKey = threadSummaryIdentityKey(child);
    let collapse1!: Promise<void>;
    let collapse2!: Promise<void>;
    act(() => {
      collapse1 = view.nav.setSubthreadsCollapsed(liveParent, true);
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Rapid child" })).toBeNull());
    expect(screen.queryByText("Sub-agents")).not.toBeNull();

    act(() => {
      collapse2 = view.nav.setSubthreadsCollapsed(liveParent, false);
    });
    await screen.findByRole("button", { name: "Rapid child" });

    // Reset frame window after the deliberate double-click completes; from here
    // onward, intent is expanded (true) and must NEVER bounce back to collapsed!
    view.resetFrames();

    // IPC #1 resolves with collapsed: true and emits the server event while IPC #2 is still in flight!
    await act(async () => {
      expect(harness.releaseNextAction()).toBe(true);
      await collapse1;
    });
    await act(async () => {
      harness.emitEvent({
        backend: "codex",
        notification: {
          method: "thread/subthreadsCollapsed/updated",
          params: { parentThreadId: "p1", collapsed: true },
        },
      });
    });

    // IPC #2 resolves with collapsed: false and refreshes.
    harness.unholdActions();
    await act(async () => {
      expect(harness.releaseNextAction()).toBe(true);
      await collapse2;
      await view.nav.refresh();
    });

    // Every single committed DOM frame after the second click must keep the tray open!
    for (const frame of view.frames) {
      expect(frame.childTrays[parentKey]?.includes(childKey)).toBe(true);
      expect(Boolean(frame.subagentGroups[parentKey])).toBe(true);
    }
    expect(navigationWiggleTripwire.snapshot().total).toBe(0);
    view.unmount();
  });

  it("snoozing a thread does not resurrect the snoozed row when a stale lens page lands", async () => {
    const t1 = makeThread("t1", { title: "Snooze target" });
    const t2 = makeThread("t2", { title: "Active keeper" });
    const harness = createControllableNavigationHarness({ threads: [t1, t2] });
    const view = mountObservedSidebar({ api: harness.api, initialBrowseMode: "inbox" });
    await view.init();
    await screen.findByText("Snooze target");
    view.resetFrames();

    // Start a pre-snooze lens refresh and hold it in flight.
    harness.holdPages((request) => request.query.kind === "lens");
    let bgRefresh!: Promise<void>;
    act(() => {
      bgRefresh = view.nav.refresh();
    });
    await waitFor(() => expect(harness.heldPages.length).toBeGreaterThan(0));

    // Snooze t1 (commits on server, patches rows + fences snooze).
    const liveT1 = view.nav.threads.find((row) => row.id === "t1")!;
    await act(async () => {
      await view.nav.setThreadSnooze?.(liveT1, 999_999);
    });

    // Release the stale pre-snooze lens page!
    harness.unholdPages();
    await act(async () => {
      harness.releaseAllPages();
      await bgRefresh;
    });

    // Final refresh settles membership.
    await act(async () => {
      await view.nav.refresh();
    });

    // Must never trigger a snooze or visibility wiggle!
    expect(navigationWiggleTripwire.snapshot().total).toBe(0);
    expect(view.nav.threads.find((row) => row.id === "t1")?.snoozedUntil ?? 999_999).toBe(999_999);
    view.unmount();
  });

  it("Directories mode unpinning keeps Sub-agents (N) stable and does not oscillate pin state when a stale directory page lands", async () => {
    const worker: CodexNativeSubAgentSummary = {
      threadId: "w1",
      title: "Dir worker",
      agentNickname: "Builder",
      threadStatus: "active",
    };
    const t1 = makeThread("t1", {
      title: "Pinned dir root",
      pinnedRank: "0001",
      codexNativeSubAgents: [worker],
    });
    const t2 = makeThread("t2", { title: "Unpinned dir root" });
    const harness = createControllableNavigationHarness({ threads: [t1, t2] });
    const view = mountObservedSidebar({ api: harness.api, initialBrowseMode: "directories" });
    await view.init();
    // Expand the directory so its pinned/unpinned root threads mount in DirectoriesList.
    const dirHeader = await screen.findByText("Repo");
    fireEvent.click(dirHeader);
    await screen.findByText("Pinned dir root");
    await screen.findByText("Sub-agents");
    const key = threadSummaryIdentityKey(t1);
    view.resetFrames();

    // Hold stale directory pages while unpinning t1.
    harness.holdPages((request) => request.query.kind === "directory");
    harness.holdActions();
    let bgRefresh!: Promise<void>;
    act(() => {
      bgRefresh = view.nav.refresh();
    });
    await waitFor(() => expect(harness.heldPages.length).toBeGreaterThan(0));

    const liveT1 = view.nav.threads.find((row) => row.id === "t1")!;
    let unpinPromise!: Promise<void>;
    act(() => {
      unpinPromise = view.nav.setThreadPin(liveT1, false);
    });

    // Stale pre-unpin directory page lands while unpin IPC is in flight!
    harness.unholdPages();
    await act(async () => {
      harness.releaseAllPages();
      await bgRefresh;
    });

    // Complete unpin IPC and settle with a fresh refresh.
    harness.unholdActions();
    await act(async () => {
      harness.releaseAllActions();
      await unpinPromise;
      await view.nav.refresh();
    });

    // Sub-agents (N) must never drop on any frame, and pin/wiggle tripwire must stay at 0!
    for (const frame of view.frames) {
      if (frame.visibleThreadKeys.includes(key)) {
        expect(frame.subagentGroups[key]?.count).toBe(1);
      }
    }
    expect(navigationWiggleTripwire.snapshot().total).toBe(0);
    view.unmount();
  });

  it("marking a thread unread stays unread when echoing navigation/thread/seen and a stale pre-unread page arrive", async () => {
    const t1 = makeThread("t1", {
      title: "Read thread",
      updatedAt: 5_000,
      inbox: { inInbox: false, lastSeenUpdatedAt: 5_000 },
    });
    const t2 = makeThread("t2", {
      title: "Selected sibling",
      updatedAt: 4_000,
      inbox: { inInbox: false, lastSeenUpdatedAt: 4_000 },
    });
    const harness = createControllableNavigationHarness({ threads: [t1, t2] });
    const view = mountObservedSidebar({ api: harness.api, initialBrowseMode: "inbox" });
    await view.init();
    await screen.findByText("Read thread");
    const key = threadSummaryIdentityKey(t1);
    const liveT2 = view.nav.threads.find((row) => row.id === "t2")!;
    act(() => {
      view.nav.selectThread(liveT2);
    });
    view.resetFrames();

    // Hold a pre-unread lens read (`inInbox: false`) in flight.
    harness.holdPages((request) => request.query.kind === "lens");
    let bgRefresh!: Promise<void>;
    act(() => {
      bgRefresh = view.nav.refresh();
    });
    await waitFor(() => expect(harness.heldPages.length).toBeGreaterThan(0));

    // Mark t1 unread (`seenUpdatedAt = 4_999`), then receive the owner's echoing
    // `navigation/thread/seen` broadcast before the stale pre-unread page lands!
    const liveT1 = view.nav.threads.find((row) => row.id === "t1")!;
    await act(async () => {
      await view.nav.markThreadUnread(liveT1);
    });
    await act(async () => {
      harness.emitEvent({
        backend: "codex",
        notification: {
          method: "navigation/thread/seen",
          params: { threadId: "t1", seenUpdatedAt: 4_999 },
        },
      });
    });

    // Release the stale pre-unread lens page (`inInbox: false`).
    harness.unholdPages();
    await act(async () => {
      harness.releaseAllPages();
      await bgRefresh;
    });
    // Must remain unread immediately after the stale page lands (never reverted to read).
    expect(view.nav.threads.find((row) => row.id === "t1")?.inbox.inInbox).toBe(true);

    // Final refresh settles with post-unread server state (`inInbox: true`).
    await act(async () => {
      await view.nav.refresh();
    });

    const unreadRuns = expectMonotonicTransitions(
      view.frames,
      (frame) => frame.unreadThreadKeys.includes(key),
      "t1 unread cookie after markThreadUnread + navigation/thread/seen echo",
    );
    expect(unreadRuns).toEqual([false, true]);
    expect(navigationWiggleTripwire.snapshot().total).toBe(0);
    view.unmount();
  });

  it("setThreadParent invalidates navigation before settling so a sibling page cannot retire an idle destination tray move-fence", async () => {
    const parent = makeThread("p1", { title: "Target parent", subthreadsCollapsed: false });
    const existingChild = makeThread("c0", {
      title: "Existing child",
      parentThreadId: "p1",
      parentThreadBackend: "codex",
    });
    const movable = makeThread("t2", { title: "Move under p1" });
    const harness = createControllableNavigationHarness({ threads: [parent, existingChild, movable] });
    const view = mountObservedSidebar({ api: harness.api, initialBrowseMode: "directories" });
    await view.init();
    const dirHeader = await screen.findByText("Repo");
    fireEvent.click(dirHeader);
    await screen.findByText("Move under p1");
    await screen.findByText("Existing child");
    view.resetFrames();

    // Reparent t2 under p1; IPC resolves WITHOUT emitting `thread/parent/set` yet.
    const liveMovable = view.nav.threads.find((row) => row.id === "t2")!;
    await act(async () => {
      await view.nav.setThreadParent(liveMovable, "p1", "codex");
    });

    // Refresh ONLY the source `directory` resource while the destination
    // `children:p1` tray has not refreshed yet. Without `invalidateNavigation()`
    // before `settleOptimistic`, `children:p1` stays idle (`!loading && !stale`),
    // causing `reconcileAcceptedResources` to retire its watermark early and
    // drop `t2` from `nav.threads` until `children:p1` later refreshes.
    await act(async () => {
      await view.nav.pagedNavigation.restart("directory:directory:/tmp/repo");
    });

    expect(view.nav.threads.find((row) => row.id === "t2")?.parentThreadId).toBe("p1");

    // Now refresh all resources so `children:p1` picks up `t2` cleanly.
    await act(async () => {
      await view.nav.refresh();
    });

    expect(view.nav.threads.find((row) => row.id === "t2")?.parentThreadId).toBe("p1");
    expect(navigationWiggleTripwire.snapshot().total).toBe(0);
    view.unmount();
  });
});
