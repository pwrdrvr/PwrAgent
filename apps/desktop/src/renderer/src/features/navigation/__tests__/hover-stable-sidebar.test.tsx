import type { NavigationDirectoryView } from "../../../lib/navigation-loaded-rows";
import "@testing-library/jest-dom/vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type {
  NavigationDirectorySummary,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { BrowseMode } from "../../../lib/useThreadNavigation";
import { createNavigationPageState } from "../../../lib/navigation-query-state";
import { FixtureSidebar as Sidebar } from "../../../test/navigation-presentation-fixture";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import { Sidebar as PagedSidebar } from "../Sidebar";

function thread(params: {
  createdAt?: number;
  id: string;
  inbox?: NavigationThreadSummary["inbox"];
  pinnedRank?: string;
  status?: NavigationThreadSummary["threadStatus"];
  title: string;
  updatedAt?: number;
}): NavigationThreadSummary {
  return {
    id: params.id,
    title: params.title,
    titleSource: "explicit",
    source: "codex",
    executionMode: "default",
    createdAt: params.createdAt ?? params.updatedAt ?? 1,
    updatedAt: params.updatedAt ?? 1,
    inbox: params.inbox ?? { inInbox: true, reason: "new-thread" },
    linkedDirectories: [],
    pinnedRank: params.pinnedRank,
    threadStatus: params.status,
  };
}

const alpha = thread({
  createdAt: 2,
  id: "alpha",
  title: "Alpha thread",
  updatedAt: 2,
});
const bravo = thread({
  createdAt: 1,
  id: "bravo",
  title: "Bravo thread",
  updatedAt: 1,
});
const charlie = thread({
  createdAt: 3,
  id: "charlie",
  title: "Charlie thread",
  updatedAt: 3,
});

const directory: NavigationDirectorySummary = {
  key: "directory:/repo",
  kind: "directory",
  label: "Repo",
  path: "/repo",
  threadKeys: ["codex:alpha", "codex:bravo"],
  needsAttentionCount: 0,
  latestUpdatedAt: 2,
};

/** A backend that offers Archive Thread in the row menu. */
const archivingBackend = {
  kind: "codex",
  label: "Codex app server",
  available: true,
  methods: [],
  capabilities: { archiveThread: true },
  executionModes: [],
} as unknown as BackendSummary;

function renderSidebar(params: {
  backends?: BackendSummary[];
  browseMode: BrowseMode;
  directories?: NavigationDirectorySummary[];
  draftThreadKeys?: Record<string, boolean>;
  inboxThreads?: NavigationThreadSummary[];
  onArchiveThread?: (thread: NavigationThreadSummary) => Promise<void>;
  onOpenLaunchpad?: (
    directory: NavigationDirectoryView,
  ) => Promise<void>;
  onReorderThreadPins?: (orderedThreadKeys: string[]) => Promise<void>;
  onSelectThread?: (thread: NavigationThreadSummary) => void;
  onSetThreadPin?: (
    thread: NavigationThreadSummary,
    pinned: boolean,
  ) => Promise<void>;
  onSetSubthreadsCollapsed?: (
    parent: NavigationThreadSummary,
    collapsed: boolean,
  ) => Promise<void>;
  pinnedThreadsOnTop?: boolean;
  recentThreads?: NavigationThreadSummary[];
  selectedItemKey?: string;
  threads: NavigationThreadSummary[];
}) {
  return (
    <Sidebar
      backends={params.backends ?? []}
      browseMode={params.browseMode}
      directories={params.directories ?? []}
      draftThreadKeys={params.draftThreadKeys}
      inboxThreads={params.inboxThreads ?? params.threads}
      loading={false}
      pinnedThreadsOnTop={params.pinnedThreadsOnTop}
      recentThreads={params.recentThreads}
      selectedItemKey={params.selectedItemKey}
      threads={params.threads}
      onBrowseModeChange={() => undefined}
      onArchiveThread={params.onArchiveThread}
      onCreateThread={async () => undefined}
      onOpenLaunchpad={params.onOpenLaunchpad ?? (async () => undefined)}
      onReorderThreadPins={params.onReorderThreadPins}
      onSelectThread={params.onSelectThread ?? (() => undefined)}
      onSetThreadPin={params.onSetThreadPin}
      onSetSubthreadsCollapsed={params.onSetSubthreadsCollapsed}
    />
  );
}

// `listitem` is no longer a synonym for "thread row": the Directories lane's
// "Unpinned" disclosure, "Show more", a row's sub-thread list, and the
// pin-drop boundary are each wrapped in one, so they are valid children of the
// list its rows need as their parent. Without filtering, every ordering
// assertion below picks a control up as an untitled row.
//
// Excluding the known non-rows rather than including `.thread-row-shell` keeps
// what the old unfiltered helper also asserted: that nothing UNEXPECTED is in
// this list. `NativeSubAgentsDisclosure` is a `listitem` too and is reachable
// from these lenses, so an inclusion filter would silently stop covering it —
// and would survive a rename of the wrapper class, where this fails loudly.
const NON_ROW_LIST_ITEM_CLASSES = [
  "directory-row__threads-slot",
  "directory-row__pin-drop-boundary",
];

