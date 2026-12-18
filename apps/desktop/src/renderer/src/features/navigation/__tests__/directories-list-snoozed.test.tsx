import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { THREAD_SNOOZE_FEDERATION_CAPABILITY } from "@pwragent/shared/contracts/thread-snooze";
import {
  FixtureDirectoriesList as DirectoriesList,
  FixtureSidebar as Sidebar,
} from "../../../test/navigation-presentation-fixture";
import { buildLargeDirectoryFixture } from "./fixtures/directory-performance";

afterEach(cleanup);

const BASE_NOW = new Date(2026, 4, 15, 10, 0, 0, 0).getTime();
const WAKE_SOON = BASE_NOW + 60 * 60 * 1000;
const WAKE_LATER = BASE_NOW + 3 * 60 * 60 * 1000;

function renderSnoozeProject(options: {
  snoozedPinned?: boolean;
  snoozedUnpinned?: number;
  settled?: number;
  snoozedCollapsed?: boolean;
  now?: number;
  lastSeenAt?: number;
}) {
  const now = options.now ?? BASE_NOW;
  const fixture = buildLargeDirectoryFixture({
    pinnedThreadsPerDirectory: 2,
    unpinnedThreadsPerDirectory: 3,
    directoryThreadsCollapsed: false,
  });
  // threads: 0,1 = pinned; 2,3,4 = unpinned.
  if (options.snoozedPinned) {
    fixture.threads[0]!.snoozedAt = BASE_NOW - 1_000;
    fixture.threads[0]!.snoozedUntil = WAKE_SOON;
    fixture.threads[0]!.inbox = {
      inInbox: false,
      ...(options.lastSeenAt !== undefined ? { lastSeenAt: options.lastSeenAt } : { lastSeenAt: BASE_NOW - 2_000 }),
    };
  }
  const unpinnedCount = options.snoozedUnpinned ?? 0;
  for (let i = 0; i < unpinnedCount; i += 1) {
    const target = fixture.threads[2 + i]!;
    target.snoozedAt = BASE_NOW - 1_000;
    target.snoozedUntil = i === 0 ? WAKE_LATER : WAKE_LATER + 60 * 60 * 1000;
  }
  const settledCount = options.settled ?? 0;
  for (let i = 0; i < settledCount; i += 1) {
    fixture.threads[fixture.threads.length - 1 - i]!.settledAt = BASE_NOW - 5_000;
  }
  const directories = fixture.directories.map((directory) => ({
    ...directory,
    ...(options.snoozedCollapsed !== undefined ? { snoozedCollapsed: options.snoozedCollapsed } : {}),
  }));
  const onSetDirectorySnoozedCollapsed = vi.fn(async () => undefined);
  const onSetDirectorySettledCollapsed = vi.fn(async () => undefined);
  const onSetDirectoryThreadsCollapsed = vi.fn(async () => undefined);
  const selected = fixture.threads[1]!;

  const rendered = render(
    <DirectoriesList
      directories={directories}
      selectedItemKey={buildThreadIdentityKey(selected.source, selected.id)}
      snoozeClockNow={now}
      threads={fixture.threads}
      onOpenLaunchpad={async () => undefined}
      onOpenThreadContextMenu={() => undefined}
      onReorderThreadPins={async () => undefined}
      onSelectThread={() => undefined}
      onSetDirectoryThreadsCollapsed={onSetDirectoryThreadsCollapsed}
      onSetDirectorySnoozedCollapsed={onSetDirectorySnoozedCollapsed}
      onSetDirectorySettledCollapsed={onSetDirectorySettledCollapsed}
      onSetSubthreadsCollapsed={async () => undefined}
      onUpdateSubthreadOrder={async () => undefined}
    />,
  );
  const list = screen.getByRole("list", { name: "Threads in Project 1" });
  const order = () =>
    [...list.querySelectorAll<HTMLElement>("[data-thread-row-key], .directory-row__thread-divider")].map((node) =>
      node.dataset.section
        ? `[${node.dataset.section}]`
        : node.textContent?.match(/thread \d+/)?.[0] ?? "?",
    );
  return {
    ...rendered,
    fixture,
    directories,
    list,
    order,
    onSetDirectorySnoozedCollapsed,
    onSetDirectorySettledCollapsed,
    onSetDirectoryThreadsCollapsed,
  };
}

