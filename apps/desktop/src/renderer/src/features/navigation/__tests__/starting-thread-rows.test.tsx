import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FederationHealthStatus } from "@pwragent/shared/contracts/federation";
import type {
  NavigationAttentionScope,
  NavigationDirectorySummary,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { FixtureDirectoriesList, FixtureSidebar as Sidebar } from "../../../test/navigation-presentation-fixture";
import { FederationDisplayLabelsProvider } from "../../../lib/federation-display-label";
import type {
  PendingLaunchpadCreation,
  SubthreadLaunchpadDraft,
} from "../../../lib/useThreadNavigation";
import {
  interleaveStartingSubthreads,
  pendingThreadTitleLine,
  StartingThreadRow,
  type PendingSidebarRow,
} from "../StartingThreadRow";
import { buildSubthreadLaunchpadKey } from "../../../lib/subthread-launchpads";
import type { AppServerPendingThreadStart } from "@pwragent/shared/contracts/normalized-app-server";
import { applyPendingThreadStartReport, pendingThreadStartRows } from "../pending-thread-starts";
import { indexStartingThreadHomes, withStartingPlaceholderDirectories } from "../starting-thread-home";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const PROJECT_PATH = "/Users/fixture-user/pwrdrvr/PwrSnap";
const PROJECT_KEY = `directory:${PROJECT_PATH}`;
const PEER_TARGET = { scope: "remote", instanceId: "fixture-peer" } as const;
const PEER_HEALTH: FederationHealthStatus = {
  enabled: true,
  role: "gateway",
  status: "listening",
  peers: [{
    id: PEER_TARGET.instanceId,
    label: "Fixture Studio",
    shortLabel: "Studio",
    celestialIcon: "ringed-planet",
    role: "client",
    status: "connected",
    capabilities: [],
  }],
};

function thread(id: string, patch: Partial<NavigationThreadSummary> = {}): NavigationThreadSummary {
  return {
    id,
    title: id,
    titleSource: "explicit",
    source: "codex",
    executionMode: "default",
    createdAt: 1,
    updatedAt: 1,
    inbox: { inInbox: false },
    subthreadsCollapsed: false,
    linkedDirectories: [{ id: `${id}-dir`, label: "PwrSnap", path: PROJECT_PATH, kind: "local" }],
    ...patch,
  };
}

// No `threadKeys`: the fixture owner then files threads by linked directory,
// which is what each test's rows carry.
const directories = [
  { key: PROJECT_KEY, kind: "directory", label: "PwrSnap", path: PROJECT_PATH },
] as NavigationDirectorySummary[];

function creation(patch: Partial<PendingLaunchpadCreation> = {}): PendingLaunchpadCreation {
  return {
    operationId: "startup-1",
    submittedAt: 1_000,
    selectionKey: "starting-launchpad:1",
    directoryKey: PROJECT_KEY,
    directoryLabel: "PwrSnap",
    launchpad: {
      backend: "codex",
      directoryKey: PROJECT_KEY,
      directoryKind: "directory",
      directoryLabel: "PwrSnap",
      directoryPath: PROJECT_PATH,
      executionMode: "default",
      prompt: "Add a crop tool",
      workMode: "worktree",
    } as PendingLaunchpadCreation["launchpad"],
    composerScopeKey: `launchpad:starting:1:${PROJECT_KEY}`,
    setupProgressKey: "starting-launchpad:1",
    title: "Add a crop tool",
    input: [],
    ...patch,
  };
}

function subthreadDraft(patch: Partial<SubthreadLaunchpadDraft> = {}): SubthreadLaunchpadDraft {
  const directoryKey = buildSubthreadLaunchpadKey({ id: "Parent", source: "codex" }, "new-worktree");
  return {
    kind: "subthread-draft",
    selectionKey: `launchpad:${directoryKey}`,
    directoryKey,
    directoryLabel: "PwrSnap",
    launchpad: {
      backend: "codex",
      directoryKey,
      directoryKind: "directory",
      directoryLabel: "PwrSnap",
      directoryPath: PROJECT_PATH,
      executionMode: "default",
      prompt: "",
      workMode: "worktree",
      parentThreadId: "Parent",
      parentThreadTitle: "Parent",
    } as SubthreadLaunchpadDraft["launchpad"],
    parentThreadKey: "codex:Parent",
    sourceThreadKey: "codex:Parent",
    parentThreadTitle: "Parent",
    ...patch,
  };
}

function renderSidebar(props: {
  browseMode: "attention" | "drafts" | "inbox" | "recents" | "directories";
  threads: NavigationThreadSummary[];
  creations: PendingLaunchpadCreation[];
  pendingThreadStarts?: PendingLaunchpadCreation[];
  directories?: NavigationDirectorySummary[];
  drafts?: SubthreadLaunchpadDraft[];
  selectedItemKey?: string;
  loading?: boolean;
  attentionScope?: NavigationAttentionScope;
  onSelectPendingLaunchpad?: (entry: PendingSidebarRow) => void;
  onDiscardSubthreadDraft?: (draft: SubthreadLaunchpadDraft) => void;
  onDetachSubthreadDraft?: (draft: SubthreadLaunchpadDraft) => void;
  onSetSubthreadsCollapsed?: (parent: NavigationThreadSummary, collapsed: boolean) => Promise<void>;
}) {
  return render(
    <Sidebar
      backends={[]}
      browseMode={props.browseMode}
      attentionScope={props.attentionScope}
      directories={props.directories ?? directories}
      inboxThreads={[]}
      loaded
      loading={props.loading ?? false}
      pendingLaunchpadCreations={props.creations}
      pendingThreadStartRows={props.pendingThreadStarts}
      subthreadLaunchpadDrafts={props.drafts}
      selectedItemKey={props.selectedItemKey}
      threads={props.threads}
      onBrowseModeChange={() => undefined}
      onCreateThread={async () => undefined}
      onOpenLaunchpad={async () => undefined}
      onSelectPendingLaunchpad={props.onSelectPendingLaunchpad}
      onDiscardSubthreadDraft={props.onDiscardSubthreadDraft}
      onDetachSubthreadDraft={props.onDetachSubthreadDraft}
      onSetSubthreadsCollapsed={props.onSetSubthreadsCollapsed}
      onSelectThread={() => undefined}
    />,
  );
}

function rowNames(list: HTMLElement): string[] {
  return [...list.querySelectorAll<HTMLElement>(".thread-row__open")]
    .map((button) => button.getAttribute("aria-label") ?? "");
}

describe("a thread that is still starting", () => {
  it.each(["active", "active-local"] as const)("keeps idle completed rows out of %s Attention while their collection catches up", (attentionScope) => {
    const finished = { ...creation({ threadKey: "codex:finished" }), awaitingCollection: true };
    const view = renderSidebar({ browseMode: "attention", attentionScope, creations: [finished],
      threads: [thread("finished", { threadStatus: "idle" })] });
    expect(screen.queryByRole("button", { name: /Add a crop tool, starting/ })).toBeNull();
    view.unmount();

    renderSidebar({ browseMode: "directories", creations: [finished], selectedItemKey: finished.selectionKey, threads: [] });
    expect(screen.getByRole("button", { name: /Add a crop tool, starting/ })).toBeVisible();
  });

  it.each(["kind", "label"] as const)("identifies the remote owner with %s location chips", (locationMode) => {
    const starting = creation({ target: PEER_TARGET });
    const pendingRow = (health?: FederationHealthStatus) => (
      <FederationDisplayLabelsProvider health={health}>
        <StartingThreadRow creation={starting} locationMode={locationMode} selected={false} />
      </FederationDisplayLabelsProvider>
    );
    const { rerender } = render(pendingRow());
    const button = screen.getByRole("button", { name: "Add a crop tool, starting in PwrSnap" });
    rerender(pendingRow(PEER_HEALTH));
    expect(button).toHaveAccessibleDescription("Runs on Studio (Fixture Studio)");
    const chip = screen.getByLabelText("Runs on Studio (Fixture Studio)");
    expect(chip.querySelector(".chip--instance__label")).toHaveTextContent(/^Studio$/);
    expect(chip.querySelector("svg")).not.toHaveClass("instance-glyph");

    rerender(pendingRow());
    expect(button).toHaveAccessibleDescription("Runs on fixture-peer");
  });

  it("keeps machine chips out of local starts and dedicated Federation windows", () => {
    const pendingRow = (starting: PendingLaunchpadCreation) => (
      <FederationDisplayLabelsProvider health={PEER_HEALTH}>
        <StartingThreadRow creation={starting} locationMode="kind" selected={false} />
      </FederationDisplayLabelsProvider>
    );
    const { rerender } = render(pendingRow(creation({ target: { scope: "local" } })));
    expect(screen.queryByLabelText(/^Runs on /)).not.toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Add a crop tool, starting in PwrSnap" });
    expect(button).not.toHaveAccessibleDescription();

    vi.stubGlobal("__pwragentFederationTarget", PEER_TARGET);
    rerender(pendingRow(creation({ target: PEER_TARGET })));
    expect(screen.queryByLabelText(/^Runs on /)).not.toBeInTheDocument();
    expect(button).not.toHaveAccessibleDescription();
  });

  it("takes the top unpinned slot in its project, as a thread row", () => {
    const onSelectPendingLaunchpad = vi.fn();
    const starting = creation();
    renderSidebar({
      browseMode: "directories",
      threads: [thread("Older thread")],
      creations: [starting],
      selectedItemKey: starting.selectionKey,
      onSelectPendingLaunchpad,
    });

    const project = screen.getByRole("list", { name: "Threads in PwrSnap" });
    expect(rowNames(project)).toEqual(["Add a crop tool, starting in PwrSnap", "Older thread"]);
    const row = within(project).getByRole("button", { name: "Add a crop tool, starting in PwrSnap" });
    expect(row).toHaveAttribute("aria-pressed", "true");
    const card = row.closest(".thread-row")!;
    expect(card).toHaveClass("thread-row--compact", "is-selected");
    // The working scanner, so it sweeps in step with every working row.
    expect(within(card as HTMLElement).getByRole("img", { name: "Starting" }).querySelector(".thinking-scanner"))
      .not.toBeNull();
    // Filed under its project, the row does not repeat the project's name.
    expect(card.querySelector(".thread-row__chips")).not.toHaveTextContent("PwrSnap");
    // No drag until the thread exists: pin order is keyed by its id.
    expect(row.closest(".thread-row-shell")).not.toHaveAttribute("draggable");

    fireEvent.click(row);
    expect(onSelectPendingLaunchpad).toHaveBeenCalledWith(starting);
  });

  it("opens its project when it is the selection", () => {
    const starting = creation();
    renderSidebar({
      browseMode: "directories",
      threads: [],
      creations: [starting],
      selectedItemKey: starting.selectionKey,
    });

    expect(screen.getByRole("list", { name: "Threads in PwrSnap" }))
      .toContainElement(screen.getByRole("button", { name: "Add a crop tool, starting in PwrSnap" }));
    expect(screen.queryByText("No threads in this directory yet.")).not.toBeInTheDocument();
  });

  it.each(["directories", "inbox", "recents", "attention"] as const)("keeps a submitted row while %s reloads during setup", (browseMode) => {
    const starting = creation();
    renderSidebar({
      browseMode,
      threads: [thread("Older thread")],
      creations: [starting],
      selectedItemKey: starting.selectionKey,
      loading: true,
    });

    expect(screen.getByRole("button", { name: "Add a crop tool, starting in PwrSnap" })).toBeVisible();
  });

  it("keeps a newly admitted pin visible while the unpinned page loads", () => {
    renderSidebar({
      browseMode: "inbox",
      threads: [thread("Created thread", { pinnedRank: "1024" })],
      creations: [],
      selectedItemKey: "codex:Created thread",
      loading: true,
    });

    expect(screen.getByRole("button", { name: "Created thread, pinned" })).toBeVisible();
  });

  it.each(["root", "child"] as const)("keeps an unplaced %s start until a list actually admits its created row", (placement) => {
    const parentThreadId = placement === "child" ? "parent" : undefined;
    const starting = creation({ directoryKey: "directory:/other/checkout", threadKey: "codex:created",
      parentThreadKey: parentThreadId && `codex:${parentThreadId}` });
    const created = thread("created", { parentThreadId });
    const threads = parentThreadId ? [thread(parentThreadId), created] : [created];
    const view = (ownerThreads: NavigationThreadSummary[]) => (
      <FixtureDirectoriesList
        directories={directories}
        ownerThreads={ownerThreads}
        threads={threads}
        startingThreads={[starting]}
        selectedItemKey="codex:created"
        onSelectThread={() => undefined}
        onOpenLaunchpad={async () => undefined}
        onOpenThreadContextMenu={() => undefined}
      />
    );
    const { rerender } = render(view([]));
    const pending = screen.getByRole("button", { name: "Add a crop tool, starting in PwrSnap" });
    expect(pending).toBeVisible();
    expect(pending).toHaveAttribute("aria-pressed", "true");
    expect(pending.closest(".thread-row-shell")).toHaveAttribute("data-starting-thread-key", "codex:created");
    rerender(view(threads));
    expect(screen.getByRole("button", { name: "created" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /starting in PwrSnap/ })).toBeNull();
  });

  it("does not inspect unrelated starting rows for every project", () => {
    let reads = 0;
    const creations = Array.from({ length: 12 }, (_, index) => ({
      ...creation({ selectionKey: `waiting-${index}`, directoryKey: `directory:/waiting/${index}` }),
      get threadKey() { reads++; return `codex:starting-${index}`; },
    }));
    renderSidebar({ browseMode: "directories", threads: [], creations,
      directories: Array.from({ length: 32 }, (_, index) => ({
        key: `directory:/project-${index}`, label: `Project ${index}`, kind: "directory", path: `/project-${index}`,
        threadKeys: [], needsAttentionCount: 0,
      })),
    });
    expect(screen.getAllByRole("button", { name: /Add a crop tool, starting/ })).toHaveLength(creations.length);
    expect(reads).toBeLessThanOrEqual(creations.length * 8);
  });

  it("starts a peer's thread in the local project its row lands in", () => {
    // The peer keeps its checkout at another path, so its launchpad's key
    // names no row here. Main files the landed thread under this machine's
    // PwrSnap by project name, and the starting row is already there.
    const peerPath = "/Users/peer-user/github/PwrSnap";
    const starting = creation({
      directoryKey: `directory:${peerPath}`,
      target: { scope: "remote", instanceId: "pwr_peer" },
      launchpad: { ...creation().launchpad, directoryKey: `directory:${peerPath}`, directoryPath: peerPath },
    });
    renderSidebar({
      browseMode: "directories",
      threads: [],
      creations: [starting],
      selectedItemKey: starting.selectionKey,
    });

    expect(screen.getByRole("list", { name: "Threads in PwrSnap" }))
      .toContainElement(screen.getByRole("button", { name: "Add a crop tool, starting in PwrSnap" }));
    expect(screen.queryByRole("list", { name: "Starting threads" })).not.toBeInTheDocument();
  });

  it("starts a peer's thread in the placeholder project its row lands in", () => {
    // No project here answers to PwrRoute, so main will add a placeholder
    // project when the thread lands. The starting row draws it first.
    const peerPath = "/Users/peer-user/github/PwrRoute";
    const starting = creation({
      directoryKey: `directory:${peerPath}`,
      directoryLabel: "PwrRoute",
      target: { scope: "remote", instanceId: "pwr_peer" },
      launchpad: {
        ...creation().launchpad,
        directoryKey: `directory:${peerPath}`,
        directoryLabel: "PwrRoute",
        directoryPath: peerPath,
      },
    });
    renderSidebar({
      browseMode: "directories",
      threads: [],
      creations: [starting],
      selectedItemKey: starting.selectionKey,
    });

    expect(screen.getByRole("list", { name: "Threads in PwrRoute" }))
      .toContainElement(screen.getByRole("button", { name: "Add a crop tool, starting in PwrRoute" }));
    expect(screen.queryByRole("list", { name: "Starting threads" })).not.toBeInTheDocument();
  });

  it("still shows the first thread starting before any project is indexed", () => {
    // An empty index is when navigation shows Directories in place of the
    // thread lenses, so the operator's first thread has to surface here.
    const starting = creation();
    render(
      <Sidebar
        backends={[]}
        browseMode="directories"
        directories={[]}
        inboxThreads={[]}
        loaded
        loading={false}
        pendingLaunchpadCreations={[starting]}
        selectedItemKey={starting.selectionKey}
        threads={[]}
        threadLensesEmpty
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />,
    );

    const waiting = screen.getByRole("list", { name: "Starting threads" });
    expect(within(waiting).getByRole("button", { name: /^Add a crop tool, starting/ })).toBeInTheDocument();
    // The class that stacks its cards as a project's are stacked. Without it
    // a long title ran off the sidebar unwrapped.
    expect(waiting).toHaveClass("directory-list__starting");
    expect(screen.queryByText("No directory-linked threads.")).not.toBeInTheDocument();
  });

  it.each([
    { name: "Unpinned is collapsed", collapsed: true, hasUnpinned: true, hasKept: true, hasOrdinary: true },
    { name: "archiving leaves only pins", collapsed: false, hasUnpinned: false, hasKept: true, hasOrdinary: true },
    { name: "no pin is kept at top", collapsed: true, hasUnpinned: true, hasKept: false, hasOrdinary: true },
    { name: "every pin is kept at top", collapsed: false, hasUnpinned: false, hasKept: true, hasOrdinary: false },
  ])("keeps a starting thread in its final pin position under a resting pointer when $name", ({ collapsed, hasUnpinned, hasKept, hasOrdinary }) => {
    const pinnedDirectories = [{ ...directories[0]!, directoryThreadsCollapsed: collapsed }] as NavigationDirectorySummary[];
    const starting = creation();
    const kept = thread("Kept thread", { pinnedRank: String(-(2 ** 40)) });
    const pinned = thread("Pinned thread", { pinnedRank: "1024" });
    const renderStage = (landed: boolean, title = "Add a crop tool", ordinaryRank = "1024") => (
      <Sidebar
        backends={[]}
        browseMode="directories"
        directories={pinnedDirectories}
        inboxThreads={[]}
        loaded
        loading={false}
        pendingLaunchpadCreations={landed ? [] : [starting]}
        selectedItemKey={landed ? "codex:Add a crop tool" : starting.selectionKey}
        threads={[
          ...(hasKept ? [kept] : []),
          ...(hasOrdinary ? [{ ...pinned, pinnedRank: ordinaryRank }] : []),
          ...(hasUnpinned ? [thread("Older thread")] : []),
          ...(landed ? [thread("Add a crop tool", { title, pinnedRank: "0" })] : []),
        ]}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
      />
    );
    const view = render(renderStage(false));

    const project = screen.getByRole("list", { name: "Threads in PwrSnap" });
    const before = hasKept ? ["Kept thread, pinned"] : [];
    const after = hasOrdinary ? ["Pinned thread, pinned"] : [];
    expect(rowNames(project)).toEqual([...before, "Add a crop tool, starting in PwrSnap", ...after]);
    if (hasUnpinned) {
      const divider = screen.getByRole("button", { name: "Show unpinned threads for PwrSnap" });
      expect(within(project).getByRole("button", { name: "Add a crop tool, starting in PwrSnap" })
        .compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    } else {
      expect(screen.queryByText("Unpinned")).not.toBeInTheDocument();
    }

    fireEvent.pointerOver(within(project).getAllByRole("button")[0]!, { pointerType: "mouse" });
    view.rerender(renderStage(true));
    expect(rowNames(project)).toEqual([...before, "Add a crop tool, pinned", ...after]);
    // A generated title and later page updates must not move the landed row.
    view.rerender(renderStage(true, "Crop tool implementation"));
    expect(rowNames(project)).toEqual([...before, "Crop tool implementation, pinned", ...after]);
    if (hasOrdinary) {
      // After the command settles, background reordering is frozen again.
      view.rerender(renderStage(true, "Crop tool implementation", "-1024"));
      expect(rowNames(project)).toEqual([...before, "Crop tool implementation, pinned", ...after]);
    }
    fireEvent.pointerLeave(project.closest<HTMLElement>(".sidebar__scroll-region")!, { pointerType: "mouse" });
    expect(rowNames(project)).toEqual([...before, ...after, "Crop tool implementation, pinned"]);
    if (!hasUnpinned) expect(screen.queryByText("Unpinned")).not.toBeInTheDocument();
  });

  it("opens the parent's project for a starting sub-thread", () => {
    const starting = creation({
      directoryKey: buildSubthreadLaunchpadKey({ id: "Parent", source: "codex" }, "new-worktree"),
      parentThreadKey: "codex:Parent",
      sourceThreadKey: "codex:Parent",
    });
    renderSidebar({
      browseMode: "directories",
      threads: [thread("Parent")],
      creations: [starting],
      selectedItemKey: starting.selectionKey,
    });

    expect(rowNames(screen.getByRole("list", { name: "Sub-threads of Parent" })))
      .toEqual(["Add a crop tool, starting in PwrSnap"]);
  });

  it("lands directly below the card that opened its sub-thread launchpad", () => {
    const parent = thread("Parent");
    const first = thread("First child", { parentThreadId: "Parent", createdAt: 3 });
    const second = thread("Second child", { parentThreadId: "Parent", createdAt: 2 });
    renderSidebar({
      browseMode: "directories",
      threads: [parent, first, second],
      creations: [
        creation({ parentThreadKey: "codex:Parent", sourceThreadKey: "codex:First child" }),
        creation({
          selectionKey: "starting-launchpad:2",
          title: "From the parent",
          parentThreadKey: "codex:Parent",
          sourceThreadKey: "codex:Parent",
        }),
      ],
      selectedItemKey: "codex:Parent",
    });

    expect(rowNames(screen.getByRole("list", { name: "Sub-threads of Parent" }))).toEqual([
      "From the parent, starting in PwrSnap",
      "First child",
      "Add a crop tool, starting in PwrSnap",
      "Second child",
    ]);
  });

  it("opens a collapsed tray, as the created thread will", () => {
    renderSidebar({
      browseMode: "inbox",
      threads: [thread("Parent", { subthreadsCollapsed: true })],
      creations: [creation({ parentThreadKey: "codex:Parent", sourceThreadKey: "codex:Parent" })],
    });

    expect(rowNames(screen.getByRole("list", { name: "Sub-threads of Parent" })))
      .toEqual(["Add a crop tool, starting in PwrSnap"]);
  });

  it("leads the list in a sorted lens and names its project there", () => {
    renderSidebar({ browseMode: "inbox", threads: [thread("Older thread")], creations: [creation()] });

    const row = screen.getByRole("button", { name: "Add a crop tool, starting in PwrSnap" });
    expect(rowNames(row.closest<HTMLElement>(".sidebar-list")!))
      .toEqual(["Add a crop tool, starting in PwrSnap", "Older thread"]);
    expect(row.closest(".thread-row")!.querySelector(".thread-row__chips")).toHaveTextContent("PwrSnap");
  });

  it("stands in for an empty lens instead of the empty-state line", () => {
    renderSidebar({ browseMode: "attention", threads: [], creations: [creation()] });

    expect(screen.getByRole("button", { name: "Add a crop tool, starting in PwrSnap" })).toBeInTheDocument();
    expect(screen.queryByText("Nothing running, nothing to review.")).not.toBeInTheDocument();
  });

  it("is not in Drafts, where a new thread never lands", () => {
    renderSidebar({ browseMode: "drafts", threads: [], creations: [creation()] });

    expect(screen.queryByRole("button", { name: /starting in/ })).not.toBeInTheDocument();
  });

  it("steps aside once its thread renders in the slot", () => {
    renderSidebar({
      browseMode: "directories",
      threads: [thread("Add a crop tool", { createdAt: 5 }), thread("Older thread")],
      creations: [creation({ threadKey: "codex:Add a crop tool" })],
      selectedItemKey: "codex:Add a crop tool",
    });

    expect(rowNames(screen.getByRole("list", { name: "Threads in PwrSnap" })))
      .toEqual(["Add a crop tool", "Older thread"]);
  });
});

describe("a to-do card's thread while its worktree and setup run", () => {
  const report = (patch: Partial<AppServerPendingThreadStart> = {}): AppServerPendingThreadStart => ({
    startId: "thread-todo:card-1",
    title: "Fix the flaky export test",
    submittedAt: 1_000,
    backend: "codex",
    workMode: "worktree",
    cwd: PROJECT_PATH,
    directoryKey: PROJECT_KEY,
    directoryLabel: "PwrSnap",
    progressThread: { backend: "codex", threadId: "Parent" },
    ...patch,
  });
  const rowsFor = (start: AppServerPendingThreadStart, createdThreadId?: string) => pendingThreadStartRows(
    applyPendingThreadStartReport([], { start, phase: createdThreadId ? "landed" : "starting",
      ...(createdThreadId ? { createdThreadId } : {}) }, new Set(), 0),
    undefined,
  );

  it("starts in the tray of the thread that raised the card", () => {
    const onSelectPendingLaunchpad = vi.fn();
    const rows = rowsFor(report({ parentThreadId: "Parent", parentThreadBackend: "codex" }));
    renderSidebar({
      browseMode: "inbox",
      threads: [thread("Parent")],
      creations: [],
      pendingThreadStarts: rows,
      onSelectPendingLaunchpad,
    });

    expect(rowNames(screen.getByRole("list", { name: "Sub-threads of Parent" })))
      .toEqual(["Fix the flaky export test, starting in PwrSnap"]);
    fireEvent.click(screen.getByRole("button", { name: "Fix the flaky export test, starting in PwrSnap" }));
    expect(onSelectPendingLaunchpad).toHaveBeenCalledWith(rows[0]);
  });

  it("displays a direct start with no openable target as a status row until it lands", () => {
    const onSelectPendingLaunchpad = vi.fn();
    const direct = report({ progressThread: undefined, title: "Prepare fixtures" });
    const renderDirect = (createdThreadId?: string) => renderSidebar({
      browseMode: "inbox",
      threads: [thread("Parent")],
      creations: [],
      pendingThreadStarts: rowsFor(direct, createdThreadId),
      onSelectPendingLaunchpad,
    });

    const before = renderDirect();
    const title = screen.getByText("Prepare fixtures");
    expect(title).toBeVisible();
    expect(screen.queryByRole("button", { name: "Prepare fixtures, starting in PwrSnap" })).toBeNull();
    fireEvent.click(title);
    expect(onSelectPendingLaunchpad).not.toHaveBeenCalled();
    before.unmount();

    renderDirect("new-thread");
    fireEvent.click(screen.getByRole("button", { name: "Prepare fixtures, starting in PwrSnap" }));
    expect(onSelectPendingLaunchpad).toHaveBeenCalledOnce();
  });

  it("starts in the project that groups the raising thread's worktree", () => {
    const worktree = "/Users/fixture-user/.pwragent/worktrees/abc123/PwrSnap";
    const [row] = rowsFor(report({ cwd: worktree, directoryKey: undefined, directoryLabel: undefined }));
    expect(indexStartingThreadHomes([
      { key: "directory:/Users/fixture-user/pwrdrvr/Other", kind: "directory", label: "Other" },
      { ...directories[0]!, checkoutPaths: [PROJECT_PATH, worktree] },
    ])(row!)).toBe(PROJECT_KEY);
    // A checkout no project groups has no row to start in.
    expect(indexStartingThreadHomes(directories)(row!)).toBeUndefined();
  });

  it("renders a Windows start inside the project identified by its owner", () => {
    const path = "C:/Projects/Catalog";
    renderSidebar({
      browseMode: "directories",
      threads: [],
      creations: [],
      directories: [{
        key: `directory:${path}`, kind: "directory", path, label: "Catalog",
        checkoutPaths: [path, "C:/Projects/a"], threadKeys: [], needsAttentionCount: 0,
      }],
      pendingThreadStarts: rowsFor(report({
        cwd: "c:\\projects\\a", directoryKey: `directory:${path}`, directoryLabel: undefined,
        progressThread: undefined, title: "Prepare catalog fixtures",
      })),
    });

    fireEvent.click(screen.getByRole("button", { name: /^Catalog$/ }));
    const project = screen.getByRole("list", { name: "Threads in Catalog" });
    expect(within(project).getByText("Prepare catalog fixtures")).toBeVisible();
  });

  it("steps aside once its landed thread renders in the slot", () => {
    renderSidebar({
      browseMode: "directories",
      threads: [thread("Fix the flaky export test", { createdAt: 5 }), thread("Older thread")],
      creations: [],
      pendingThreadStarts: rowsFor(report({ title: "Card title" }), "Fix the flaky export test"),
      selectedItemKey: "codex:Older thread",
    });

    expect(rowNames(screen.getByRole("list", { name: "Threads in PwrSnap" })))
      .toEqual(["Fix the flaky export test", "Older thread"]);
  });
});

describe("a sub-thread still being written", () => {
  const DRAFT_ROW = "New sub-thread draft, under Parent";

  it("sits directly under its parent, at the top of the tray, as the selection", () => {
    const onSelectPendingLaunchpad = vi.fn();
    const draft = subthreadDraft();
    renderSidebar({
      browseMode: "directories",
      threads: [thread("Parent"), thread("Older child", { parentThreadId: "Parent" })],
      creations: [],
      drafts: [draft],
      selectedItemKey: draft.selectionKey,
      onSelectPendingLaunchpad,
    });

    expect(rowNames(screen.getByRole("list", { name: "Sub-threads of Parent" })))
      .toEqual([DRAFT_ROW, "Older child"]);
    const row = screen.getByRole("button", { name: DRAFT_ROW });
    expect(row).toHaveAttribute("aria-pressed", "true");
    const card = row.closest<HTMLElement>(".thread-row")!;
    expect(card).toHaveClass("thread-row--draft", "is-selected");
    expect(card.querySelector(".thread-row__title")).toHaveTextContent("New sub-thread");
    expect(card.querySelector(".thread-row__time")).toHaveTextContent("Draft");
    expect(within(card).getByRole("img", { name: "Draft" })).toBeInTheDocument();
    expect(card.querySelector(".thread-row__chips")).toHaveTextContent("New worktree");
    // Child order is keyed by thread id, which a draft does not have yet.
    expect(row.closest(".thread-row-shell")).not.toHaveAttribute("draggable");

    fireEvent.click(row);
    expect(onSelectPendingLaunchpad).toHaveBeenCalledWith(draft);
  });

  it("opens a collapsed parent's tray and gives a childless parent its chevron", () => {
    renderSidebar({
      browseMode: "inbox",
      threads: [thread("Parent", { subthreadsCollapsed: true })],
      creations: [],
      drafts: [subthreadDraft()],
      onSetSubthreadsCollapsed: async () => undefined,
    });

    expect(rowNames(screen.getByRole("list", { name: "Sub-threads of Parent" }))).toEqual([DRAFT_ROW]);
    expect(screen.getByRole("button", { name: "Collapse sub-threads for Parent" }))
      .toHaveAttribute("aria-expanded", "true");
  });

  it("takes the slot its starting row will take", () => {
    // The draft leads the tray, above a sibling already starting: a child
    // sent now lands at the top.
    renderSidebar({
      browseMode: "inbox",
      threads: [thread("Parent")],
      creations: [creation({ parentThreadKey: "codex:Parent", sourceThreadKey: "codex:Parent" })],
      drafts: [subthreadDraft()],
    });

    expect(rowNames(screen.getByRole("list", { name: "Sub-threads of Parent" })))
      .toEqual([DRAFT_ROW, "Add a crop tool, starting in PwrSnap"]);
  });

  it("titles itself with the first line of its draft", () => {
    renderSidebar({
      browseMode: "inbox",
      threads: [thread("Parent")],
      creations: [],
      drafts: [subthreadDraft({
        launchpad: { ...subthreadDraft().launchpad, prompt: "\n  Check the Authorize state\nafter cancel" },
      })],
    });

    const row = screen.getByRole("button", { name: "Check the Authorize state, sub-thread draft under Parent" });
    expect(row.closest(".thread-row")!.querySelector(".thread-row__title"))
      .toHaveTextContent(/^Check the Authorize state$/);
  });

  it("waits at the top and names its parent when the parent is not in the lens", () => {
    renderSidebar({
      browseMode: "inbox",
      threads: [thread("Older thread")],
      creations: [],
      drafts: [subthreadDraft({ parentThreadTitle: "Fix the Authorize button" })],
    });

    const row = screen.getByRole("button", { name: "New sub-thread draft, under Fix the Authorize button" });
    expect(rowNames(row.closest<HTMLElement>(".sidebar-list")!))
      .toEqual(["New sub-thread draft, under Fix the Authorize button", "Older thread"]);
    expect(row.closest(".thread-row")!.querySelector(".thread-row__chip--subthread-parent"))
      .toHaveTextContent("Fix the Authorize button");
  });

  it("names its parent in the Directories lens's unplaced rows too", () => {
    renderSidebar({
      browseMode: "directories",
      threads: [thread("Older thread")],
      creations: [],
      drafts: [subthreadDraft()],
    });

    const unplaced = screen.getByRole("list", { name: "Starting threads" });
    expect(rowNames(unplaced)).toEqual([DRAFT_ROW]);
    expect(unplaced.querySelector(".thread-row__chip--subthread-parent")).toHaveTextContent("Parent");
  });

  it("names no parent where it sits under the parent", () => {
    renderSidebar({ browseMode: "inbox", threads: [thread("Parent")], creations: [], drafts: [subthreadDraft()] });

    expect(document.querySelector(".thread-row__chip--subthread-parent")).toBeNull();
  });

  it("is not in Drafts, where unsent replies live", () => {
    renderSidebar({ browseMode: "drafts", threads: [thread("Parent")], creations: [], drafts: [subthreadDraft()] });

    expect(screen.queryByRole("button", { name: DRAFT_ROW })).not.toBeInTheDocument();
  });

  it("offers Detach from Parent and Discard Sub-thread from its menu", () => {
    const onDetachSubthreadDraft = vi.fn();
    const onDiscardSubthreadDraft = vi.fn();
    const draft = subthreadDraft();
    renderSidebar({
      browseMode: "inbox",
      threads: [thread("Parent")],
      creations: [],
      drafts: [draft],
      onDetachSubthreadDraft,
      onDiscardSubthreadDraft,
    });

    const card = screen.getByRole("button", { name: DRAFT_ROW }).closest(".thread-row")!;
    fireEvent.contextMenu(card, { clientX: 20, clientY: 40 });
    const menu = screen.getByRole("menu", { name: "Actions for the sub-thread draft under Parent" });
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent))
      .toEqual(["Detach from Parent", "Discard Sub-thread"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Detach from Parent" }));
    expect(onDetachSubthreadDraft).toHaveBeenCalledWith(draft);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.contextMenu(card, { clientX: 20, clientY: 40 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Discard Sub-thread" }));
    expect(onDiscardSubthreadDraft).toHaveBeenCalledWith(draft);
  });
});

describe("pendingThreadTitleLine", () => {
  it.each(["-", "*", "+", "---", "###", "1."])("skips a pasted Markdown marker (%s) before the title", (marker) => {
    expect(pendingThreadTitleLine(`${marker}\n\nPrepare dependency updates\nMore context`))
      .toBe("Prepare dependency updates");
    expect(pendingThreadTitleLine(marker)).toBe("");
  });

  it("takes the first line that has text", () => {
    expect(pendingThreadTitleLine("\n  First line \nsecond")).toBe("First line");
    expect(pendingThreadTitleLine("   ")).toBe("");
    expect(pendingThreadTitleLine(undefined)).toBe("");
  });
});

describe("interleaveStartingSubthreads", () => {
  const depths: Record<string, number> = { "codex:A": 1, "codex:A1": 2, "codex:B": 1 };
  const subtree = [thread("A"), thread("A1", { parentThreadId: "A" }), thread("B")];
  const place = (patch: Partial<PendingLaunchpadCreation>) =>
    interleaveStartingSubthreads({
      trayKey: "codex:P",
      subtree,
      depthOf: (key) => depths[key] ?? 1,
      creations: [creation(patch)],
    }).map((entry) => entry.kind === "thread" ? entry.thread.id : `starting@${entry.depth}`);

  it("puts a child of the tray owner first", () => {
    expect(place({ parentThreadKey: "codex:P", sourceThreadKey: "codex:P" }))
      .toEqual(["starting@1", "A", "A1", "B"]);
  });

  it("puts a sibling after its source's whole subtree", () => {
    expect(place({ parentThreadKey: "codex:P", sourceThreadKey: "codex:A" }))
      .toEqual(["A", "A1", "starting@1", "B"]);
  });

  it("nests a grandchild directly under its parent", () => {
    expect(place({ parentThreadKey: "codex:A", sourceThreadKey: "codex:A" }))
      .toEqual(["A", "starting@2", "A1", "B"]);
  });

  it("leaves a tray alone when the parent is elsewhere", () => {
    expect(place({ parentThreadKey: "codex:Q", sourceThreadKey: "codex:Q" })).toEqual(["A", "A1", "B"]);
  });

  it("keeps nested starts inside a source subtree when several starts share its end", () => {
    const result = interleaveStartingSubthreads({ trayKey: "codex:P", subtree,
      depthOf: (key) => depths[key] ?? 1,
      creations: [
        creation({ selectionKey: "sibling", parentThreadKey: "codex:P", sourceThreadKey: "codex:A" }),
        creation({ selectionKey: "nested", parentThreadKey: "codex:A", sourceThreadKey: "codex:A1" }),
        creation({ selectionKey: "new sibling", parentThreadKey: "codex:P", sourceThreadKey: "codex:A" }),
      ],
    });
    expect(result.map((entry) => entry.kind === "thread" ? entry.thread.id : entry.creation.selectionKey))
      .toEqual(["A", "A1", "nested", "new sibling", "sibling", "B"]);
  });

  it("reads the original tray identities once for overlapping starts", () => {
    let reads = 0;
    const subtree = Array.from({ length: 32 }, (_, index) => ({
      ...thread(`row-${index}`), get id() { reads++; return `row-${index}`; },
    }));
    const starts = Array.from({ length: 8 }, (_, index) => creation({ selectionKey: `${index}`,
      parentThreadKey: "codex:P", sourceThreadKey: `codex:row-${subtree.length - 1}` }));
    const result = interleaveStartingSubthreads({ trayKey: "codex:P", subtree, depthOf: () => 1, creations: starts });
    expect(result.slice(subtree.length).map((entry) => entry.kind === "starting" ? entry.creation : undefined)).toEqual(starts.toReversed());
    expect(reads).toBeLessThanOrEqual(subtree.length);
  });
});

it("indexes directory names once as peer starts add placeholder projects", () => {
  let labels = 0;
  const directories: NavigationDirectorySummary[] = Array.from({ length: 32 }, (_, index) => ({
    key: `directory:/host/project-${index}`, kind: "directory", path: `/host/project-${index}`,
    threadKeys: [], needsAttentionCount: 0,
    get label() { labels++; return `Project ${index}`; },
  }));
  const creations = Array.from({ length: 12 }, (_, index) => creation({ target: PEER_TARGET,
    directoryKey: `directory:/peer/missing-${index}`, directoryLabel: `Missing ${index}`,
    launchpad: { ...creation().launchpad, directoryPath: `/peer/missing-${index}` },
  }));
  const result = withStartingPlaceholderDirectories(directories, creations, undefined, (placeholder) => placeholder);
  expect(result).toHaveLength(directories.length + creations.length);
  expect(labels).toBeLessThanOrEqual(directories.length * 3);
});