function threadRows(scope: HTMLElement): HTMLElement[] {
  return within(scope)
    .getAllByRole("listitem")
    .filter((row) =>
      !NON_ROW_LIST_ITEM_CLASSES.some((name) => row.classList.contains(name)),
    );
}

function threadTitles(): string[] {
  const browser = screen.getByRole("region", { name: "Thread browser" });
  return threadRows(browser).map(
    (row) => row.querySelector(".thread-row__title")?.textContent ?? "",
  );
}

function hoverFirstThread(): HTMLElement {
  const firstRow = threadRows(document.body)[0];
  fireEvent.pointerOver(firstRow, { pointerType: "mouse" });
  return firstRow;
}

function leaveThreadBrowser(): void {
  const scrollRegion = document.querySelector(".sidebar__scroll-region");
  if (!(scrollRegion instanceof HTMLElement)) {
    throw new Error("Expected the sidebar scroll region");
  }
  fireEvent.pointerLeave(scrollRegion, { pointerType: "mouse" });
}

/**
 * Choose a context-menu item the way a mouse does: the pointer leaves the
 * rows for the menu, and the closing menu leaves it resting on `restOn`.
 */
async function chooseFromMenuOverRows(
  item: HTMLElement,
  restOn: () => HTMLElement,
): Promise<void> {
  leaveThreadBrowser();
  await act(async () => {
    fireEvent.click(item);
  });
  fireEvent.pointerOver(restOn(), { pointerType: "mouse" });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function threadRow(title: string): HTMLElement {
  const row = screen.getByRole("button", { name: new RegExp(`^${title}`) })
    .closest<HTMLElement>("[data-hover-stable-row]");
  if (!row) {
    throw new Error(`Expected a hover-stable row for ${title}`);
  }
  return row;
}

/**
 * Drag pinned Alpha below pinned Bravo with a pointer that comes to rest on
 * Bravo, the way the browser leaves it after a drop.
 */
async function dropAlphaAfterBravo(): Promise<void> {
  const alphaRow = threadRow("Alpha thread");
  const bravoRow = threadRow("Bravo thread");
  fireEvent.pointerOver(alphaRow, { pointerType: "mouse" });
  vi.spyOn(alphaRow, "getBoundingClientRect").mockReturnValue({
    bottom: 200,
    height: 100,
    left: 0,
    right: 300,
    toJSON: () => ({}),
    top: 100,
    width: 300,
    x: 0,
    y: 100,
  });
  vi.spyOn(bravoRow, "getBoundingClientRect").mockReturnValue({
    bottom: 100,
    height: 100,
    left: 0,
    right: 300,
    toJSON: () => ({}),
    top: 0,
    width: 300,
    x: 0,
    y: 0,
  });
  const elementFromPoint = document.elementFromPoint;
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: () => bravoRow,
  });
  try {
    fireEvent.pointerDown(alphaRow, {
      button: 0,
      clientX: 50,
      clientY: 150,
      pointerId: 41,
    });
    fireEvent.pointerMove(window, {
      buttons: 1,
      clientX: 50,
      clientY: 75,
      pointerId: 41,
    });
    await waitFor(() => {
      expect(bravoRow).toHaveClass("is-drop-target-after");
    });
    await act(async () => {
      fireEvent.pointerUp(window, {
        button: 0,
        clientX: 50,
        clientY: 75,
        pointerId: 41,
      });
    });
  } finally {
    if (elementFromPoint) {
      Object.defineProperty(document, "elementFromPoint", {
        configurable: true,
        value: elementFromPoint,
      });
    } else {
      Reflect.deleteProperty(document, "elementFromPoint");
    }
  }
}

