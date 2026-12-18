import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import type { ComponentProps } from "react";
import { KEEP_AT_TOP_RANK_BOUNDARY } from "@pwragent/shared/thread-pins";
import { type BackendSummary } from "@pwragent/shared/contracts/backend";
import {
  type NavigationQueryPage,
  type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { FixtureSidebar as Sidebar } from "../../../test/navigation-presentation-fixture";
import { RecentsList, describeThreadSectionHeader, readPinnedGroupCounts } from "../RecentsList";
import { AttentionTurnReadouts } from "../AttentionSignals";
import { createNavigationPageState } from "../../../lib/navigation-query-state";
import type { PendingLaunchpadCreation } from "../../../lib/useThreadNavigation";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import type { NavigationWindowResource } from "../../../lib/navigation-window-queries";

const backends: BackendSummary[] = [{
  kind: "codex",
  label: "Codex app server",
  available: true,
  methods: ["thread/start"],
  capabilities: {
    listThreads: true, createThread: true, resumeThread: true, archiveThread: true,
    restoreThread: true, renameThread: true, readThread: true, startTurn: true,
    interruptTurn: true, steerTurn: true, transcriptPagination: true, toolUse: false,
    approvalRequests: false, multiDirectoryThreads: true,
  },
  executionModes: [{ mode: "default", label: "Default Access", available: true, isDefault: true }],
}];

const thread = (
  id: string,
  title: string,
  createdAt: number,
  extra: Partial<NavigationThreadSummary> = {},
): NavigationThreadSummary => ({
  id,
  title,
  titleSource: "explicit",
  source: "codex",
  executionMode: "default",
  createdAt,
  updatedAt: createdAt,
  inbox: { inInbox: false },
  linkedDirectories: [],
  ...extra,
});

const KEPT_RANK = String(KEEP_AT_TOP_RANK_BOUNDARY * 2);

// Newest first, the order the creation-time list renders in.
const releaseManager = thread("release", "Release manager", 6, { pinnedRank: KEPT_RANK });
const rateLimiter = thread("rate", "Rate limiter rewrite", 5, { pinnedRank: "2048" });
const chartTokens = thread("chart", "Dark-mode chart tokens", 4);
const docsMigration = thread("docs", "Docs IA migration", 3, { pinnedRank: "1024" });
const glossary = thread("glossary", "Glossary search index", 2);
const flakyFixture = thread("flaky", "Flaky auth fixture", 1);
const population = [releaseManager, rateLimiter, chartTokens, docsMigration, glossary, flakyFixture];

afterEach(() => cleanup());

function renderRecents(props: Partial<ComponentProps<typeof Sidebar>> = {}) {
  const view = render(
    <Sidebar
      backends={backends}
      browseMode="recents"
      directories={[]}
      loading={false}
      threads={population}
      onBrowseModeChange={() => undefined}
      onCreateThread={async () => undefined}
      onOpenLaunchpad={async () => undefined}
      onSelectThread={() => undefined}
      {...props}
    />,
  );
  return view;
}

function pinnedGroup(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".pinned-group:not(.recents-group)");
}

function groupHeader(): HTMLElement {
  return screen.getByRole("button", { name: /^Pinned \d/ });
}

function titlesIn(container: HTMLElement): string[] {
  return [...container.querySelectorAll(".thread-row-shell .thread-row__title")]
    .map((element) => element.textContent ?? "");
}

function listTitles(): string[] {
  const list = [...document.querySelectorAll<HTMLElement>(".sidebar-list--compact[role='list']")]
    .find((element) => !element.closest(".pinned-group:not(.recents-group)"));
  return list ? titlesIn(list) : [];
}

