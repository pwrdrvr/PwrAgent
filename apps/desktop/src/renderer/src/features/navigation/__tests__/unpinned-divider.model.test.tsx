import "@testing-library/jest-dom/vitest";
import fc from "fast-check";
import { Profiler } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { threadSummaryIdentityKey } from "../../../lib/federated-thread-events";
import { FixtureDirectoriesList as DirectoriesList } from "../../../test/navigation-presentation-fixture";
import { buildLargeDirectoryFixture } from "./fixtures/directory-performance";

/**
 * A project's Unpinned divider, driven through the operations a sidebar sees:
 * pins, Settled and Snoozed sections coming and going, the operator's clicks,
 * the owner's echo of a fold (which can lag), folds saved from another window
 * or viewer, selection reveals and list remounts.
 *
 * The promises, from the navigation rules:
 * - the divider shows when the project has pins or a folded Unpinned, and
 *   otherwise only after this list opened the section (from the divider or a
 *   reveal); a Snoozed or Settled section alone never draws it;
 * - folded unpinned rows are always reachable;
 * - a divider the section was opened from stays the same element, so focus
 *   and scroll stay on it.
 */

afterEach(cleanup);

const NOW = 1_000_000;

type Lower = "none" | "settled" | "snoozed";
type Command =
  | { kind: "pin"; on: boolean }
  | { kind: "lower"; to: Lower }
  | { kind: "click" }
  | { kind: "echo" }
  | { kind: "ownerFold"; value: boolean | undefined }
  | { kind: "reveal" }
  | { kind: "remount" };

const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("pin" as const), on: fc.boolean() }),
  fc.record({ kind: fc.constant("lower" as const), to: fc.constantFrom<Lower>("none", "settled", "snoozed") }),
  fc.constant({ kind: "click" as const }),
  fc.constant({ kind: "echo" as const }),
  fc.record({ kind: fc.constant("ownerFold" as const), value: fc.constantFrom(true, false, undefined) }),
  fc.constant({ kind: "reveal" as const }),
  fc.constant({ kind: "remount" as const }),
);
type Scenario = [initialFold: boolean | undefined, commands: Command[]];
const scenario: fc.Arbitrary<Scenario> = fc.tuple(
  fc.constantFrom(true, false, undefined),
  fc.array(command, { minLength: 1, maxLength: 16, size: "max" }),
);

function replay([initialFold, commands]: Scenario): void {
  const { directories, threads } = buildLargeDirectoryFixture({
    pinnedThreadsPerDirectory: 0,
    unpinnedThreadsPerDirectory: 3,
    directoryThreadsCollapsed: false,
  });
  // T0 can be pinned, T1 settled or snoozed, T2 stays unpinned and is the
  // reveal target. T0 is never selected, so it shows only when Unpinned is open.
  const [t0, t1, t2] = threads as [typeof threads[number], typeof threads[number], typeof threads[number]];
  const model = {
    pinned: false,
    lower: "none" as Lower,
    fold: initialFold,
    reopened: false,
    pending: [] as boolean[],
    revealRequest: 0,
    selected: undefined as string | undefined,
  };
  let anchor: HTMLElement | undefined;
  const setCollapsed = vi.fn(async (_directory: unknown, collapsed: boolean) => {
    model.pending.push(collapsed);
  });

  const element = () => {
    const { directoryThreadsCollapsed: _saved, ...directory } = directories[0]!;
    return (
      <DirectoriesList
        directories={[model.fold === undefined ? directory : { ...directory, directoryThreadsCollapsed: model.fold }]}
        threads={[
          model.pinned ? { ...t0, pinnedRank: "1024" } : t0,
          model.lower === "settled"
            ? { ...t1, settledAt: 1_000 }
            : model.lower === "snoozed" ? { ...t1, snoozedUntil: NOW + 3_600_000 } : t1,
          t2,
        ]}
        snoozeClockNow={NOW}
        selectedItemKey={model.selected}
        revealSelectedThreadRequest={model.revealRequest || undefined}
        onOpenLaunchpad={async () => undefined}
        onOpenThreadContextMenu={() => undefined}
        onSelectThread={() => undefined}
        onSetDirectoryThreadsCollapsed={setCollapsed}
      />
    );
  };

  let view = render(element());
  fireEvent.click(screen.getByRole("button", { name: "Project 1" }));
  const list = () => within(screen.getByRole("list", { name: "Threads in Project 1" }));
  const divider = () => list().queryByRole("button", { name: /^(Show|Hide) unpinned threads for Project 1$/ });

  const check = (label: string) => {
    const shown = divider();
    const expected = model.pinned || model.fold === true || model.reopened;
    expect({
      label,
      divider: shown !== null,
      t0Visible: model.pinned ? "pinned" : list().queryByText(t0.title) !== null,
      anchorKept: anchor === undefined || (anchor.isConnected && shown === anchor),
    }).toEqual({
      label,
      divider: expected,
      t0Visible: model.pinned ? "pinned" : model.fold !== true,
      anchorKept: true,
    });
  };

  for (const [step, cmd] of commands.entries()) {
    const label = `${step}: ${JSON.stringify(cmd)}`;
    if (cmd.kind === "pin") {
      model.pinned = cmd.on;
    } else if (cmd.kind === "lower") {
      model.lower = cmd.to;
    } else if (cmd.kind === "click") {
      const shown = divider();
      // The operator can only click a divider that is drawn.
      if (!shown) continue;
      const collapsed = model.fold === true;
      act(() => shown.focus());
      fireEvent.click(shown);
      if (collapsed) {
        model.reopened = true;
        anchor ??= shown;
      }
      expect(setCollapsed).toHaveBeenLastCalledWith(expect.objectContaining({ key: directories[0]!.key }), !collapsed);
      continue;
    } else if (cmd.kind === "echo") {
      const next = model.pending.shift();
      if (next === undefined) continue;
      model.fold = next;
    } else if (cmd.kind === "ownerFold") {
      model.fold = cmd.value;
    } else if (cmd.kind === "reveal") {
      model.selected = threadSummaryIdentityKey(t2);
      model.revealRequest += 1;
      if (model.fold === true) {
        // A reveal into a folded section opens it; the divider stays as after a click.
        model.reopened = true;
      }
    } else {
      view.unmount();
      model.reopened = false;
      model.selected = undefined;
      model.revealRequest = 0;
      anchor = undefined;
      view = render(element());
      fireEvent.click(screen.getByRole("button", { name: "Project 1" }));
      check(label);
      continue;
    }
    view.rerender(element());
    if (cmd.kind === "reveal" && model.fold === true) {
      expect(setCollapsed).toHaveBeenLastCalledWith(expect.objectContaining({ key: directories[0]!.key }), false);
    }
    check(label);
  }
}