describe("Snoozed section in DirectoriesList", () => {
  it("omits the Snoozed section when no threads are snoozed", () => {
    const { list, order } = renderSnoozeProject({});
    expect(list.querySelector('[data-section="snoozed"]')).toBeNull();
    expect(order()).toEqual(["thread 1", "thread 2", "[unpinned]", "thread 3", "thread 4", "thread 5"]);
  });

  it("renders Snoozed between Unpinned and Settled, folded by default, with count and next-wake readout", () => {
    const { list, order, onSetDirectorySnoozedCollapsed, onSetDirectorySettledCollapsed, onSetDirectoryThreadsCollapsed } =
      renderSnoozeProject({ snoozedPinned: true, snoozedUnpinned: 1, settled: 1 });

    expect(list).toHaveClass("directory-row__threads--snoozed");
    expect(list).toHaveClass("directory-row__threads--settled");
    expect(order()).toEqual(["thread 2", "[unpinned]", "thread 4", "[snoozed]", "[settled]"]);

    const divider = list.querySelector<HTMLButtonElement>('[data-section="snoozed"]')!;
    expect(divider).toHaveAttribute("aria-expanded", "false");
    expect(divider.getAttribute("aria-label")).toMatch(/Show snoozed threads for Project 1, next wake /);
    expect(divider.querySelector(".directory-row__thread-divider-count")?.getAttribute("data-count")).toBe("2");
    expect(divider.querySelector(".directory-row__thread-divider-wake")?.getAttribute("data-wake")).toMatch(/^· /);

    fireEvent.click(divider);
    expect(onSetDirectorySnoozedCollapsed).toHaveBeenCalledWith(expect.objectContaining({ key: expect.any(String) }), false);
    expect(onSetDirectorySettledCollapsed).not.toHaveBeenCalled();
    expect(onSetDirectoryThreadsCollapsed).not.toHaveBeenCalled();
  });

  it("moves a snoozed pinned thread into Snoozed while snoozed, then restores its pinned slot and shows Woke on wake", () => {
    // Before wake: thread 1 (pinnedRank 1) is hidden in Snoozed, shown when expanded.
    const { order, list, rerender, fixture, directories } = renderSnoozeProject({
      snoozedPinned: true,
      snoozedCollapsed: false,
      now: BASE_NOW,
      lastSeenAt: BASE_NOW - 2_000,
    });
    expect(order()).toEqual(["thread 2", "[unpinned]", "thread 3", "thread 4", "thread 5", "[snoozed]", "thread 1"]);
    expect(list.querySelector('[data-thread-snoozed="true"]')).not.toBeNull();
    expect(list.querySelector('[data-thread-woke="true"]')).toBeNull();

    // At wake (zero writes — only snoozeClockNow advances past WAKE_SOON):
    // thread 1 returns to slot 0 (before thread 2!), Snoozed disappears, and thread 1 shows the "Woke" marker!
    const selected = fixture.threads[1]!;
    rerender(
      <DirectoriesList
        directories={directories}
        selectedItemKey={buildThreadIdentityKey(selected.source, selected.id)}
        snoozeClockNow={WAKE_SOON}
        threads={fixture.threads}
        onOpenLaunchpad={async () => undefined}
        onOpenThreadContextMenu={() => undefined}
        onReorderThreadPins={async () => undefined}
        onSelectThread={() => undefined}
        onSetDirectoryThreadsCollapsed={async () => undefined}
        onSetDirectorySnoozedCollapsed={async () => undefined}
        onSetDirectorySettledCollapsed={async () => undefined}
        onSetSubthreadsCollapsed={async () => undefined}
        onUpdateSubthreadOrder={async () => undefined}
      />,
    );
    expect(order()).toEqual(["thread 1", "thread 2", "[unpinned]", "thread 3", "thread 4", "thread 5"]);
    expect(list.querySelector('[data-section="snoozed"]')).toBeNull();
    expect(within(list).getByText("Woke")).toBeInTheDocument();

    // Once seenAt >= snoozedUntil, the Woke marker clears.
    const seenThreads = fixture.threads.map((thread, index) =>
      index === 0 ? { ...thread, inbox: { ...thread.inbox, lastSeenAt: WAKE_SOON } } : thread,
    );
    rerender(
      <DirectoriesList
        directories={directories}
        selectedItemKey={buildThreadIdentityKey(selected.source, selected.id)}
        snoozeClockNow={WAKE_SOON}
        threads={seenThreads}
        onOpenLaunchpad={async () => undefined}
        onOpenThreadContextMenu={() => undefined}
        onReorderThreadPins={async () => undefined}
        onSelectThread={() => undefined}
        onSetDirectoryThreadsCollapsed={async () => undefined}
        onSetDirectorySnoozedCollapsed={async () => undefined}
        onSetDirectorySettledCollapsed={async () => undefined}
        onSetSubthreadsCollapsed={async () => undefined}
        onUpdateSubthreadOrder={async () => undefined}
      />,
    );
    expect(within(list).queryByText("Woke")).toBeNull();
  });
});