describe("Pinned group", () => {
  it("renders every pin once, in the group, in the one global pin order", () => {
    renderRecents();

    // Kept pins lead, then ordinary pins by rank: not creation order.
    expect(titlesIn(pinnedGroup()!)).toEqual([
      "Release manager",
      "Docs IA migration",
      "Rate limiter rewrite",
    ]);
    // The list keeps creation order and holds no pin.
    expect(listTitles()).toEqual([
      "Dark-mode chart tokens",
      "Glossary search index",
      "Flaky auth fixture",
    ]);
    for (const title of population.map((entry) => entry.title)) {
      expect(screen.getAllByRole("button", { name: new RegExp(`^${title}`) })).toHaveLength(1);
    }
    expect(groupHeader()).toHaveAccessibleName("Pinned 3, 3 threads");
    expect(groupHeader()).toHaveAttribute("aria-expanded", "true");
  });

  it("gives a jumped-to pin no visiting row, even while the group is closed", () => {
    render(
      <RecentsList
        pinnedResourceId="lens-pins"
        pinnedGroupCollapsed
        threads={population}
        visitingThread={docsMigration}
        visitingLabel="Further down"
        onOpenThreadContextMenu={() => undefined}
        onSelectThread={() => undefined}
      />,
    );

    // The group is where the pin lives; the reveal opens it.
    expect(groupHeader()).toHaveAttribute("aria-expanded", "false");
    expect(document.querySelector(".sidebar-visiting")).toBeNull();
    expect(screen.queryByText("Further down")).toBeNull();
  });

  it("draws the group, not the empty line, when every thread is pinned", () => {
    renderRecents({ threads: [releaseManager, rateLimiter, docsMigration] });

    expect(titlesIn(pinnedGroup()!)).toEqual([
      "Release manager",
      "Docs IA migration",
      "Rate limiter rewrite",
    ]);
    expect(screen.queryByText("No threads yet.")).toBeNull();
  });

  it("drops the lane's top pad only while the group is drawn", () => {
    const view = renderRecents();
    expect(pinnedGroup()!.parentElement).toHaveClass("sidebar-list--pinned-group");
    view.unmount();
    renderRecents({ threads: population.map(({ pinnedRank: _rank, ...rest }) => rest) });
    expect(document.querySelector(".sidebar-list--pinned-group")).toBeNull();
  });

  it("returns an unpinned thread to its creation-time slot without moving its neighbours", () => {
    const view = renderRecents();
    view.rerender(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={[]}
        loading={false}
        threads={population.map((entry) => entry === rateLimiter ? { ...entry, pinnedRank: undefined } : entry)}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    expect(titlesIn(pinnedGroup()!)).toEqual(["Release manager", "Docs IA migration"]);
    expect(listTitles()).toEqual([
      "Rate limiter rewrite",
      "Dark-mode chart tokens",
      "Glossary search index",
      "Flaky auth fixture",
    ]);
  });

  it.each(["recents", "inbox"] as const)("draws no group in %s without pins", (browseMode) => {
    renderRecents({ browseMode, threads: population.map((entry) => ({ ...entry, pinnedRank: undefined })) });
    expect(pinnedGroup()).toBeNull();
    expect(screen.queryByRole("button", { name: /^Pinned \d/ })).not.toBeInTheDocument();
    expect(listTitles()).toEqual(population.map((entry) => entry.title));
  });

  it("gathers Updated's pins the same way, above its last-update list", () => {
    // The owner orders Updated by last update; pins leave that order for the group.
    const byUpdate = [glossary, rateLimiter, flakyFixture, releaseManager, chartTokens, docsMigration];
    renderRecents({ browseMode: "inbox", threads: byUpdate,
      onReorderThreadPins: async () => undefined, onSetThreadPin: async () => undefined });

    expect(titlesIn(pinnedGroup()!)).toEqual([
      "Release manager",
      "Docs IA migration",
      "Rate limiter rewrite",
    ]);
    expect(listTitles()).toEqual([
      "Glossary search index",
      "Flaky auth fixture",
      "Dark-mode chart tokens",
    ]);
    fireEvent.contextMenu(screen.getByRole("button", { name: /^Docs IA migration/ }));
    expect(screen.getByRole("menuitem", { name: /Move Up/ })).toBeInTheDocument();
  });

  it.each(["recents", "inbox"] as const)("keeps %s a pure time sort with pinned threads in place", (browseMode) => {
    renderRecents({ browseMode, pinnedThreadsOnTop: false,
      onReorderThreadPins: async () => undefined, onSetThreadPin: async () => undefined });

    expect(pinnedGroup()).toBeNull();
    expect(screen.queryByRole("button", { name: /^Pinned \d/ })).not.toBeInTheDocument();
    expect(listTitles()).toEqual(population.map((entry) => entry.title));
    // No visible pin order, so no pin-order controls either.
    const docs = screen.getByRole("button", { name: /^Docs IA migration/ });
    expect(docs.closest(".thread-row-shell")).not.toHaveClass("is-draggable");
    fireEvent.contextMenu(docs);
    expect(screen.queryByRole("menuitem", { name: /Move Up/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitemcheckbox", { name: "Keep at Top" })).not.toBeInTheDocument();
  });

  it("toggles from its header and renders closed from the saved state", () => {
    const onSetPinnedGroupCollapsed = vi.fn();
    const view = renderRecents({ onSetPinnedGroupCollapsed });

    fireEvent.click(groupHeader());
    expect(onSetPinnedGroupCollapsed).toHaveBeenCalledWith(true);

    view.rerender(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={[]}
        loading={false}
        pinnedGroupCollapsed
        threads={population}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetPinnedGroupCollapsed={onSetPinnedGroupCollapsed}
      />,
    );
    expect(groupHeader()).toHaveAttribute("aria-expanded", "false");
    expect(titlesIn(pinnedGroup()!)).toEqual([]);
    expect(listTitles()).toEqual([
      "Dark-mode chart tokens",
      "Glossary search index",
      "Flaky auth fixture",
    ]);

    fireEvent.click(groupHeader());
    expect(onSetPinnedGroupCollapsed).toHaveBeenLastCalledWith(false);
  });

  it("keeps both rollups on the collapsed header, grey at zero", () => {
    renderRecents({ pinnedGroupCollapsed: true });
    const header = groupHeader();

    const active = header.querySelector("[data-attention-active-count]");
    const review = header.querySelector("[data-attention-review-count]");
    expect(active).toHaveAttribute("data-attention-active-count", "0");
    expect(active).toHaveAttribute("data-zero", "true");
    expect(review).toHaveAttribute("data-attention-review-count", "0");
    expect(review).toHaveAttribute("data-zero", "true");
    expect(header).toHaveAccessibleName("Pinned 0 0 3, 0 active threads, 0 unread, 3 threads");
  });

  it("counts running and unread work inside the collapsed group only", () => {
    renderRecents({
      pinnedGroupCollapsed: true,
      threads: population.map((entry) =>
        entry === rateLimiter ? { ...entry, threadStatus: "active" as const }
        : entry === docsMigration ? { ...entry, inbox: { inInbox: true, reason: "updated-since-seen" as const } }
        // Work outside the group never reaches its header.
        : entry === chartTokens ? { ...entry, threadStatus: "active" as const, inbox: { inInbox: true, reason: "new-thread" as const } }
        : entry),
    });
    const header = groupHeader();

    expect(header.querySelector("[data-attention-active-count]")).toHaveAttribute("data-attention-active-count", "1");
    expect(header.querySelector("[data-attention-active-count]")).not.toHaveAttribute("data-zero");
    expect(header.querySelector("[data-attention-review-count]")).toHaveAttribute("data-attention-review-count", "1");
    expect(header).toHaveAccessibleName("Pinned 1 1 3, 1 active thread, 1 unread, 3 threads");
  });

  it("opens a closed group to reveal a pinned selection, and only then", () => {
    const onSetPinnedGroupCollapsed = vi.fn();
    const view = renderRecents({
      pinnedGroupCollapsed: true,
      selectedItemKey: "codex:glossary",
      revealSelectedThreadRequest: 1,
      onSetPinnedGroupCollapsed,
    });
    expect(onSetPinnedGroupCollapsed).not.toHaveBeenCalled();

    view.rerender(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={[]}
        loading={false}
        pinnedGroupCollapsed
        revealSelectedThreadRequest={2}
        selectedItemKey="codex:docs"
        threads={population}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetPinnedGroupCollapsed={onSetPinnedGroupCollapsed}
      />,
    );
    expect(onSetPinnedGroupCollapsed).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("opens a closed group when a list row is pinned, so selection follows it", async () => {
    const onSetPinnedGroupCollapsed = vi.fn();
    const onSetThreadPin = vi.fn(async () => undefined);
    renderRecents({ pinnedGroupCollapsed: true, onSetPinnedGroupCollapsed, onSetThreadPin });

    const row = screen.getByRole("button", { name: /^Glossary search index/ });
    fireEvent.click(row.closest(".thread-row-shell")!.querySelector(".thread-row__overflow-button")!);
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Pinned" }));
    });

    expect(onSetThreadPin).toHaveBeenCalledWith(expect.objectContaining({ id: "glossary" }), true);
    expect(onSetPinnedGroupCollapsed).toHaveBeenCalledWith(false);
  });

  it("orders the group with Directories' controls, and the list gets none", async () => {
    const onReorderThreadPins = vi.fn(async () => undefined);
    renderRecents({ onReorderThreadPins, onSetThreadPin: async () => undefined });
    const group = pinnedGroup()!;

    // The Keep at top slot sits above the first ordinary pin.
    // Directories' own slot, hidden until a drag opens it.
    const slot = group.querySelector(".directory-row__keep-top-slot")!;
    expect(slot).toHaveAttribute("aria-label", "Keep thread at top of pinned threads");
    expect(slot).toHaveAttribute("aria-hidden", "true");
    const docsShell = within(group).getByRole("button", { name: /^Docs IA migration/ }).closest(".thread-row-shell")!;
    expect(slot.parentElement?.nextElementSibling?.contains(docsShell)).toBe(true);
    expect(docsShell).toHaveClass("is-draggable");
    expect(docsShell).toHaveAttribute("data-thread-pin-state", "pinned");

    fireEvent.keyDown(within(group).getByRole("button", { name: /^Docs IA migration/ }), {
      key: "ArrowUp", metaKey: true, shiftKey: true,
    });
    expect(onReorderThreadPins).toHaveBeenCalledWith([], { key: "codex:docs", direction: "up" });

    fireEvent.contextMenu(within(group).getByRole("button", { name: /^Docs IA migration/ }), { clientX: 10, clientY: 10 });
    expect(screen.getByRole("menuitem", { name: /Move Up/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Move Down/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitemcheckbox", { name: "Keep at Top" })).toHaveAttribute("aria-checked", "false");
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Keep at Top" }));
    });
    expect(onReorderThreadPins).toHaveBeenLastCalledWith([], { key: "codex:docs", keepAtTop: true });
    // A check item toggles in place.
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    const listShell = screen.getByRole("button", { name: /^Glossary search index/ }).closest(".thread-row-shell")!;
    expect(listShell).not.toHaveClass("is-draggable");
    expect(listShell).not.toHaveAttribute("data-thread-pin-state");
    fireEvent.contextMenu(screen.getByRole("button", { name: /^Glossary search index/ }), { clientX: 10, clientY: 10 });
    expect(screen.queryByRole("menuitem", { name: /Move Up/ })).not.toBeInTheDocument();
  });
});

describe("Pinned group against an owner without the split", () => {
  const resource = (id: string, query: NavigationWindowResource["state"]["request"]["query"], pageSize: number): NavigationWindowResource => {
    const request = { protocol: 2 as const, consumer: "main-sidebar" as const, query, pageSize };
    // An older owner ignores `roots`: both pages carry every thread, by
    // creation, and neither carries a collection size.
    const page = navigationQueryFixture({ ...request, query: { kind: "lens", lens: "recents" } }, { threads: population });
    return { id, loading: false, state: { ...createNavigationPageState(request), page, stale: false } };
  };

  it("still renders each thread once, filtering each page by its roots' own pins", () => {
    const resources = new Map([
      ["lens-pins", resource("lens-pins", { kind: "lens", lens: "recents", roots: "pinned" }, 100)],
      ["lens", resource("lens", { kind: "lens", lens: "recents", roots: "unpinned" }, 100)],
    ]);
    render(
      <RecentsList
        pagedNavigation={{ resources } as unknown as ComponentProps<typeof RecentsList>["pagedNavigation"]}
        pinnedResourceId="lens-pins"
        resourceIds={["lens"]}
        threads={population}
        onOpenThreadContextMenu={() => undefined}
        onSelectThread={() => undefined}
      />,
    );

    expect(titlesIn(pinnedGroup()!)).toEqual([
      "Release manager",
      "Docs IA migration",
      "Rate limiter rewrite",
    ]);
    expect(listTitles()).toEqual([
      "Dark-mode chart tokens",
      "Glossary search index",
      "Flaky auth fixture",
    ]);
  });

  it("keeps every pin in the list until the group's own page is demanded", () => {
    // The render where the setting turns on: the list's page is in hand and
    // the group's is not yet demanded. No pin may vanish from both.
    const resources = new Map([
      ["lens", resource("lens", { kind: "lens", lens: "recents" }, 100)],
    ]);
    render(
      <RecentsList
        pagedNavigation={{ resources } as unknown as ComponentProps<typeof RecentsList>["pagedNavigation"]}
        pinnedResourceId="lens-pins"
        resourceIds={["lens"]}
        threads={population}
        onOpenThreadContextMenu={() => undefined}
        onSelectThread={() => undefined}
      />,
    );

    expect(pinnedGroup()).toBeNull();
    expect(listTitles()).toEqual(population.map((entry) => entry.title));
  });

  it("keeps the list to its own page when the group's page is the whole lens", () => {
    const resources = new Map([
      ["lens-pins", resource("lens-pins", { kind: "lens", lens: "recents", roots: "pinned" }, 100)],
      ["lens", resource("lens", { kind: "lens", lens: "recents", roots: "unpinned" }, 3)],
    ]);
    render(
      <RecentsList
        pagedNavigation={{ resources } as unknown as ComponentProps<typeof RecentsList>["pagedNavigation"]}
        pinnedResourceId="lens-pins"
        resourceIds={["lens"]}
        threads={population}
        onOpenThreadContextMenu={() => undefined}
        onSelectThread={() => undefined}
      />,
    );

    // The list's three newest rows less its two pins. Older unpinned rows on
    // the group's page are not just-unpinned ones; they wait for Load more.
    expect(listTitles()).toEqual(["Dark-mode chart tokens"]);
  });

  it("counts the header from the loaded pins when the owner sent no split", () => {
    const page = { counts: { total: 6, active: 4, unread: 4, review: 4 } } as unknown as NavigationQueryPage;
    const roots = [{ ...rateLimiter, threadStatus: "active" as const }, docsMigration];
    const child = thread("child", "Child of docs", 0, {
      parentThreadId: "docs",
      inbox: { inInbox: true, reason: "updated-since-seen" },
    });
    expect(readPinnedGroupCounts({
      page,
      roots,
      subtree: (root) => root.id === "docs" ? [child] : [],
    })).toEqual({ total: 2, activeLocal: 1, review: 1 });
    // An owner that split the lens counted its whole bucket.
    expect(readPinnedGroupCounts({
      page: { ...page, collectionSize: 7 },
      roots,
      subtree: () => [],
    })).toEqual({ total: 7, activeLocal: 4, review: 4 });
  });
});

describe("Pinned group before its pages are read again", () => {
  // A pin or unpin patches the row first. Its pages stay as the owner last
  // served them until an owner event re-reads them, which an owner may send
  // late or never.
  const renderBetween = (lens: "inbox" | "recents", served: NavigationThreadSummary[], threads: NavigationThreadSummary[]) => {
    const resource = (id: string, roots: "pinned" | "unpinned", pageSize: number): NavigationWindowResource => {
      const request = { protocol: 2 as const, consumer: "main-sidebar" as const,
        query: { kind: "lens" as const, lens, roots }, pageSize };
      const page = navigationQueryFixture(request, { threads: served }, { ownerLensOrder: true });
      return { id, loading: false, state: { ...createNavigationPageState(request), page, stale: true } };
    };
    const resources = new Map([
      ["lens-pins", resource("lens-pins", "pinned", 100)],
      ["lens", resource("lens", "unpinned", 10)],
    ]);
    render(
      <RecentsList
        pagedNavigation={{ resources } as unknown as ComponentProps<typeof RecentsList>["pagedNavigation"]}
        pinnedResourceId="lens-pins"
        resourceIds={["lens"]}
        threads={threads}
        onOpenThreadContextMenu={() => undefined}
        onSelectThread={() => undefined}
      />,
    );
  };

  it("offers the group page's reload even with no pin loaded", () => {
    const request = { protocol: 2 as const, consumer: "main-sidebar" as const,
      query: { kind: "lens" as const, lens: "recents" as const, roots: "pinned" as const }, pageSize: 100 };
    const list = { protocol: 2 as const, consumer: "main-sidebar" as const,
      query: { kind: "lens" as const, lens: "recents" as const, roots: "unpinned" as const }, pageSize: 10 };
    const resources = new Map<string, NavigationWindowResource>([
      ["lens-pins", { id: "lens-pins", loading: false,
        state: { ...createNavigationPageState(request), rebaselineRequired: true } }],
      ["lens", { id: "lens", loading: false, state: { ...createNavigationPageState(list),
        page: navigationQueryFixture(list, { threads: population }, { ownerLensOrder: true }), stale: false } }],
    ]);
    render(
      <RecentsList
        pagedNavigation={{ resources } as unknown as ComponentProps<typeof RecentsList>["pagedNavigation"]}
        pinnedResourceId="lens-pins"
        resourceIds={["lens"]}
        threads={population}
        onOpenThreadContextMenu={() => undefined}
        onSelectThread={() => undefined}
      />,
    );

    expect(pinnedGroup()).toBeNull();
    expect(within(screen.getByRole("list", { name: "Pinned threads" }))
      .getByRole("button", { name: "Reload pinned threads" })).toBeInTheDocument();
  });

  it("moves a just-pinned row into the group at once", () => {
    const pinned = { ...glossary, pinnedRank: "4096" };
    renderBetween("recents", population, population.map((entry) => entry === glossary ? pinned : entry));

    expect(titlesIn(pinnedGroup()!)).toEqual([
      "Release manager",
      "Docs IA migration",
      "Rate limiter rewrite",
      "Glossary search index",
    ]);
    expect(listTitles()).toEqual(["Dark-mode chart tokens", "Flaky auth fixture"]);
  });

  it("returns a just-unpinned row to its creation-time slot at once", () => {
    const { pinnedRank: _rank, ...unpinned } = docsMigration;
    renderBetween("recents", population, population.map((entry) => entry === docsMigration ? unpinned : entry));

    expect(titlesIn(pinnedGroup()!)).toEqual(["Release manager", "Rate limiter rewrite"]);
    expect(listTitles()).toEqual([
      "Dark-mode chart tokens",
      "Docs IA migration",
      "Glossary search index",
      "Flaky auth fixture",
    ]);
  });

  it("returns a just-unpinned row to its last-update slot in Updated", () => {
    const touched = { ...docsMigration, updatedAt: 10, inbox: { inInbox: true } };
    const served = population.map((entry) => entry === docsMigration ? touched : entry);
    const { pinnedRank: _rank, ...unpinned } = touched;
    renderBetween("inbox", served, served.map((entry) => entry === touched ? unpinned : entry));

    expect(listTitles()).toEqual([
      "Docs IA migration",
      "Dark-mode chart tokens",
      "Glossary search index",
      "Flaky auth fixture",
    ]);
  });
});

describe("The list's section under the Pinned group", () => {
  const recentsHeader = () => screen.getByRole("button", { name: /^Created \d/ });
  const rerenderRecents = (view: ReturnType<typeof renderRecents>, props: Partial<ComponentProps<typeof Sidebar>>) =>
    view.rerender(
      <Sidebar
        backends={backends}
        browseMode="recents"
        directories={[]}
        loading={false}
        threads={population}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        {...props}
      />,
    );

  it("is headed by its lens tab's name in Updated too", () => {
    renderRecents({ browseMode: "inbox" });

    expect(screen.getByRole("button", { name: /^Updated \d/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByRole("button", { name: /^Created \d/ })).toBeNull();
  });

  it("draws no list header while pins are not on top", () => {
    renderRecents({ pinnedThreadsOnTop: false });

    expect(screen.queryByRole("button", { name: /^Created \d/ })).toBeNull();
  });

  it("heads the list under the Pinned group with its own collapsible header", () => {
    renderRecents();

    expect(recentsHeader()).toHaveAccessibleName("Created 3, 3 threads");
    expect(recentsHeader()).toHaveAttribute("aria-expanded", "true");
    expect(listTitles()).toEqual([
      "Dark-mode chart tokens",
      "Glossary search index",
      "Flaky auth fixture",
    ]);
  });

  it("folds the list away and leaves the pins on screen", () => {
    renderRecents();
    fireEvent.click(recentsHeader());

    expect(recentsHeader()).toHaveAttribute("aria-expanded", "false");
    expect(recentsHeader()).toHaveAccessibleName("Created 0 0 3, 0 active threads, 0 unread, 3 threads");
    expect(listTitles()).toEqual([]);
    expect(titlesIn(pinnedGroup()!)).toEqual([
      "Release manager",
      "Docs IA migration",
      "Rate limiter rewrite",
    ]);

    fireEvent.click(recentsHeader());
    expect(listTitles()).toHaveLength(3);
  });

  it("folds independently of the Pinned group", () => {
    const onSetPinnedGroupCollapsed = vi.fn();
    renderRecents({ onSetPinnedGroupCollapsed });
    fireEvent.click(recentsHeader());

    expect(onSetPinnedGroupCollapsed).not.toHaveBeenCalled();
    expect(groupHeader()).toHaveAttribute("aria-expanded", "true");
  });

  it("draws no list header without a pin, so the lens never folds blank", () => {
    renderRecents({ threads: [chartTokens, glossary, flakyFixture] });

    expect(screen.queryByRole("button", { name: /^Created \d/ })).toBeNull();
    expect(listTitles()).toHaveLength(3);
  });

  it("reopens for a newly selected thread inside it, and only then", () => {
    const view = renderRecents({ selectedItemKey: "codex:glossary" });
    // Folding with a list thread already open keeps it folded.
    fireEvent.click(recentsHeader());
    expect(listTitles()).toEqual([]);

    rerenderRecents(view, { selectedItemKey: "codex:release" });
    expect(listTitles()).toEqual([]);

    rerenderRecents(view, { selectedItemKey: "codex:flaky" });
    expect(recentsHeader()).toHaveAttribute("aria-expanded", "true");
    expect(listTitles()).toContain("Flaky auth fixture");
  });

  it("reopens when a thread starts at its top", () => {
    const view = renderRecents();
    fireEvent.click(recentsHeader());
    expect(listTitles()).toEqual([]);

    const starting: PendingLaunchpadCreation = {
      operationId: "startup-1",
      submittedAt: 1_000,
      selectionKey: "starting-launchpad:1",
      directoryKey: "",
      directoryLabel: "",
      launchpad: {
        backend: "codex",
        executionMode: "default",
        prompt: "Add a crop tool",
      } as PendingLaunchpadCreation["launchpad"],
      composerScopeKey: "launchpad:starting:1",
      setupProgressKey: "starting-launchpad:1",
      title: "Add a crop tool",
      input: [],
    };
    rerenderRecents(view, { pendingLaunchpadCreations: [starting] });
    expect(recentsHeader()).toHaveAttribute("aria-expanded", "true");
  });

  // Oracle: for every way of pinning the population, the list has a header
  // exactly when some root is left unpinned, and it counts those roots. The
  // lens's pager is an array of controls, empty when nothing is left to load,
  // and an array of nulls once drew "Created, 0 threads" over no rows.
  it("draws a header exactly when a root is left unpinned, for every pin pattern", () => {
    for (let mask = 1; mask < 1 << population.length; mask += 1) {
      const threads = population.map((entry, index) => (mask & (1 << index)
        ? { ...entry, pinnedRank: entry.pinnedRank ?? String(4096 + index) }
        : { ...entry, pinnedRank: undefined }));
      const unpinned = threads.filter((entry) => entry.pinnedRank === undefined).length;
      renderRecents({ threads });
      const header = screen.queryByRole("button", { name: /^Created \d/ });
      if (unpinned === 0) {
        expect(header, `mask ${mask}`).toBeNull();
      } else {
        expect(header, `mask ${mask}`).toHaveAccessibleName(`Created ${unpinned}, ${unpinned} thread${unpinned === 1 ? "" : "s"}`);
      }
      cleanup();
    }
  });
});

// Model: the list's fold is the operator's toggle, dropped whenever the pins
// settle at none, so the next pin brings the list back open. A reload (a lens
// switch) leaves the group's page empty while it loads and keeps the fold.
describe("The list's fold against a model", () => {
  type Step = "toggle" | "unpinAll" | "pinOne" | "reload" | "settle";
  const request = (roots: "pinned" | "unpinned", pageSize: number) => ({ protocol: 2 as const,
    consumer: "main-sidebar" as const, query: { kind: "lens" as const, lens: "recents" as const, roots }, pageSize });
  const draw = (threads: NavigationThreadSummary[], loading: boolean) => {
    const pins = request("pinned", 100);
    const list = request("unpinned", 10);
    const resources = new Map<string, NavigationWindowResource>([
      ["lens-pins", loading
        ? { id: "lens-pins", loading: true, state: createNavigationPageState(pins) }
        : { id: "lens-pins", loading: false, state: { ...createNavigationPageState(pins),
          page: navigationQueryFixture(pins, { threads }, { ownerLensOrder: true }), stale: false } }],
      ["lens", { id: "lens", loading: false, state: { ...createNavigationPageState(list),
        page: navigationQueryFixture(list, { threads }, { ownerLensOrder: true }), stale: false } }],
    ]);
    return (
      <RecentsList
        pagedNavigation={{ resources } as unknown as ComponentProps<typeof RecentsList>["pagedNavigation"]}
        pinnedResourceId="lens-pins"
        resourceIds={["lens"]}
        listSection={{ title: "Created", icon: null }}
        threads={threads}
        onOpenThreadContextMenu={() => undefined}
        onSelectThread={() => undefined}
      />
    );
  };
  const unpinned = population.map(({ pinnedRank: _rank, ...entry }) => entry);
  const onePin = unpinned.map((entry) => entry === unpinned[0] ? { ...entry, pinnedRank: "4096" } : entry);

  it("keeps the operator's fold until the pins settle at none", () => {
    fc.assert(fc.property(
      fc.array(fc.constantFrom<Step>("toggle", "unpinAll", "pinOne", "reload", "settle"), { maxLength: 8 }),
      (steps) => {
        let threads: NavigationThreadSummary[] = population;
        let loading = false;
        let folded = false;
        const view = render(draw(threads, loading));
        try {
          for (const step of steps) {
            const header = () => screen.queryByRole("button", { name: /^Created \d/ });
            if (step === "toggle") {
              if (!header()) continue;
              fireEvent.click(header()!);
              folded = !folded;
            } else {
              if (step === "unpinAll") threads = unpinned;
              if (step === "pinOne") threads = onePin;
              if (step === "reload") loading = true;
              if (step === "settle") loading = false;
              view.rerender(draw(threads, loading));
            }
            const hasPins = threads.some((entry) => entry.pinnedRank !== undefined);
            if (!hasPins && !loading) folded = false;
            const shown = hasPins && !loading;
            if (!shown) {
              expect(header(), steps.join(",")).toBeNull();
            } else {
              expect(header(), steps.join(",")).toHaveAttribute("aria-expanded", String(!folded));
            }
          }
        } finally {
          cleanup();
        }
      },
    ), {
      // Every run mounts the sidebar and rerenders it per step, so keep the
      // count modest; the two sequences that break the rule always run.
      numRuns: 30,
      examples: [[["toggle", "unpinAll", "pinOne"]], [["toggle", "reload", "settle"]]],
    });
  });
});

// WCAG 2.5.3 (Label in Name), checked the way axe's
// `label-content-name-mismatch` checks it. The header's visible text is every
// text node in DOM order, `aria-hidden` digits included because a sighted
// user still reads them, joined with NO separator as axe joins them, then
// split into words. Those words must open the accessible name. The headers
// once had no whitespace between their pieces, so axe read "Pinned1" and
// "Pinned003", and named themselves "Pinned, 1 thread": a speech-input user
// saying "click Pinned 1" matched nothing.
describe("Section headers' accessible names", () => {
  const words = (text: string) => text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter(Boolean);

  function axeVisibleText(element: Element): string {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let text = "";
    for (let node = walker.nextNode(); node; node = walker.nextNode()) text += node.nodeValue ?? "";
    return text;
  }

  function expectLabelInName(header: HTMLElement) {
    const shown = words(axeVisibleText(header));
    const label = header.getAttribute("aria-label") ?? "";
    expect(shown.length).toBeGreaterThan(0);
    // Not just contained: the name opens with it, so the spelled-out words
    // that follow never sit between what the user sees and says.
    expect(words(label).slice(0, shown.length), label).toEqual(shown);
  }

  // By class, not by name: the name is what is under test.
  function header(section: string): HTMLElement {
    const element = document.querySelector<HTMLElement>(`${section} .pinned-group__summary`);
    if (!element) throw new Error(`no header in ${section}`);
    return element;
  }
  const pinnedHeader = () => header(".pinned-group:not(.recents-group)");
  const listHeader = () => header(".recents-group");

  const busy = population.map((entry) =>
    entry === rateLimiter ? { ...entry, threadStatus: "active" as const }
    : entry === docsMigration ? { ...entry, inbox: { inInbox: true, reason: "updated-since-seen" as const } }
    : entry === chartTokens ? { ...entry, threadStatus: "active" as const }
    : entry === glossary ? { ...entry, inbox: { inInbox: true, reason: "new-thread" as const } }
    : entry);
  // A turn on another instance in each section adds the remote readout, the
  // third digit run a folded header draws.
  const onPeer = (entry: NavigationThreadSummary): NavigationThreadSummary => ({
    ...entry,
    threadStatus: "active",
    federation: {
      ref: { backend: "codex", target: { scope: "remote", instanceId: "peer" }, threadId: entry.id },
      instanceLabel: "Peer",
    } as NavigationThreadSummary["federation"],
  });
  const remote = busy.map((entry) => entry === releaseManager || entry === flakyFixture ? onPeer(entry) : entry);

  for (const [populationName, threads] of [["idle", population], ["busy", busy], ["remote", remote]] as const) {
    for (const browseMode of ["recents", "inbox"] as const) {
      it(`keeps both headers' visible text in their names, open and folded (${populationName}, ${browseMode})`, () => {
        renderRecents({ browseMode, threads });
        expect(listHeader().textContent).toContain(browseMode === "recents" ? "Created" : "Updated");
        expect(pinnedHeader()).toHaveAttribute("aria-expanded", "true");
        expectLabelInName(pinnedHeader());
        expectLabelInName(listHeader());
        cleanup();

        // The group's fold is saved state, so it arrives as a prop; the
        // list's is the window's own and folds from its header.
        renderRecents({ browseMode, threads, pinnedGroupCollapsed: true });
        fireEvent.click(listHeader());
        expect(pinnedHeader()).toHaveAttribute("aria-expanded", "false");
        expect(listHeader()).toHaveAttribute("aria-expanded", "false");
        for (const folded of [pinnedHeader(), listHeader()]) {
          expect(folded.querySelector("[data-attention-remote-active-count]") !== null)
            .toBe(populationName === "remote");
        }
        expectLabelInName(pinnedHeader());
        expectLabelInName(listHeader());
      });
    }
  }

  it("keeps the stacked local and remote turn digits two words", () => {
    const { container } = render(<AttentionTurnReadouts activeLocal={1} activeRemote={3} />);
    expect(words(axeVisibleText(container))).toEqual(["1", "3"]);
  });

  it("names the collapsed readouts' digits in the order they are drawn, remote turns included", () => {
    expect(describeThreadSectionHeader("Pinned", { total: 2, activeLocal: 1, review: 0 }, false))
      .toBe("Pinned 2, 2 threads");
    expect(describeThreadSectionHeader("Updated", { total: 1, activeLocal: 1, review: 0 }, true))
      .toBe("Updated 1 0 1, 1 active thread, 0 unread, 1 thread");
    expect(describeThreadSectionHeader("Pinned", { total: 4, activeLocal: 1, activeRemote: 3, review: 2 }, true))
      .toBe("Pinned 1 3 2 4, 1 active thread on this machine, 3 active threads on other instances, 2 unread, 4 threads");
  });
});
