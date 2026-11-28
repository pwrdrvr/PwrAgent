import "@testing-library/jest-dom/vitest";
import fc from "fast-check";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { buildThreadIdentityKey, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { FixtureDirectoriesList as DirectoriesList } from "../../../test/navigation-presentation-fixture";
import { buildLargeDirectoryFixture } from "./fixtures/directory-performance";

/**
 * Settle and Unsettle change a row's live summary before the owner's next
 * pages arrive. In that gap the sidebar must never draw a thread twice or in
 * the wrong section; it may leave a moved row out until the read. Once the
 * pages catch up, every thread is drawn exactly once, in its section, under
 * the parent that section shows.
 *
 * Thread 1 is the project's pin; threads 2–6 form trays under it or under
 * each other. The rule as a model sits beside the replay, written without the
 * renderer's helpers.
 */

const COUNT = 6;
type Scenario = {
  /** Each thread's parent by index, lower than its own; -1 for a root. Thread 1 (index 0) is the pinned root. */
  parents: number[];
  /** Settled as of the owner's last pages. Index 0 stays pinned. */
  ownerSettled: boolean[];
  /** Settle or Unsettle done since those pages. */
  toggled: boolean[];
  /** The open thread, whose ancestry the sidebar also reads. */
  selected: number;
};

const scenario: fc.Arbitrary<Scenario> = fc.record({
  parents: fc.tuple(...Array.from({ length: COUNT }, (_, index) => fc.integer({ min: -1, max: index - 1 }))),
  ownerSettled: fc.tuple(fc.constant(false), ...Array.from({ length: COUNT - 1 }, () => fc.boolean())),
  toggled: fc.tuple(fc.constant(false), ...Array.from({ length: COUNT - 1 }, () => fc.boolean())),
  selected: fc.integer({ min: 0, max: COUNT - 1 }),
});

function model(parents: readonly number[], settled: readonly boolean[]) {
  const inSettled = (index: number): boolean => settled[index]! || (parents[index]! >= 0 && inSettled(parents[index]!));
  const detached = (index: number) => settled[index]! && parents[index]! >= 0 && !inSettled(parents[index]!);
  return {
    section: (index: number) => inSettled(index) ? "settled" : "active",
    parent: (index: number) => parents[index]! < 0 || detached(index) ? undefined : parents[index]!,
  };
}

function threadsFor(base: readonly NavigationThreadSummary[], parents: readonly number[], settled: readonly boolean[]) {
  return base.map((thread, index): NavigationThreadSummary => {
    const { parentThreadId: _parent, parentThreadBackend: _backend, settledAt: _settled, ...rest } = thread;
    return {
      ...rest,
      ...(parents[index]! >= 0 ? { parentThreadId: base[parents[index]!]!.id, parentThreadBackend: base[parents[index]!]!.source } : {}),
      ...(settled[index] ? { settledAt: 1_000 + index } : {}),
    };
  });
}

type Drawn = { thread: number; section: "active" | "settled"; parent?: number };

/** What the list draws: each row's thread, its section, and the row it sits under. */
function drawn(list: HTMLElement): Drawn[] {
  const rows: Drawn[] = [];
  const stack: number[] = [];
  let section: Drawn["section"] = "active";
  for (const node of list.querySelectorAll<HTMLElement>("[data-thread-row-key], .directory-row__thread-divider")) {
    if (node.dataset.section) {
      section = node.dataset.section === "settled" ? "settled" : "active";
      stack.length = 0;
      continue;
    }
    const thread = Number(node.textContent?.match(/thread (\d+)/)?.[1]) - 1;
    const depth = Number(node.dataset.nestedDepth ?? 0);
    stack.length = depth;
    rows.push({ thread, section, ...(depth > 0 ? { parent: stack[depth - 1] } : {}) });
    stack.push(thread);
  }
  return rows;
}

function draw(live: NavigationThreadSummary[], owner: NavigationThreadSummary[] | undefined,
  directories: ReturnType<typeof buildLargeDirectoryFixture>["directories"], selected: number) {
  cleanup();
  render(
    <DirectoriesList
      directories={directories.map((directory) => ({ ...directory, settledCollapsed: false }))}
      // An open thread opens its project.
      selectedItemKey={buildThreadIdentityKey(live[selected]!.source, live[selected]!.id)}
      threads={live}
      {...(owner ? { ownerThreads: owner } : {})}
      onOpenLaunchpad={async () => undefined}
      onOpenThreadContextMenu={() => undefined}
      onReorderThreadPins={async () => undefined}
      onSelectThread={() => undefined}
      onSetDirectoryThreadsCollapsed={async () => undefined}
      onSetDirectorySettledCollapsed={async () => undefined}
      onSetSubthreadsCollapsed={async () => undefined}
      onUpdateSubthreadOrder={async () => undefined}
    />,
  );
  return drawn(screen.getByRole("list", { name: "Threads in Project 1" }));
}

function replay(input: Scenario) {
  const fixture = buildLargeDirectoryFixture({ pinnedThreadsPerDirectory: 1, unpinnedThreadsPerDirectory: COUNT - 1, directoryThreadsCollapsed: false });
  const liveSettled = input.ownerSettled.map((value, index) => value !== input.toggled[index]);
  const owner = threadsFor(fixture.threads, input.parents, input.ownerSettled);
  const live = threadsFor(fixture.threads, input.parents, liveSettled);
  const now = model(input.parents, liveSettled);

  // Before the read: never twice, never in the wrong section.
  const pending = draw(live, owner, fixture.directories, input.selected);
  expect(pending.map((row) => row.thread).filter((thread, index, all) => all.indexOf(thread) !== index)).toEqual([]);
  expect(pending.map((row) => ({ thread: row.thread, section: row.section })))
    .toEqual(pending.map((row) => ({ thread: row.thread, section: now.section(row.thread) })));

  // After it: everything, once, where the owner files it.
  const settled = draw(live, undefined, fixture.directories, input.selected);
  expect([...settled].sort((left, right) => left.thread - right.thread)).toEqual(Array.from({ length: COUNT }, (_, thread) => ({
    thread, section: now.section(thread), ...(now.parent(thread) !== undefined ? { parent: now.parent(thread) } : {}),
  })));
}

afterEach(cleanup);

it("files the open thread by its live tray when the read lags a Settle above it", () => {
  // Shrunk. In an all-pinned project, open thread 6 was settled apart from
  // thread 2's tray. Unsettling 6 and settling 2 before the next read drew 6
  // with the active rows: its stale ancestry still made it a root.
  replay({ parents: [-1, 0, 0, 0, 0, 1], ownerSettled: [false, false, false, false, false, true],
    toggled: [false, true, false, false, false, true], selected: 5 });
});

it("draws a sub-thread settled since the last read nowhere but Settled", () => {
  // Thread 3 sits in thread 2's tray; the operator settles it.
  replay({ parents: [-1, -1, 1, -1, -1, -1], ownerSettled: [false, false, false, false, false, false],
    toggled: [false, false, true, false, false, false], selected: 0 });
});

it("never draws a thread twice or in the wrong section around a pending read", () => {
  fc.assert(fc.property(scenario, replay), { numRuns: 5 });
});