describe("Snooze context menu and custom time dialog in Sidebar", () => {
  it("opens Snooze ▸ presets, triggers snooze, supports Custom time…, and gates remote peers without thread_settle_snooze", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_NOW);
    try {
      const fixture = buildLargeDirectoryFixture({
        pinnedThreadsPerDirectory: 1,
        unpinnedThreadsPerDirectory: 1,
        directoryThreadsCollapsed: false,
      });
      const localThread = fixture.threads[0]!;
      const remoteUnsupported = fixture.threads[1]!;
      remoteUnsupported.federation = {
        ref: {
          backend: remoteUnsupported.source,
          threadId: remoteUnsupported.id,
          target: { scope: "remote", instanceId: "older-peer" },
        },
        instanceLabel: "Older Peer",
        peerStatus: "connected",
        capabilities: ["thread_navigation"],
      };
      const onSetThreadSnooze = vi.fn(async () => ({
        backend: localThread.source,
        threadId: localThread.id,
        snoozedUntil: WAKE_SOON,
        snoozedAt: BASE_NOW,
      }));

      // Pass a stale `snoozeClockNow` (2 hours behind Date.now()) to verify that
      // menu presets and Custom time… always use live Date.now().
      render(
        <Sidebar
          backends={[]}
          browseMode="directories"
          directories={fixture.directories}
          loading={false}
          selectedItemKey={buildThreadIdentityKey(localThread.source, localThread.id)}
          snoozeClockNow={BASE_NOW - 2 * 60 * 60 * 1000}
          threads={fixture.threads}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
          onSetThreadSnooze={onSetThreadSnooze}
        />,
      );

      // Open row context menu on localThread -> shows Snooze cascade.
      const localRow = screen.getByRole("button", { name: /thread 1/i });
      fireEvent.contextMenu(localRow);
      const snoozeRow = screen.getByRole("menuitem", { name: "Snooze" });
      fireEvent.click(snoozeRow);
      expect(screen.getByRole("menuitem", { name: /In 1 hour/i })).toBeInTheDocument();
      expect(screen.getByRole("menuitem", { name: /Tomorrow morning/i })).toBeInTheDocument();
      expect(screen.getByRole("menuitem", { name: /Next week/i })).toBeInTheDocument();

      // Open Custom time… dialog and verify past-time rejection + future submission against live Date.now().
      fireEvent.click(screen.getByRole("menuitem", { name: "Custom time…" }));
      expect(screen.getByRole("dialog")).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText("Wake date"), { target: { value: "2026-05-14" } });
      fireEvent.change(screen.getByLabelText("Wake time"), { target: { value: "09:00" } });
      fireEvent.click(screen.getByRole("button", { name: "Snooze" }));
      expect(screen.getByRole("alert")).toHaveTextContent("Choose a time in the future.");
      expect(onSetThreadSnooze).not.toHaveBeenCalled();

      fireEvent.change(screen.getByLabelText("Wake date"), { target: { value: "2026-05-16" } });
      fireEvent.change(screen.getByLabelText("Wake time"), { target: { value: "09:30" } });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Snooze" }));
      });
      expect(onSetThreadSnooze).toHaveBeenCalledWith(
        expect.objectContaining({ id: localThread.id }),
        new Date("2026-05-16T09:30").getTime(),
        undefined,
      );

      // Peer without thread_settle_snooze capability does NOT offer Snooze.
      expect(THREAD_SNOOZE_FEDERATION_CAPABILITY).toBe("thread_settle_snooze");
      const remoteRow = screen.getByRole("button", { name: /thread 2/i });
      fireEvent.contextMenu(remoteRow);
      expect(screen.queryByRole("menuitem", { name: "Snooze" })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
