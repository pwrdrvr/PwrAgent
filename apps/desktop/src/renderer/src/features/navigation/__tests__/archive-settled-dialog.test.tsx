import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import { buildThreadIdentityKey, type NavigationDirectorySummary, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { THREAD_SETTLE_FEDERATION_CAPABILITY } from "@pwragent/shared/contracts/thread-settle";
import { threadSummaryIdentityKey } from "../../../lib/federated-thread-events";
import { tabEscapes } from "../../../test/tab-walk";
import { FixtureSidebar as Sidebar } from "../../../test/navigation-presentation-fixture";
import { ArchiveSettledLauncherContext } from "../../maintenance/thread-maintenance-launcher";
import { ARCHIVE_SETTLED_AGE_OPTIONS } from "../archive-settled";
import { ArchiveSettledDialog } from "../ArchiveSettledDialog";
import { PROJECT_CARD_HOVER_DELAY_MS } from "../ProjectHeaderCard";
import { buildLargeDirectoryFixture } from "./fixtures/directory-performance";

const DAY_MS = 86_400_000;
const BASE_NOW = new Date(2026, 4, 30, 12, 0, 0, 0).getTime();

const CODEX_BACKEND = {
  kind: "codex",
  label: "Codex",
  available: true,
  methods: [],
  capabilities: { archiveThread: true, interruptTurn: true },
  executionModes: [],
} as unknown as BackendSummary;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function mockSidebarLayout(): void {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("sidebar")) return new DOMRect(0, 0, 440, 900);
    if (this.classList.contains("pr-status-card")) return new DOMRect(450, 100, 312, 320);
    if (this.classList.contains("tooltip-hover-bridge")) return new DOMRect(440, 100, 10, 320);
    return new DOMRect(8, 120, 424, 48);
  });
}