// Shrunk counterexamples. Each fails on one broken variant.
it.each<[string, Scenario]>([
  // A saved open fold kept the divider with nothing to separate (the bug this
  // change fixes: dormer on a remote viewer).
  ["a saved open fold draws no divider", [true, [{ kind: "ownerFold", value: false }, { kind: "lower", to: "none" }]]],
  // A Settled or Snoozed section kept a label over a project's only rows
  // (#5361 drew it; the Settle and Snooze review draws none without pins).
  ["a Settled section alone draws no divider", [undefined, [{ kind: "lower", to: "settled" }]]],
  ["a Snoozed section alone draws no divider", [false, [{ kind: "lower", to: "snoozed" }]]],
  // Opening from the divider must keep it once the owner echoes the fold.
  ["the divider opened from stays after the echo", [true, [{ kind: "click" }, { kind: "echo" }]]],
  // A reveal into a folded section must keep the divider the same way.
  ["a reveal keeps the divider after the echo", [true, [{ kind: "reveal" }, { kind: "echo" }]]],
])("%s", (_name, input) => replay(input));

it("keeps the Unpinned divider where the rules put it", () => {
  fc.assert(fc.property(scenario, (input) => {
    try {
      replay(input);
    } finally {
      cleanup();
    }
  }), {
    // A mounted list per run: the CI budget for a rendered fixture. Raise it
    // locally to search; 1000 runs found nothing past the pinned cases.
    numRuns: 5,
  });
});

// Opening from the divider needs no render of its own: the divider is already
// drawn while the section is folded, and the owner's echo is the next render.
// Session state for the opened section once cost a whole-list commit per click.
it("commits nothing on a divider click before the owner echoes", () => {
  const { directories, threads } = buildLargeDirectoryFixture({
    directoryCount: 2,
    pinnedThreadsPerDirectory: 0,
    unpinnedThreadsPerDirectory: 2,
    directoryThreadsCollapsed: true,
  });
  let commits = 0;
  render(
    <Profiler id="list" onRender={() => { commits += 1; }}>
      <DirectoriesList
        directories={directories}
        threads={threads}
        onOpenLaunchpad={async () => undefined}
        onOpenThreadContextMenu={() => undefined}
        onSelectThread={() => undefined}
        onSetDirectoryThreadsCollapsed={async () => undefined}
      />
    </Profiler>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Project 1" }));
  const list = within(screen.getByRole("list", { name: "Threads in Project 1" }));
  commits = 0;
  fireEvent.click(list.getByRole("button", { name: "Show unpinned threads for Project 1" }));
  expect(commits).toBe(0);
});
