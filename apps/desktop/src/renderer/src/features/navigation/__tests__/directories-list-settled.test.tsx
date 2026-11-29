import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { FixtureDirectoriesList as DirectoriesList } from "../../../test/navigation-presentation-fixture";
import { buildLargeDirectoryFixture } from "./fixtures/directory-performance";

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

it("lists settled roots once the section is opened, and folds it on its own key", () => {
  const { list, order, onSetDirectorySettledCollapsed, onSetDirectoryThreadsCollapsed } = renderProject({ settled: 2, settledCollapsed: false });
  expect(order()).toEqual(["thread 1", "[unpinned]", "thread 2", "thread 3", "[settled]", "thread 4", "thread 5"]);
  fireEvent.click(within(list).getByRole("button", { name: "Hide settled threads for Project 1" }));
  expect(onSetDirectorySettledCollapsed).toHaveBeenCalledWith(expect.objectContaining({ key: expect.any(String) }), true);
  expect(onSetDirectoryThreadsCollapsed).not.toHaveBeenCalled();
});

it("keeps Settled reachable while Unpinned is folded", () => {
  const { order } = renderProject({ settled: 2, settledCollapsed: false, directoryThreadsCollapsed: true });
  expect(order()).toEqual(["thread 1", "[unpinned]", "[settled]", "thread 4", "thread 5"]);
});

it("moves a settled sub-thread out of its parent's tray and draws it with its own tray in Settled", () => {
  const { order } = renderProject({ settled: 0, settledCollapsed: false, tray: { settle: [3] } });
  expect(order()).toEqual(["thread 1", "[unpinned]", "thread 2", "thread 5", "[settled]", "thread 3", "›thread 4"]);
});

it("files a settled thread's tray with it, its own settled sub-threads included", () => {
  const { order } = renderProject({ settled: 0, settledCollapsed: false, tray: { settle: [2, 3] } });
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
