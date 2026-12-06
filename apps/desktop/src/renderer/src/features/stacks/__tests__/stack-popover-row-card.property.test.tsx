import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import { compactStackMembership, type StackSummary } from "@pwragent/shared/stacks/stack-status";
import { TOOLTIP_HOVER_DELAY_MS } from "../../../lib/useViewportTooltip";
import { PrChip } from "../../pr-status/PrChip";
import { StackNavigationContext } from "../StackBody";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/**
 * The stack popover's layer cards, driven the way an operator and the owner
 * drive them. The promise: while the popover is open, the one card on screen
 * shows a layer the popover lists now, with that PR's latest title; only the
 * row it describes points at it; and closing the popover closes the card.
 * The thread holds the top layer, so the top never leaves the stack.
 */

const LAYERS = 5;

type Command =
  | { kind: "hover"; layer: number }
  | { kind: "rest"; layer: number }
  | { kind: "leaveRow"; layer: number }
  | { kind: "focus"; layer: number }
  | { kind: "blur" }
  | { kind: "leaveList" }
  | { kind: "enterCard" }
  | { kind: "leaveCard" }
  | { kind: "scroll" }
  | { kind: "wait"; ms: number }
  | { kind: "pressCard" }
  | { kind: "pressOutside" }
  | { kind: "escape" }
  | { kind: "toggle" }
  | { kind: "retitle"; layer: number }
  | { kind: "remove"; layer: number };

const layer = fc.integer({ min: 1, max: LAYERS });
const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 4, arbitrary: layer.map((n) => ({ kind: "hover" as const, layer: n })) },
  { weight: 2, arbitrary: layer.map((n) => ({ kind: "rest" as const, layer: n })) },
  layer.map((n) => ({ kind: "leaveRow" as const, layer: n })),
  { weight: 2, arbitrary: layer.map((n) => ({ kind: "focus" as const, layer: n })) },
  fc.constant({ kind: "blur" as const }),
  fc.constant({ kind: "leaveList" as const }),
  fc.constant({ kind: "enterCard" as const }),
  fc.constant({ kind: "leaveCard" as const }),
  fc.constant({ kind: "scroll" as const }),
  { weight: 3, arbitrary: fc.constantFrom(50, TOOLTIP_HOVER_DELAY_MS, 300, 600).map((ms) => ({ kind: "wait" as const, ms })) },
  fc.constant({ kind: "pressCard" as const }),
  fc.constant({ kind: "pressOutside" as const }),
  fc.constant({ kind: "escape" as const }),
  fc.constant({ kind: "toggle" as const }),
  { weight: 2, arbitrary: layer.map((n) => ({ kind: "retitle" as const, layer: n })) },
  { weight: 2, arbitrary: fc.integer({ min: 1, max: LAYERS - 1 }).map((n) => ({ kind: "remove" as const, layer: n })) },
);
const scenario = fc.array(command, { minLength: 4, maxLength: 24, size: "max" });

/** The thread's view of the stack: the layers still in it, by PR number, and each PR's title revision. */
type World = { numbers: number[]; revision: Map<number, number> };

function prFor(number: number, world: World, base: string | undefined): PrSummary {
  return {
    provider: "github.com", org: "example", repo: "ledger", number,
    url: `https://github.com/example/ledger/pull/${number}`,
    title: `Ledger change ${number} r${world.revision.get(number) ?? 0}`,
    state: "passing", lifecycleState: "open", reviewState: "ready_for_review",
    baseRefName: base ?? "main", headRefName: `ledger-${number}`, createdAt: number,
  };
}

function threadFor(world: World): NavigationThreadSummary {
  const prs = world.numbers.map((number, index) =>
    prFor(number, world, index ? `ledger-${world.numbers[index - 1]}` : undefined));
  const stack: StackSummary = {
    key: "ledger-stack", name: "ledger", repository: "github.com:example/ledger", trunk: "main", inferred: true,
    layers: prs.map((pr) => ({
      branch: pr.headRefName!, parent: pr.baseRefName!, health: "in_sync", role: "holder",
      pullRequest: { number: pr.number, lifecycleState: "open" },
      thread: { key: "codex:ledger", title: "Ledger stack" },
    })),
  };
  const stacks = prs.map((_, index) => ({ stack, position: index + 1 }));
  return {
    id: "ledger", title: "Ledger stack", titleSource: "explicit", source: "codex",
    inbox: { inInbox: false }, linkedDirectories: [], prs, stacks,
    stackMemberships: stacks.map(({ position }) => compactStackMembership(stack, position)!),
  };
}