describe("Archive Settled menu and confirmation dialog", () => {
  it("opens Archive Settled ▸ from the Settled header, navigates with keyboard, confirms, and archives descendant-first", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(BASE_NOW);

    const fixture = buildLargeDirectoryFixture({
      pinnedThreadsPerDirectory: 1,
      unpinnedThreadsPerDirectory: 4,
      directoryThreadsCollapsed: false,
    });
    // threads[0] = pinned, threads[1] = unpinned, threads[2] = settled 20d ago (parent of threads[3]), threads[4] = settled 2d ago
    const oldParent = fixture.threads[2]!;
    const oldChild = fixture.threads[3]!;
    const recentSettled = fixture.threads[4]!;
    oldParent.settledAt = BASE_NOW - 20 * DAY_MS;
    oldParent.title = "Old settled parent";
    oldChild.parentThreadId = oldParent.id;
    oldChild.parentThreadBackend = oldParent.source;
    oldChild.title = "Old settled child";
    recentSettled.settledAt = BASE_NOW - 2 * DAY_MS;
    recentSettled.title = "Recent settled thread";

    const archivedOrder: string[] = [];
    const onArchiveThreads = vi.fn(async (threads: NavigationThreadSummary[]) => {
      for (const thread of threads) archivedOrder.push(thread.id);
      return threads.map((thread) => ({ backend: thread.source, threadId: thread.id, remote: false }));
    });

    render(
      <Sidebar
        backends={[CODEX_BACKEND]}
        browseMode="directories"
        directories={fixture.directories}
        loading={false}
        selectedItemKey={buildThreadIdentityKey(fixture.threads[0]!.source, fixture.threads[0]!.id)}
        snoozeClockNow={BASE_NOW}
        threads={fixture.threads}
        onArchiveThreads={onArchiveThreads}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetDirectorySettledCollapsed={async () => undefined}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Archive Settled in Project 1" });
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(trigger);

    const menu = screen.getByRole("menu", { name: "Archive settled threads in Project 1" });
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Older than 1 day…",
      "Older than 3 days…",
      "Older than 7 days…",
      "Older than 30 days…",
      "All settled…",
    ]);

    // useMenuNavigation moves focus through items with ArrowDown and closes on Escape.
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();

    // Reopen, toggle closed by clicking the trigger again, then reopen and choose "Older than 7 days…".
    fireEvent.click(trigger);
    expect(screen.getByRole("menu", { name: "Archive settled threads in Project 1" })).toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "Older than 7 days…" }));

    const dialog = await screen.findByRole("dialog");
    await vi.waitFor(() => {
      expect(within(dialog).getByRole("heading", { name: "Archive 2 threads in Project 1?" })).toBeInTheDocument();
    });
    expect(within(dialog).getByText("Old settled parent")).toBeInTheDocument();
    expect(within(dialog).queryByText("Recent settled thread")).toBeNull();
    expect(within(dialog).getByText(/Includes 1 sub-thread inside settled trays/)).toBeInTheDocument();
    expect(tabEscapes(dialog)).toEqual({ forward: [], backward: [] });

    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Archive 2 threads" }));
    });
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    expect(onArchiveThreads).toHaveBeenCalledTimes(1);
    expect(onArchiveThreads).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ includeSubthreads: false, sequential: true }),
    );
    // Child archives strictly before its settled parent.
    expect(archivedOrder).toEqual([oldChild.id, oldParent.id]);
  });

  it("closes while archiving, and a finished batch never closes the dialog opened after it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(BASE_NOW);
    const fixture = buildLargeDirectoryFixture({
      pinnedThreadsPerDirectory: 1,
      unpinnedThreadsPerDirectory: 3,
      directoryThreadsCollapsed: false,
    });
    fixture.threads[2]!.settledAt = BASE_NOW - 20 * DAY_MS;
    let finish!: () => void;
    const onArchiveThreads = vi.fn((threads: NavigationThreadSummary[]) => new Promise<ReturnType<typeof refsOf>>((resolve) => {
      finish = () => resolve(refsOf(threads));
    }));
    const refsOf = (threads: NavigationThreadSummary[]) =>
      threads.map((thread) => ({ backend: thread.source, threadId: thread.id, remote: false }));
    render(
      <Sidebar
        backends={[CODEX_BACKEND]}
        browseMode="directories"
        directories={fixture.directories}
        loading={false}
        selectedItemKey={buildThreadIdentityKey(fixture.threads[0]!.source, fixture.threads[0]!.id)}
        snoozeClockNow={BASE_NOW}
        threads={fixture.threads}
        onArchiveThreads={onArchiveThreads}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetDirectorySettledCollapsed={async () => undefined}
      />,
    );
    const open = async () => {
      fireEvent.click(screen.getByRole("button", { name: "Archive Settled in Project 1" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Older than 7 days…" }));
      const dialog = await screen.findByRole("dialog");
      await vi.waitFor(() => expect(within(dialog).getByRole("button", { name: "Archive 1 thread" })).toBeInTheDocument());
      return dialog;
    };
    const first = await open();
    await act(async () => { fireEvent.click(within(first).getByRole("button", { name: "Archive 1 thread" })); });
    // Archiving never holds the operator here: Close is enabled and closes.
    fireEvent.click(within(first).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    const second = await open();
    await act(async () => { finish(); });
    expect(second).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBe(second);
  });

  it("makes no age claim after losing the directory between pages", async () => {
    const getNavigationQueryPage = vi.fn().mockResolvedValueOnce({
      protocol: 2, generation: "g1", ownerEpoch: "e1", coverage: { state: "complete" },
      entries: [{ row: { id: "a", source: "codex", settledAt: BASE_NOW - 60 * DAY_MS } }],
      complete: false, nextCursor: "next",
    }).mockRejectedValueOnce(new Error("Federation peer peer disconnected."));
    vi.stubGlobal("pwragent", { getNavigationQueryPage });
    try {
      render(<ArchiveSettledDialog directory={{ key: "project", label: "Project 1" }}
        option={ARCHIVE_SETTLED_AGE_OPTIONS[1]!} now={BASE_NOW} loadedThreads={[]} canArchive={() => true}
        archive={vi.fn()} onClose={vi.fn()} />);
      const dialog = within(screen.getByRole("dialog"));
      expect(await dialog.findByText("No settled threads to archive in Project 1.")).toBeInTheDocument();
      expect(getNavigationQueryPage).toHaveBeenCalledTimes(2);
      expect(dialog.queryByRole("alert")).toBeNull();
      expect(dialog.queryByRole("button", { name: /^Archive / })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not claim a thread stayed when the archive reply was lost", async () => {
    const fixture = buildLargeDirectoryFixture({
      pinnedThreadsPerDirectory: 1, unpinnedThreadsPerDirectory: 2, directoryThreadsCollapsed: false,
    });
    const thread = fixture.threads[2]!;
    thread.settledAt = BASE_NOW - 60 * DAY_MS;
    render(<ArchiveSettledDialog directory={fixture.directories[0]!}
      option={ARCHIVE_SETTLED_AGE_OPTIONS[1]!} now={BASE_NOW} loadedThreads={[thread]} canArchive={() => true}
      archive={async ([row], _, reporter) => {
        reporter.failed(row!, "Federation peer peer disconnected.");
        return 0;
      }} onClose={vi.fn()} />);
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.click(await dialog.findByRole("button", { name: "Archive 1 thread" }));
    expect(await dialog.findByText(/unconfirmed/i)).toBeInTheDocument();
    expect(dialog.queryByText(/remains? in Settled/)).toBeNull();
    expect(dialog.queryByRole("alert")).toBeNull();
  });

  // App provides the launcher in every window, a peer's included, so the
  // choice runs in the session that minimizes to a notice, not in this
  // dialog, whose run is gone once it closes.
  it("hands the chosen age to the Archive Settled session when the app provides one", () => {
    const fixture = buildLargeDirectoryFixture({
      pinnedThreadsPerDirectory: 1,
      unpinnedThreadsPerDirectory: 2,
      directoryThreadsCollapsed: false,
    });
    fixture.threads[2]!.settledAt = BASE_NOW - 20 * DAY_MS;
    const openArchiveSettled = vi.fn();

    render(
      <ArchiveSettledLauncherContext.Provider value={openArchiveSettled}>
        <Sidebar
          backends={[CODEX_BACKEND]}
          browseMode="directories"
          directories={fixture.directories}
          loading={false}
          selectedItemKey={buildThreadIdentityKey(fixture.threads[0]!.source, fixture.threads[0]!.id)}
          snoozeClockNow={BASE_NOW}
          threads={fixture.threads}
          onArchiveThread={async () => undefined}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
          onSetDirectorySettledCollapsed={async () => undefined}
        />
      </ArchiveSettledLauncherContext.Provider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Archive Settled in Project 1" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Older than 7 days…" }));

    expect(openArchiveSettled).toHaveBeenCalledTimes(1);
    expect(openArchiveSettled).toHaveBeenCalledWith(
      expect.objectContaining({ label: "Project 1" }),
      expect.objectContaining({ id: "7d" }),
    );
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows empty state when no settled threads match the chosen age filter", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(BASE_NOW);

    const fixture = buildLargeDirectoryFixture({
      pinnedThreadsPerDirectory: 1,
      unpinnedThreadsPerDirectory: 2,
      directoryThreadsCollapsed: false,
    });
    fixture.threads[2]!.settledAt = BASE_NOW - 2 * DAY_MS;

    render(
      <Sidebar
        backends={[CODEX_BACKEND]}
        browseMode="directories"
        directories={fixture.directories}
        loading={false}
        selectedItemKey={buildThreadIdentityKey(fixture.threads[0]!.source, fixture.threads[0]!.id)}
        snoozeClockNow={BASE_NOW}
        threads={fixture.threads}
        onArchiveThread={async () => undefined}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetDirectorySettledCollapsed={async () => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Archive Settled in Project 1" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Older than 30 days…" }));

    const dialog = await screen.findByRole("dialog");
    await vi.waitFor(() => {
      expect(within(dialog).getByText("No settled threads to archive in Project 1.")).toBeInTheDocument();
    });
    expect(within(dialog).queryByRole("button", { name: /^Archive / })).toBeNull();
  });

  it("shows discovery failure without false empty-list summary text when paged discovery fails", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(BASE_NOW);

    const fixture = buildLargeDirectoryFixture({
      pinnedThreadsPerDirectory: 1,
      unpinnedThreadsPerDirectory: 2,
      directoryThreadsCollapsed: false,
    });
    fixture.threads[2]!.settledAt = BASE_NOW - 10 * DAY_MS;

    const windowWithApi = window as Window & { pwragent?: unknown };
    const previousDesktopApi = windowWithApi.pwragent;
    windowWithApi.pwragent = {
      getNavigationQueryPage: vi.fn(async () => ({
        protocol: 2 as const,
        generation: "g1",
        ownerEpoch: "e1",
        countsRevision: "r1",
        complete: false,
        coverage: { state: "degraded" as const },
        entries: [],
      })),
      releaseNavigationQuery: vi.fn(async () => undefined),
    };

    try {
      render(
        <Sidebar
          backends={[CODEX_BACKEND]}
          browseMode="directories"
          directories={fixture.directories}
          loading={false}
          selectedItemKey={buildThreadIdentityKey(fixture.threads[0]!.source, fixture.threads[0]!.id)}
          snoozeClockNow={BASE_NOW}
          threads={fixture.threads}
          onArchiveThread={async () => undefined}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
          onSetDirectorySettledCollapsed={async () => undefined}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Archive Settled in Project 1" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Older than 7 days…" }));

      const dialog = await screen.findByRole("dialog");
      await vi.waitFor(() => {
        expect(within(dialog).getByRole("alert")).toHaveTextContent(/provider did not list its threads/i);
      });
      expect(within(dialog).getByText("Could not read settled threads. No threads were archived.")).toBeInTheDocument();
      expect(within(dialog).queryByText(/No settled threads in Project 1/i)).toBeNull();
      expect(within(dialog).queryByRole("button", { name: /^Archive / })).toBeNull();
    } finally {
      windowWithApi.pwragent = previousDesktopApi;
    }
  });
});