describe("Sidebar hover-stable thread ordering", () => {
  it("keeps an Inbox click aimed at a local row when a remote collision appears", () => {
    const onSelectThread = vi.fn<(thread: NavigationThreadSummary) => void>();
    const initial = [alpha, bravo];
    const view = render(renderSidebar({
      browseMode: "inbox",
      onSelectThread,
      threads: initial,
    }));
    const firstRow = hoverFirstThread();

    const offlineAlpha: NavigationThreadSummary = {
      ...alpha,
      federation: {
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "remote-instance" },
          threadId: alpha.id,
        },
        instanceLabel: "Remote fixture",
        peerStatus: "disconnected",
      },
    };
    const refreshedBravo = { ...bravo, title: "Bravo thread refreshed" };
    const resorted = [refreshedBravo, offlineAlpha];
    view.rerender(renderSidebar({
      browseMode: "inbox",
      onSelectThread,
      threads: resorted,
    }));

    expect(threadTitles()).toEqual([
      "Alpha thread",
      "Bravo thread refreshed",
      "Alpha thread",
    ]);
    expect(firstRow.querySelector(".thread-row")).not.toHaveClass(
      "is-remote-offline",
    );
    fireEvent.click(within(firstRow).getByRole("button", { name: /^Alpha thread/ }));
    expect(onSelectThread).toHaveBeenCalledWith(
      expect.objectContaining({ id: "alpha" }),
      { focusComposer: false },
    );

    leaveThreadBrowser();
    expect(threadTitles()).toEqual([
      "Bravo thread refreshed",
      "Alpha thread",
    ]);
  });

  it("defers a legitimate Attention turn-boundary promotion until hover ends", () => {
    const activeAlpha = { ...alpha, threadStatus: "active" as const };
    const unreadBravo = {
      ...bravo,
      inbox: {
        inInbox: true,
        reason: "updated-since-seen" as const,
        lastSeenUpdatedAt: 0,
      },
    };
    const view = render(renderSidebar({
      browseMode: "attention",
      threads: [activeAlpha, unreadBravo],
    }));
    hoverFirstThread();

    const startedBravo = {
      ...unreadBravo,
      threadStatus: "active" as const,
      updatedAt: 3,
    };
    view.rerender(renderSidebar({
      browseMode: "attention",
      threads: [startedBravo, activeAlpha],
    }));

    expect(threadTitles()).toEqual(["Alpha thread", "Bravo thread"]);
    leaveThreadBrowser();
    expect(threadTitles()).toEqual(["Bravo thread", "Alpha thread"]);
  });

  it("appends newly visible threads until hover ends", () => {
    const view = render(renderSidebar({
      browseMode: "inbox",
      threads: [alpha, bravo],
    }));
    hoverFirstThread();

    view.rerender(renderSidebar({
      browseMode: "inbox",
      threads: [charlie, alpha, bravo],
    }));

    expect(threadTitles()).toEqual([
      "Alpha thread",
      "Bravo thread",
      "Charlie thread",
    ]);
    leaveThreadBrowser();
    expect(threadTitles()).toEqual([
      "Charlie thread",
      "Alpha thread",
      "Bravo thread",
    ]);
  });

  // With pinned threads kept in place, Inbox is a pure sort: a pin changes
  // nothing about a row's position, so it must not release the pointer's order.
  it("updates an inline Inbox pin without releasing deferred ordering", () => {
    const onSetThreadPin = vi.fn(async () => undefined);
    const view = render(renderSidebar({
      browseMode: "inbox",
      pinnedThreadsOnTop: false,
      threads: [alpha, bravo],
      onSetThreadPin,
    }));
    const alphaRow = threadRow("Alpha thread");
    fireEvent.pointerOver(alphaRow, { pointerType: "mouse" });
    view.rerender(renderSidebar({
      browseMode: "inbox",
      pinnedThreadsOnTop: false,
      threads: [bravo, alpha],
      onSetThreadPin,
    }));

    fireEvent.click(
      within(alphaRow).getByRole("button", { name: "Pin thread" }),
    );
    expect(onSetThreadPin).toHaveBeenCalledWith(alpha, true);

    view.rerender(renderSidebar({
      browseMode: "inbox",
      pinnedThreadsOnTop: false,
      threads: [bravo, { ...alpha, pinnedRank: "1024" }],
      onSetThreadPin,
    }));

    expect(threadTitles()).toEqual(["Alpha thread", "Bravo thread"]);
    expect(
      within(threadRow("Alpha thread")).getByRole("button", {
        name: "Unpin thread",
      }),
    ).toBeInTheDocument();
    leaveThreadBrowser();
    expect(threadTitles()).toEqual(["Bravo thread", "Alpha thread"]);
  });

  it("updates a context-menu Inbox unpin without releasing deferred ordering", () => {
    const onSetThreadPin = vi.fn(async () => undefined);
    const pinnedAlpha = { ...alpha, pinnedRank: "1024" };
    const view = render(renderSidebar({
      browseMode: "inbox",
      pinnedThreadsOnTop: false,
      threads: [pinnedAlpha, bravo],
      onSetThreadPin,
    }));
    const alphaRow = threadRow("Alpha thread");
    fireEvent.pointerOver(alphaRow, { pointerType: "mouse" });
    view.rerender(renderSidebar({
      browseMode: "inbox",
      pinnedThreadsOnTop: false,
      threads: [bravo, pinnedAlpha],
      onSetThreadPin,
    }));

    fireEvent.contextMenu(
      within(alphaRow).getByRole("button", { name: /^Alpha thread/ }),
    );
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Pinned" }));
    expect(onSetThreadPin).toHaveBeenCalledWith(pinnedAlpha, false);

    view.rerender(renderSidebar({
      browseMode: "inbox",
      pinnedThreadsOnTop: false,
      threads: [bravo, alpha],
      onSetThreadPin,
    }));

    expect(threadTitles()).toEqual(["Alpha thread", "Bravo thread"]);
    expect(
      within(threadRow("Alpha thread")).getByRole("button", {
        name: "Pin thread",
      }),
    ).toBeInTheDocument();
  });

  it("keeps an archived Attention row marked under the pointer, then removes it without resorting the survivors", () => {
    const activeAlpha = { ...alpha, threadStatus: "active" as const };
    const unreadBravo = {
      ...bravo,
      inbox: {
        inInbox: true,
        reason: "updated-since-seen" as const,
        lastSeenUpdatedAt: 0,
      },
    };
    const unreadCharlie = {
      ...charlie,
      inbox: {
        inInbox: true,
        reason: "updated-since-seen" as const,
        lastSeenUpdatedAt: 0,
      },
    };
    const view = render(renderSidebar({
      browseMode: "attention",
      threads: [activeAlpha, unreadBravo, unreadCharlie],
    }));
    hoverFirstThread();

    view.rerender(renderSidebar({
      browseMode: "attention",
      threads: [unreadCharlie, unreadBravo],
    }));

    // Nothing leaves the list under the pointer: the row stays, marked.
    expect(threadTitles()).toEqual(["Alpha thread", "Bravo thread", "Charlie thread"]);
    expect(document.querySelector("[data-thread-key=\"codex:alpha\"]"))
      .toHaveAttribute("data-list-leaving", "moved");
    leaveThreadBrowser();
    expect(threadTitles()).toEqual(["Bravo thread", "Charlie thread"]);
  });

  it("freezes fields that add or remove subthread rows while hovered", () => {
    const parent = thread({
      id: "parent",
      title: "Parent thread",
      updatedAt: 3,
    });
    const child: NavigationThreadSummary = {
      ...thread({ id: "child", title: "Child thread", updatedAt: 2 }),
      parentThreadId: parent.id,
    };
    const tail = thread({ id: "tail", title: "Tail thread", updatedAt: 1 });
    const onSetSubthreadsCollapsed = vi.fn(async () => undefined);
    const view = render(renderSidebar({
      browseMode: "inbox",
      onSetSubthreadsCollapsed,
      threads: [parent, child, tail],
    }));
    const tailRow = screen.getByRole("button", { name: /^Tail thread/ })
      .closest("[data-hover-stable-row]");
    if (!(tailRow instanceof HTMLElement)) {
      throw new Error("Expected the tail thread row");
    }
    fireEvent.pointerOver(tailRow, { pointerType: "mouse" });

    const latestParent: NavigationThreadSummary = {
      ...parent,
      codexNativeSubAgents: [
        {
          threadId: "native-worker",
          title: "Native worker",
          depth: 1,
          agentNickname: "worker",
          agentRole: "reviewer",
          threadStatus: "active",
        },
      ],
      subthreadsCollapsed: true,
    };
    view.rerender(renderSidebar({
      browseMode: "inbox",
      onSetSubthreadsCollapsed,
      threads: [latestParent, child, tail],
    }));

    expect(screen.getByRole("button", { name: "Child thread" }))
      .toBeInTheDocument();
    expect(screen.getByRole("button", {
      name: "Collapse sub-threads for Parent thread",
    })).toBeInTheDocument();
    expect(screen.queryByText("Sub-agents")).not.toBeInTheDocument();

    leaveThreadBrowser();
    expect(screen.queryByRole("button", { name: "Child thread" }))
      .not.toBeInTheDocument();
    expect(screen.getByRole("button", {
      name: "Expand sub-threads for Parent thread",
    })).toBeInTheDocument();
    // The fold hides child threads only; the new Sub-agents line lands.
    expect(screen.getByText("Sub-agents")).toBeInTheDocument();
  });

  it("keeps the freeze when the pointer crosses a child's sub-agent group", () => {
    const parent = thread({
      id: "parent",
      title: "Parent thread",
      updatedAt: 3,
    });
    const child: NavigationThreadSummary = {
      ...thread({ id: "child", title: "Child thread", updatedAt: 2 }),
      parentThreadId: parent.id,
      codexNativeSubAgents: [
        {
          threadId: "native-worker",
          title: "Native worker",
          depth: 1,
          agentNickname: "worker",
          threadStatus: "idle",
        },
      ],
    };
    const tail = thread({ id: "tail", title: "Tail thread", updatedAt: 1 });
    const view = render(renderSidebar({
      browseMode: "inbox",
      threads: [parent, child, tail],
    }));
    const childRow = threadRow("Child thread");
    fireEvent.pointerOver(childRow, { pointerType: "mouse" });

    view.rerender(renderSidebar({
      browseMode: "inbox",
      threads: [parent, child],
    }));
    expect(threadTitles()).toContain("Tail thread");

    // The child's group is the next thing under the child row, so a pointer
    // travelling down the tray crosses it. It is a hover-stable row itself,
    // or the list would reorder under a pointer mid-traverse.
    const group = document.querySelector(".native-subagents");
    expect(group).not.toBeNull();
    fireEvent.pointerOut(childRow, {
      pointerType: "mouse",
      relatedTarget: group,
    });
    expect(threadTitles()).toContain("Tail thread");

    leaveThreadBrowser();
    expect(threadTitles()).not.toContain("Tail thread");
  });

  it("releases the frozen snapshot for an explicit subthread toggle", async () => {
    const parent = thread({
      id: "parent",
      title: "Parent thread",
      updatedAt: 3,
    });
    const child: NavigationThreadSummary = {
      ...thread({ id: "child", title: "Child thread", updatedAt: 2 }),
      parentThreadId: parent.id,
    };
    const tail = thread({ id: "tail", title: "Tail thread", updatedAt: 1 });
    const onSetSubthreadsCollapsed = vi.fn(async () => undefined);
    const view = render(renderSidebar({
      browseMode: "inbox",
      onSetSubthreadsCollapsed,
      threads: [parent, child, tail],
    }));
    const collapseButton = screen.getByRole("button", {
      name: "Collapse sub-threads for Parent thread",
    });
    fireEvent.pointerOver(collapseButton, { pointerType: "mouse" });
    await act(async () => {
      fireEvent.click(collapseButton);
    });
    expect(onSetSubthreadsCollapsed).toHaveBeenCalledWith(parent, true);

    view.rerender(renderSidebar({
      browseMode: "inbox",
      onSetSubthreadsCollapsed,
      threads: [{ ...parent, subthreadsCollapsed: true }, child, tail],
    }));

    expect(screen.queryByRole("button", { name: "Child thread" }))
      .not.toBeInTheDocument();
    expect(screen.getByRole("button", {
      name: "Expand sub-threads for Parent thread",
    })).toBeInTheDocument();
  });

  it.each([
    { browseMode: "drafts" as const, label: "Drafts" },
    { browseMode: "recents" as const, label: "Recents" },
  ])("defers a $label resort until hover ends", ({ browseMode }) => {
    const draftThreadKeys = {
      "codex:alpha": true,
      "codex:bravo": true,
    };
    const view = render(renderSidebar({
      browseMode,
      draftThreadKeys,
      recentThreads: [alpha, bravo],
      threads: [alpha, bravo],
    }));
    hoverFirstThread();

    view.rerender(renderSidebar({
      browseMode,
      draftThreadKeys,
      recentThreads: [bravo, alpha],
      threads: [bravo, alpha],
    }));

    expect(threadTitles()).toEqual(["Alpha thread", "Bravo thread"]);
    leaveThreadBrowser();
    expect(threadTitles()).toEqual(["Bravo thread", "Alpha thread"]);
  });

  it("applies a user-requested pin immediately while hovered", async () => {
    const onSetThreadPin = vi.fn(async () => undefined);
    const view = render(renderSidebar({
      browseMode: "directories",
      directories: [directory],
      selectedItemKey: "codex:alpha",
      threads: [alpha, bravo],
      onSetThreadPin,
    }));
    const bravoRow = threadRow("Bravo thread");
    fireEvent.pointerOver(bravoRow, { pointerType: "mouse" });
    await act(async () => {
      fireEvent.click(
        within(bravoRow).getByRole("button", { name: "Pin thread" }),
      );
    });
    expect(onSetThreadPin).toHaveBeenCalledWith(bravo, true);

    const pinnedBravo = { ...bravo, pinnedRank: "1024" };
    view.rerender(renderSidebar({
      browseMode: "directories",
      directories: [directory],
      selectedItemKey: "codex:alpha",
      threads: [alpha, pinnedBravo],
      onSetThreadPin,
    }));

    expect(threadTitles()).toEqual(["Bravo thread", "Alpha thread"]);
  });

  it("shows an unpinned selected row with a pin action in a collapsed Unpinned section", async () => {
    const onSetThreadPin = vi.fn(async () => undefined);
    const pinnedAlpha = { ...alpha, pinnedRank: "1024" };
    const pinnedBravo = { ...bravo, pinnedRank: "2048" };
    const collapsedDirectory = {
      ...directory,
      directoryThreadsCollapsed: true,
    };
    const view = render(renderSidebar({
      browseMode: "directories",
      directories: [collapsedDirectory],
      selectedItemKey: "codex:alpha",
      threads: [pinnedAlpha, pinnedBravo],
      onSetThreadPin,
    }));
    const alphaRow = threadRow("Alpha thread");
    fireEvent.pointerOver(alphaRow, { pointerType: "mouse" });
    await act(async () => {
      fireEvent.click(
        within(alphaRow).getByRole("button", { name: "Unpin thread" }),
      );
      // Deliver the owner's updated rows before the pin action settles.
      view.rerender(renderSidebar({
        browseMode: "directories",
        directories: [collapsedDirectory],
        selectedItemKey: "codex:alpha",
        threads: [{ ...alpha, pinnedRank: undefined }, pinnedBravo],
        onSetThreadPin,
      }));
    });
    expect(onSetThreadPin).toHaveBeenCalledWith(pinnedAlpha, false);

    expect(threadTitles()).toEqual(["Bravo thread", "Alpha thread"]);
    const retained = threadRow("Alpha thread");
    expect(within(retained).queryByRole("button", { name: "Unpin thread" })).toBeNull();
    await act(async () => {
      fireEvent.click(within(retained).getByRole("button", { name: "Pin thread" }));
    });
    expect(onSetThreadPin).toHaveBeenLastCalledWith({ ...alpha, pinnedRank: undefined }, true);
  });

  it("applies a pointer drag pin reorder immediately while hovered", async () => {
    let resolveReorder!: () => void;
    const onReorderThreadPins = vi.fn(() => new Promise<void>((resolve) => {
      resolveReorder = resolve;
    }));
    const pinnedAlpha = { ...alpha, pinnedRank: "1024" };
    const pinnedBravo = { ...bravo, pinnedRank: "2048" };
    const view = render(renderSidebar({
      browseMode: "directories",
      directories: [directory],
      selectedItemKey: "codex:alpha",
      threads: [pinnedAlpha, pinnedBravo],
      onReorderThreadPins,
    }));
    await dropAlphaAfterBravo();
    expect(onReorderThreadPins).toHaveBeenCalledWith([
      "codex:bravo",
      "codex:alpha",
    ], { key: "codex:alpha", anchorKey: "codex:bravo", placement: "after" });

    view.rerender(renderSidebar({
      browseMode: "directories",
      directories: [directory],
      selectedItemKey: "codex:alpha",
      threads: [
        { ...pinnedAlpha, pinnedRank: "2048" },
        { ...pinnedBravo, pinnedRank: "1024" },
      ],
      onReorderThreadPins,
    }));

    await act(async () => { resolveReorder(); });
    expect(threadTitles()).toEqual(["Bravo thread", "Alpha thread"]);
  });

  it("shows a dropped pin reorder without the pointer leaving the rows", async () => {
    let resolveReorder!: () => void;
    const onReorderThreadPins = vi.fn(() => new Promise<void>((resolve) => {
      resolveReorder = resolve;
    }));
    const pinnedAlpha = { ...alpha, pinnedRank: "1024" };
    const pinnedBravo = { ...bravo, pinnedRank: "2048" };
    const view = render(renderSidebar({
      browseMode: "directories",
      directories: [directory],
      selectedItemKey: "codex:alpha",
      threads: [pinnedAlpha, pinnedBravo],
      onReorderThreadPins,
    }));
    await dropAlphaAfterBravo();
    expect(onReorderThreadPins).toHaveBeenCalledOnce();
    // The drop clears its indicator under the resting pointer, so the browser
    // reports the pointer entering a row before the reorder has landed.
    fireEvent.pointerOver(threadRow("Bravo thread"), { pointerType: "mouse" });
    // The owner applies the new ranks before the reorder resolves.
    view.rerender(renderSidebar({
      browseMode: "directories",
      directories: [directory],
      selectedItemKey: "codex:alpha",
      threads: [
        { ...pinnedAlpha, pinnedRank: "2048" },
        { ...pinnedBravo, pinnedRank: "1024" },
      ],
      onReorderThreadPins,
    }));
    await act(async () => {
      resolveReorder();
    });
    expect(threadTitles()).toEqual(["Bravo thread", "Alpha thread"]);

    // The operator's result is on screen and the pointer has not moved, so
    // a change from elsewhere must not re-sort the rows under it.
    view.rerender(renderSidebar({
      browseMode: "directories",
      directories: [directory],
      selectedItemKey: "codex:alpha",
      threads: [pinnedAlpha, pinnedBravo],
      onReorderThreadPins,
    }));
    expect(threadTitles()).toEqual(["Bravo thread", "Alpha thread"]);

    leaveThreadBrowser();
    expect(threadTitles()).toEqual(["Alpha thread", "Bravo thread"]);
  });

  it.each([false, true])("renders lazy pins correctly on first arrival when hover re-enters before the page: %s", (reenter) => {
    const { rerender } = render(renderSidebar({ browseMode: "directories", directories: [directory], threads: [] }));
    const summary = screen.getByRole("button", { name: "Repo" });
    fireEvent.pointerOver(summary, { pointerType: "mouse" });
    fireEvent.click(summary);
    expect(summary).toHaveAttribute("aria-expanded", "true");
    // A pointer transition inside the expanded directory can freeze the
    // loading state again before the asynchronous owner response arrives.
    if (reenter) fireEvent.pointerOver(summary, { pointerType: "mouse" });
    // The owner page arrives after the click; the mouse remains on the folder.
    rerender(renderSidebar({ browseMode: "directories", directories: [directory],
      threads: [{ ...alpha, pinnedRank: "1024" }, { ...bravo, pinnedRank: "2048" }] }));
    const list = screen.getByRole("list", { name: "Threads in Repo" });
    expect(list.querySelectorAll('[data-thread-pin-state="pinned"]')).toHaveLength(2);
    expect(within(list).getByRole("button", { name: /Alpha thread/ })).toBeVisible();
  });

  it("shows an agent-created pinned thread arriving under a resting pointer", () => {
    const pinnedAlpha = { ...alpha, pinnedRank: "1024" };
    const pinnedBravo = { ...bravo, pinnedRank: "2048" };
    const collapsedDirectory = {
      ...directory,
      directoryThreadsCollapsed: true,
    };
    const view = render(renderSidebar({
      browseMode: "directories",
      directories: [collapsedDirectory],
      selectedItemKey: "codex:alpha",
      threads: [pinnedAlpha, pinnedBravo],
    }));
    fireEvent.pointerOver(threadRow("Alpha thread"), { pointerType: "mouse" });
    expect(threadTitles()).toEqual(["Alpha thread", "Bravo thread"]);

    // Nothing the operator did creates this row: a handoff, a messaging reply,
    // or a peer made it while the pointer merely rested on the list. The pin
    // appended by creation is what keeps it out of the hidden section.
    view.rerender(renderSidebar({
      browseMode: "directories",
      directories: [{
        ...collapsedDirectory,
        threadKeys: [...collapsedDirectory.threadKeys, "codex:charlie"],
      }],
      selectedItemKey: "codex:alpha",
      threads: [
        pinnedAlpha,
        pinnedBravo,
        { ...charlie, pinnedRank: "3072" },
      ],
    }));

    expect(threadTitles()).toEqual([
      "Alpha thread",
      "Bravo thread",
      "Charlie thread",
    ]);
  });

  it("appends an agent-created pin below the frozen pins, never above them", () => {
    const pinnedAlpha = { ...alpha, pinnedRank: "1024" };
    const pinnedBravo = { ...bravo, pinnedRank: "2048" };
    const view = render(renderSidebar({
      browseMode: "directories",
      directories: [directory],
      selectedItemKey: "codex:alpha",
      threads: [pinnedAlpha, pinnedBravo],
    }));
    fireEvent.pointerOver(threadRow("Bravo thread"), { pointerType: "mouse" });
    expect(threadTitles()).toEqual(["Alpha thread", "Bravo thread"]);

    // A rank that sorts into the middle of the list — a viewer-owned remote
    // pin, say — must still land at the bottom while the pointer rests, or the
    // row under it moves out from under the click.
    view.rerender(renderSidebar({
      browseMode: "directories",
      directories: [{
        ...directory,
        threadKeys: [...directory.threadKeys, "codex:charlie"],
      }],
      selectedItemKey: "codex:alpha",
      threads: [
        pinnedAlpha,
        pinnedBravo,
        { ...charlie, pinnedRank: "1536" },
      ],
    }));

    expect(threadTitles()).toEqual([
      "Alpha thread",
      "Bravo thread",
      "Charlie thread",
    ]);
    leaveThreadBrowser();
    expect(threadTitles()).toEqual([
      "Alpha thread",
      "Charlie thread",
      "Bravo thread",
    ]);
  });

  it("shows a newly created pinned thread while Unpinned is collapsed", async () => {
    const onOpenLaunchpad = vi.fn(async () => undefined);
    const pinnedAlpha = { ...alpha, pinnedRank: "1024" };
    const collapsedDirectory = {
      ...directory,
      directoryThreadsCollapsed: true,
    };
    const view = render(renderSidebar({
      browseMode: "directories",
      directories: [collapsedDirectory],
      selectedItemKey: "codex:alpha",
      threads: [pinnedAlpha, bravo],
      onOpenLaunchpad,
    }));
    const launchpadButton = screen.getByRole("button", {
      name: "Open new thread launchpad for Repo",
    });
    fireEvent.pointerOver(launchpadButton, { pointerType: "mouse" });
    const expandedDirectory = {
      ...collapsedDirectory,
      threadKeys: ["codex:charlie", ...collapsedDirectory.threadKeys],
    };
    await act(async () => {
      fireEvent.click(launchpadButton);
      // Deliver the created thread while the launchpad action is pending.
      view.rerender(renderSidebar({
        browseMode: "directories",
        directories: [expandedDirectory],
        selectedItemKey: "codex:alpha",
        threads: [{ ...charlie, pinnedRank: "512" }, pinnedAlpha, bravo],
        onOpenLaunchpad,
      }));
    });
    expect(onOpenLaunchpad).toHaveBeenCalledWith(expect.objectContaining({ key: collapsedDirectory.key, directoryThreadsCollapsed: true }), undefined);

    expect(threadTitles()).toEqual(["Charlie thread", "Alpha thread"]);
  });
});