function replay(commands: Command[]) {
  vi.useFakeTimers();
  const world: World = { numbers: Array.from({ length: LAYERS }, (_, index) => 10 + index), revision: new Map() };
  const view = (thread: NavigationThreadSummary) => (
    <PrChip stackThread={thread} pr={thread.prs!.at(-1)!} onOpen={() => undefined}
      onDetach={() => undefined} showRepoPrefix={false} showStackTag />
  );
  const mounted = render(view(threadFor(world)));
  const popover = () => screen.queryByRole("dialog", { name: /^Stack for/ });
  const card = () => document.querySelector<HTMLElement>(".pr-status-card");
  const row = (n: number) => popover()?.querySelector<HTMLElement>(`.stack-display__layer[data-position="${n}"]`);

  function check(label: string) {
    const cards = document.querySelectorAll(".pr-status-card");
    const open = popover();
    const shown = card();
    const shownNumber = Number(shown?.textContent?.match(/example\/ledger#(\d+)/)?.[1] ?? NaN);
    const describers = [...document.querySelectorAll("[aria-describedby]")]
      .filter((element) => shown && element.getAttribute("aria-describedby") === shown.id);
    const describedNumber = describers.length === 1
      ? Number(describers[0]!.closest("li")?.querySelector(".pr-chip")?.textContent?.slice(1) ?? NaN)
      : undefined;
    const dangling = [...(open?.querySelectorAll("[aria-describedby]") ?? [])]
      .filter((element) => !document.getElementById(element.getAttribute("aria-describedby")!)).length;
    expect({
      label,
      cards: cards.length <= 1,
      closedWithPopover: open || !shown ? true : "card outlived the popover",
      listed: !shown || world.numbers.includes(shownNumber) ? true : `card shows removed #${shownNumber}`,
      current: !shown || shown.textContent!.includes(`Ledger change ${shownNumber} r${world.revision.get(shownNumber) ?? 0}`)
        ? true : `card shows a stale title for #${shownNumber}`,
      describers: describers.length <= 1,
      describedRowMatches: describedNumber === undefined || describedNumber === shownNumber,
      dangling,
    }).toEqual({
      label, cards: true, closedWithPopover: true, listed: true, current: true,
      describers: true, describedRowMatches: true, dangling: 0,
    });
  }

  try {
    fireEvent.click(screen.getByRole("button", { name: /^Stack position/ }));
    act(() => vi.advanceTimersByTime(16));
    for (const [step, cmd] of commands.entries()) {
      const target = "layer" in cmd ? row(Math.min(cmd.layer, world.numbers.length)) : undefined;
      switch (cmd.kind) {
        case "hover":
          if (target) fireEvent.mouseEnter(target);
          break;
        case "rest":
          // Resting on a layer for the hover delay shows its card.
          if (target) {
            fireEvent.mouseEnter(target);
            act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
            const number = world.numbers[Number(target.dataset.position) - 1];
            expect({ step, shows: card()?.textContent?.includes(`example/ledger#${number}`) })
              .toEqual({ step, shows: true });
          }
          break;
        case "leaveRow":
          if (target) fireEvent.mouseLeave(target);
          break;
        case "focus":
          act(() => target?.querySelector<HTMLElement>(".stack-display__open")?.focus());
          break;
        case "blur":
          act(() => (document.activeElement as HTMLElement | null)?.blur());
          break;
        case "leaveList": {
          const body = popover()?.querySelector(".stack-popover__body");
          if (body) fireEvent.mouseLeave(body);
          break;
        }
        case "enterCard":
          if (card()) fireEvent.mouseEnter(card()!);
          break;
        case "leaveCard":
          if (card()) fireEvent.mouseLeave(card()!);
          break;
        case "scroll": {
          const list = popover()?.querySelector(".stack-display__list");
          if (list) fireEvent.scroll(list);
          break;
        }
        case "wait":
          act(() => vi.advanceTimersByTime(cmd.ms));
          break;
        case "pressCard":
          if (card()) {
            fireEvent.pointerDown(card()!);
            fireEvent.mouseDown(card()!);
          }
          break;
        case "pressOutside":
          fireEvent.pointerDown(document.body);
          fireEvent.mouseDown(document.body);
          break;
        case "escape":
          fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
          break;
        case "toggle":
          fireEvent.click(screen.getByRole("button", { name: /^Stack position/ }));
          act(() => vi.advanceTimersByTime(16));
          break;
        case "retitle": {
          const number = world.numbers[Math.min(cmd.layer, world.numbers.length) - 1]!;
          world.revision.set(number, (world.revision.get(number) ?? 0) + 1);
          mounted.rerender(view(threadFor(world)));
          break;
        }
        case "remove": {
          // The thread's own top layer stays; a lower one merges away or is
          // dropped. Two layers stay, so the PR is still stacked and keeps its tag.
          if (world.numbers.length < 3) break;
          world.numbers.splice(Math.min(cmd.layer, world.numbers.length - 1) - 1, 1);
          mounted.rerender(view(threadFor(world)));
          break;
        }
      }
      check(`${step}: ${JSON.stringify(cmd)}`);
    }
  } finally {
    mounted.unmount();
    vi.useRealTimers();
  }
}

// Shrunk counterexamples from the generated search, each against a broken
// variant of `usePopoverRowCard`.

// Caught a card that stayed up after its layer left the stack.
it("closes a layer's card when the layer leaves the stack", () => replay([
  { kind: "rest", layer: 1 }, { kind: "wait", ms: 50 }, { kind: "remove", layer: 1 }, { kind: "scroll" }, { kind: "escape" },
]));

// Caught a card frozen at the title it had when it opened.
it("redraws an open layer card when its PR changes", () => replay([
  { kind: "blur" }, { kind: "hover", layer: 1 }, { kind: "rest", layer: 4 }, { kind: "retitle", layer: 4 },
]));

// Caught a row still described by a card that had closed.
it("describes a layer row by its card only while the card is up", () => replay([
  { kind: "hover", layer: 1 }, { kind: "blur" }, { kind: "hover", layer: 1 }, { kind: "retitle", layer: 1 },
]));

// Caught an open card that never moved to the layer the pointer rested on.
it("moves the open card to the layer the pointer rests on", () => replay([
  { kind: "focus", layer: 1 }, { kind: "hover", layer: 1 }, { kind: "rest", layer: 2 }, { kind: "blur" }, { kind: "hover", layer: 1 },
]));

it("keeps the stack popover's one card on a listed layer with its latest data", () => {
  // A mounted tree: five runs in CI. Raise it locally to search; 300 runs
  // found the four broken variants pinned above.
  fc.assert(fc.property(scenario, (commands) => replay(commands)), { numRuns: 5 });
});

// Each layer held by another thread is looked up in the navigation, which
// scans every thread. Resting on a layer redraws the popover; it must not
// look the layers up again, or hovering down a tall stack costs layers x
// threads per move. The card itself may read its PR's base thread.
it("looks up no layer's thread while the pointer moves between layers", () => {
  vi.useFakeTimers();
  const world: World = { numbers: Array.from({ length: 12 }, (_, index) => 10 + index), revision: new Map() };
  const thread = threadFor(world);
  const stack = thread.stacks![0]!.stack;
  stack.layers.forEach((layer, index) => {
    if (index < stack.layers.length - 1) layer.thread = { key: `codex:other-${index}`, title: `Other ${index}` };
  });
  let lookups = 0;
  const navigation = {
    findThread: () => {
      lookups++;
      return undefined;
    },
    openThread: () => undefined,
  };
  render(
    <StackNavigationContext.Provider value={navigation}>
      <PrChip stackThread={{ ...thread, prs: thread.prs!.slice(-1), stackMemberships: thread.stackMemberships!.slice(-1) }}
        pr={thread.prs!.at(-1)!} onOpen={() => undefined} showRepoPrefix={false} showStackTag />
    </StackNavigationContext.Provider>,
  );
  fireEvent.click(screen.getByRole("button", { name: /^Stack position/ }));
  act(() => vi.advanceTimersByTime(16));
  const opening = lookups;
  lookups = 0;
  const layers = [...document.querySelectorAll<HTMLElement>(".stack-display__layer")];
  for (const row of layers) {
    fireEvent.mouseEnter(row);
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
  }
  expect(document.querySelector(".pr-status-card")?.textContent).toContain("example/ledger#10");
  // Opening reads each other layer's thread once. Hovering reads at most
  // the cards' own: two per layer rested on, not one per layer per redraw.
  expect({ opening, hoveringWithinCards: lookups <= 2 * layers.length, hovering: lookups })
    .toMatchObject({ opening: 11, hoveringWithinCards: true });
});