describe("Thread hover card Settle split button", () => {
  function hoverRow(target: NavigationThreadSummary): HTMLElement {
    const key = threadSummaryIdentityKey(target);
    const shell = document.querySelector<HTMLElement>(`.thread-row-shell[data-thread-key="${CSS.escape(key)}"]`);
    if (!shell) throw new Error(`No row shell for ${key}`);
    const title = shell.querySelector<HTMLElement>(".thread-row__title")!;
    const sidebar = document.querySelector<HTMLElement>(".sidebar")!;
    fireEvent.mouseOut(sidebar, { relatedTarget: title });
    fireEvent.mouseOver(title, { relatedTarget: sidebar });
    act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
    const card = document.querySelector<HTMLElement>(".sidebar-thread-card");
    if (!card) throw new Error(`Hover card did not open for ${key}`);
    return card;
  }

  function makeCardThread(id: string, overrides: Partial<NavigationThreadSummary> = {}): NavigationThreadSummary {
    return {
      id,
      title: `Thread ${id}`,
      titleSource: "explicit",
      source: "codex",
      executionMode: "default",
      createdAt: BASE_NOW - 10_000,
      updatedAt: BASE_NOW - 5_000,
      threadStatus: "idle",
      inbox: { inInbox: false, reason: "new-thread" },
      linkedDirectories: [],
      ...overrides,
    };
  }

  it("renders all five states (now, active, settled, snoozed, peer without capability) and runs Settle, Unsettle, Wake, and Snooze", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_NOW);
    mockSidebarLayout();

    const idleThread = makeCardThread("now");
    const activeThread = makeCardThread("active", { threadStatus: "active" });
    const settledThread = makeCardThread("settled", { settledAt: BASE_NOW - 60_000 });
    const snoozedThread = makeCardThread("snoozed", {
      snoozedAt: BASE_NOW - 60_000,
      snoozedUntil: BASE_NOW + 3_600_000,
    });
    const legacyPeerThread = makeCardThread("legacy-peer", {
      federation: {
        ref: {
          backend: "codex",
          threadId: "legacy-peer",
          target: { scope: "remote", instanceId: "older-peer" },
        },
        instanceLabel: "Older Peer",
        peerStatus: "connected",
        capabilities: ["thread_navigation"],
      },
    });
    const capablePeerThread = makeCardThread("capable-peer", {
      federation: {
        ref: {
          backend: "codex",
          threadId: "capable-peer",
          target: { scope: "remote", instanceId: "modern-peer" },
        },
        instanceLabel: "Modern Peer",
        peerStatus: "connected",
        capabilities: ["thread_navigation", THREAD_SETTLE_FEDERATION_CAPABILITY],
      },
    });

    const onSetThreadSettled = vi.fn(async () => ({ backend: "codex" as const, threadId: "x" }));
    const onSetThreadSnooze = vi.fn(async () => ({ backend: "codex" as const, threadId: "x" }));

    const threads = [idleThread, activeThread, settledThread, snoozedThread, legacyPeerThread, capablePeerThread];
    const directory: NavigationDirectorySummary = {
      key: "directory:/fixture/cards", kind: "directory", label: "Cards", path: "/fixture/cards",
      threadKeys: threads.map(threadSummaryIdentityKey), needsAttentionCount: 0, settledCollapsed: false, snoozedCollapsed: false,
    };
    render(
      <Sidebar
        backends={[CODEX_BACKEND]}
        browseMode="directories"
        directories={[directory]}
        selectedItemKey={threadSummaryIdentityKey(idleThread)}
        inboxThreads={threads}
        loading={false}
        snoozeClockNow={BASE_NOW}
        threads={threads}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        onSetThreadSettled={onSetThreadSettled}
        onSetThreadSnooze={onSetThreadSnooze}
      />,
    );

    // 1. now: Settle main half works, caret opens inline Snooze choices.
    const nowCard = hoverRow(idleThread);
    expect(nowCard.querySelector('[data-settle-state="now"]')).not.toBeNull();
    const caret = nowCard.querySelector<HTMLButtonElement>(".sidebar-thread-card__settle-caret")!;
    fireEvent.click(caret);
    const choices = nowCard.querySelector<HTMLElement>('[data-testid="thread-card-snooze-choices"]')!;
    expect(choices).toBeInTheDocument();
    expect(choices).toHaveTextContent("In 1 hour");
    expect(choices).toHaveTextContent("Custom time…");
    const expectedSnoozeUntil = BASE_NOW + 3_600_000;
    await act(async () => {
      fireEvent.click(within(choices).getByText("In 1 hour"));
    });
    expect(onSetThreadSnooze).toHaveBeenCalledWith(
      expect.objectContaining({ id: "now" }),
      expectedSnoozeUntil,
    );

    // Reopen "now" and click Settle.
    const nowCard2 = hoverRow(idleThread);
    await act(async () => {
      fireEvent.click(nowCard2.querySelector<HTMLButtonElement>(".sidebar-thread-card__settle-primary")!);
    });
    expect(onSetThreadSettled).toHaveBeenCalledWith(expect.objectContaining({ id: "now" }), true);

    // 2. active: Settle main half disabled with reason, Snooze caret still opens choices.
    const activeCard = hoverRow(activeThread);
    expect(activeCard.querySelector('[data-settle-state="active"]')).not.toBeNull();
    const activePrimary = activeCard.querySelector<HTMLButtonElement>(".sidebar-thread-card__settle-primary")!;
    expect(activePrimary).toHaveAttribute("aria-disabled", "true");
    expect(activePrimary).toHaveAttribute("data-tooltip", "Working now; settle it once it is idle");
    onSetThreadSettled.mockClear();
    fireEvent.click(activePrimary);
    expect(onSetThreadSettled).not.toHaveBeenCalled();
    fireEvent.click(activeCard.querySelector<HTMLButtonElement>(".sidebar-thread-card__settle-caret")!);
    expect(activeCard.querySelector('[data-testid="thread-card-snooze-choices"]')).not.toBeNull();

    // 3. settled: main half says Unsettle and calls setThreadSettled(false).
    const settledCard = hoverRow(settledThread);
    expect(settledCard.querySelector('[data-settle-state="settled"]')).not.toBeNull();
    const unsettleBtn = settledCard.querySelector<HTMLButtonElement>(".sidebar-thread-card__settle-primary")!;
    expect(unsettleBtn).toHaveTextContent("Unsettle");
    await act(async () => {
      fireEvent.click(unsettleBtn);
    });
    expect(onSetThreadSettled).toHaveBeenCalledWith(expect.objectContaining({ id: "settled" }), false);

    // 4. snoozed: main half says Wake and calls setThreadSnooze(null).
    const snoozedCard = hoverRow(snoozedThread);
    expect(snoozedCard.querySelector('[data-settle-state="snoozed"]')).not.toBeNull();
    const wakeBtn = snoozedCard.querySelector<HTMLButtonElement>(".sidebar-thread-card__settle-primary")!;
    expect(wakeBtn).toHaveTextContent("Wake");
    onSetThreadSnooze.mockClear();
    await act(async () => {
      fireEvent.click(wakeBtn);
    });
    expect(onSetThreadSnooze).toHaveBeenCalledWith(expect.objectContaining({ id: "snoozed" }), null);

    // 5. peer lacking thread_settle_snooze: no Settle split button at all.
    const legacyCard = hoverRow(legacyPeerThread);
    expect(legacyCard.querySelector(".sidebar-thread-card__settle-split")).toBeNull();

    // Capable peer DOES show the Settle split button, and Custom time… opens the snooze dialog.
    const capableCard = hoverRow(capablePeerThread);
    expect(capableCard.querySelector('[data-settle-state="now"]')).not.toBeNull();
    fireEvent.click(capableCard.querySelector<HTMLButtonElement>(".sidebar-thread-card__settle-caret")!);
    const peerChoices = capableCard.querySelector<HTMLElement>('[data-testid="thread-card-snooze-choices"]')!;
    fireEvent.click(within(peerChoices).getByText("Custom time…"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByLabelText("Wake date")).toBeInTheDocument();
  });
});