describe("Sidebar commands under a resting pointer", () => {
  it("removes a thread archived from its menu without the pointer leaving", async () => {
    const archive = deferred();
    const onArchiveThread = vi.fn(() => archive.promise);
    const view = render(renderSidebar({
      backends: [archivingBackend],
      browseMode: "inbox",
      pinnedThreadsOnTop: false,
      threads: [charlie, alpha, bravo],
      onArchiveThread,
    }));
    const alphaRow = threadRow("Alpha thread");
    fireEvent.pointerOver(alphaRow, { pointerType: "mouse" });
    fireEvent.contextMenu(
      within(alphaRow).getByRole("button", { name: /^Alpha thread/ }),
    );
    await chooseFromMenuOverRows(
      screen.getByRole("menuitem", { name: /Archive Thread/ }),
      () => threadRow("Charlie thread"),
    );
    expect(onArchiveThread).toHaveBeenCalledWith(alpha);

    view.rerender(renderSidebar({
      backends: [archivingBackend],
      browseMode: "inbox",
      pinnedThreadsOnTop: false,
      threads: [charlie, bravo],
      onArchiveThread,
    }));
    await act(async () => {
      archive.resolve();
    });

    expect(threadTitles()).toEqual(["Charlie thread", "Bravo thread"]);
  });

  it("unpins a selection from its menu without the pointer leaving", async () => {
    const pins: Array<ReturnType<typeof deferred>> = [];
    const onSetThreadPin = vi.fn(() => {
      const pin = deferred();
      pins.push(pin);
      return pin.promise;
    });
    const repo = { ...directory, threadKeys: ["codex:alpha", "codex:bravo", "codex:charlie"] };
    const pinnedAlpha = { ...alpha, pinnedRank: "1024" };
    const pinnedBravo = { ...bravo, pinnedRank: "2048" };
    const renderRepo = (threads: NavigationThreadSummary[]) => renderSidebar({
      browseMode: "directories",
      directories: [repo],
      selectedItemKey: "codex:charlie",
      threads,
      onSetThreadPin,
    });
    const view = render(renderRepo([pinnedAlpha, pinnedBravo, charlie]));
    expect(threadTitles()).toEqual(["Alpha thread", "Bravo thread", "Charlie thread"]);
    fireEvent.click(screen.getByRole("button", { name: /^Charlie thread/ }), { metaKey: true });
    fireEvent.pointerOver(threadRow("Alpha thread"), { pointerType: "mouse" });
    fireEvent.click(screen.getByRole("button", { name: /^Alpha thread/ }), { metaKey: true });
    fireEvent.click(screen.getByRole("button", { name: /^Bravo thread/ }), { metaKey: true });
    fireEvent.contextMenu(screen.getByRole("button", { name: /^Bravo thread/ }));
    await chooseFromMenuOverRows(
      screen.getByRole("menuitem", { name: "Unpin 2 Threads" }),
      () => threadRow("Charlie thread"),
    );
    expect(onSetThreadPin).toHaveBeenCalledTimes(2);

    view.rerender(renderRepo([alpha, bravo, charlie]));
    await act(async () => {
      for (const pin of pins) pin.resolve();
    });

    expect(threadTitles()).toEqual(["Charlie thread", "Alpha thread", "Bravo thread"]);
  });

  it("waits for the rows to carry a landed read before freezing a directory unpin", async () => {
    const pinnedRepo = { ...directory, pinnedRank: "1024" };
    const other: NavigationDirectorySummary = {
      ...directory,
      key: "directory:/other",
      label: "Other",
      path: "/other",
      threadKeys: [],
    };
    const unpin = deferred();
    const onSetDirectoryPin = vi.fn(() => unpin.promise);
    // The owner's directory index, as the window last read it. The rows the
    // sidebar renders are built from it one render after it lands.
    const navigation = (directories: NavigationDirectorySummary[], stale: boolean) => {
      const request = { protocol: 2 as const, consumer: "main-sidebar" as const,
        query: { kind: "directory-index" as const }, pageSize: 100 };
      const page = navigationQueryFixture(request, { directories, threads: [] });
      return { resources: new Map([["directory-index", { id: "directory-index", loading: false,
        state: { ...createNavigationPageState(request), page, stale } }]]),
        presentationReady: true, directories: page.directories ?? [], selectedDirectoryKeys: undefined, connected: true,
        invalidate: () => undefined, refresh: async () => undefined, loadMore: async () => undefined,
        rebaseline: async () => undefined, restart: async () => undefined, setVisibleAnchor: () => undefined };
    };
    const sidebar = (params: {
      directories: NavigationDirectorySummary[];
      pagesAwaitingRows?: string[];
      paged: ReturnType<typeof navigation>;
    }) => (
      <PagedSidebar
        backends={[]}
        browseMode="directories"
        directories={params.directories}
        inboxThreads={[]}
        loading={false}
        pagedNavigation={params.paged}
        pagesAwaitingRows={params.pagesAwaitingRows}
        threads={[]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetDirectoryPin={onSetDirectoryPin}
        onReorderDirectoryPins={async () => undefined}
      />
    );
    const pinnedKeys = () => [...document.querySelectorAll<HTMLElement>(
      ".directory-row[data-directory-pinned=\"true\"]",
    )].map((row) => row.dataset.directoryKey);
    const view = render(sidebar({
      directories: [pinnedRepo, other],
      paged: navigation([pinnedRepo, other], false),
    }));
    const repoHeader = screen.getByRole("button", { name: "Repo" });
    fireEvent.pointerOver(repoHeader, { pointerType: "mouse" });
    fireEvent.contextMenu(repoHeader);
    await chooseFromMenuOverRows(
      screen.getByRole("menuitem", { name: "Unpin Directory" }),
      () => screen.getByRole("button", { name: "Other" }),
    );
    expect(onSetDirectoryPin).toHaveBeenCalledWith(expect.objectContaining({ key: pinnedRepo.key }), false);

    // The unpin invalidates the index before it settles. Meanwhile rows
    // rebuilt from an older page show the pin again.
    view.rerender(sidebar({
      directories: [pinnedRepo, other],
      paged: navigation([pinnedRepo, other], true),
    }));
    await act(async () => {
      unpin.resolve();
    });
    // The re-read lands; the rows take it one render later.
    view.rerender(sidebar({
      directories: [pinnedRepo, other],
      pagesAwaitingRows: ["directory-index"],
      paged: navigation([directory, other], false),
    }));
    view.rerender(sidebar({
      directories: [directory, other],
      paged: navigation([directory, other], false),
    }));
    expect(pinnedKeys()).toEqual([]);

    // The result is on screen, so ordinary hover stability resumes.
    view.rerender(sidebar({
      directories: [pinnedRepo, other],
      paged: navigation([pinnedRepo, other], false),
    }));
    expect(pinnedKeys()).toEqual([]);
  });
});
