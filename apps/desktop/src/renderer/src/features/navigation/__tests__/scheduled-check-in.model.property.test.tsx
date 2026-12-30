import "@testing-library/jest-dom/vitest";
import { act, cleanup, render } from "@testing-library/react";
import fc from "fast-check";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { formatTranscriptTime } from "../../../lib/transcript-time";
import { StarMapThreadCard } from "../../star-map/StarMapThreadCard";
import { ThreadInfoCard } from "../../thread-detail/ThreadInfoCard";
import { threadCheckIn, threadInfoFacts, threadInfoMarkFacts, threadInfoRowFacts } from "../../thread-detail/thread-info";
import { ThreadRow } from "../ThreadRow";

// The owner sends one timer per thread and nothing when its time passes. So
// each surface has to follow the clock itself, and all of them must agree:
//   1. a check-in still ahead shows its time, dated once it is another day;
//   2. a check-in whose time has passed is due, never a time still to come,
//      and its full phrase keeps naming the right day;
//   3. a thread that only waits for its timer is not thinking, and that never
//      hides an unread update;
//   4. a peer that is not connected shows no check-in.

const START = new Date(2026, 11, 10, 22, 30).getTime();
const MINUTE = 60_000;

type Timer = { inMinutes?: number; recurring: boolean; waiting: boolean };
type Step =
  | { kind: "timer"; timer?: Timer }
  | { kind: "clock"; minutes: number }
  | { kind: "unread"; value: boolean }
  | { kind: "turn"; active: boolean }
  | { kind: "peer"; status?: "connected" | "disconnected" };

type State = { timer?: { at?: number; recurring: boolean; waiting: boolean }; unread: boolean; active: boolean; peer?: "connected" | "disconnected" };

function threadFor(state: State): NavigationThreadSummary {
  return {
    id: "check-in", title: "Audit the orbit corpus", titleSource: "explicit", source: "acp:antigravity",
    linkedDirectories: [], updatedAt: START, inbox: { inInbox: state.unread },
    threadStatus: state.active ? "active" : "idle",
    ...(state.timer ? { scheduledReturn: state.timer } : {}),
    ...(state.peer ? { federation: {
      ref: { backend: "acp:antigravity", threadId: "check-in", target: { scope: "remote", instanceId: "peer" } },
      instanceLabel: "Studio Mac", peerStatus: state.peer,
    } } : {}),
  } as NavigationThreadSummary;
}

const noop = () => undefined;
const starMap: Omit<ComponentProps<typeof StarMapThreadCard>, "thread"> = {
  cardKey: "card", baseSlot: { dx: 0, dy: 0 }, offset: { dx: 0, dy: 0 }, width: 200, stackIndex: 1,
  cardFields: { provider: false, branch: false, primaryDirectory: false, secondaryDirectories: false, terminalPullRequests: false },
  onOpen: noop, onToggleSelect: noop, menuActions: [],
  drag: { detentRadius: 1, scale: 1, snap: (offset) => ({ ...offset, guides: [] }), onGuidesChange: noop,
    onGroupDelta: noop, onGroupCommit: noop, onCommitOffset: noop },
};

function Surfaces({ thread }: { thread: NavigationThreadSummary }) {
  return (
    <>
      <div data-testid="row"><ThreadRow thread={thread} onSelectThread={noop} onOpenContextMenu={noop} /></div>
      <div data-testid="map"><StarMapThreadCard {...starMap} thread={thread} /></div>
    </>
  );
}

const mark = (root: Element) => root.querySelector("[data-thread-status]")?.getAttribute("data-thread-status") ?? undefined;
const phrase = (root: Element) => root.querySelector(".thread-row__chip--check-in")?.getAttribute("aria-label") ?? undefined;
const chip = (root: Element) => root.querySelector(".thread-row__chip--check-in")?.textContent ?? undefined;

/** What the operator should read, from the timer and the clock alone. */
function expected(state: State) {
  const now = Date.now();
  const timer = state.peer === "disconnected" ? undefined : state.timer;
  const label = !timer ? undefined
    : timer.at === undefined ? timer.recurring ? "Recurring check-in" : "Check-in"
      : timer.at <= now ? "Check-in due" : `Check-in ${formatTranscriptTime(timer.at, now)}`;
  const mark = state.active && !timer?.waiting ? "thinking" : state.unread ? "unread" : undefined;
  const due = label === "Check-in due";
  const phrase = !label ? undefined
    : timer?.at === undefined ? `${label} scheduled`
      : `Check-in ${due ? "due since" : "around"} ${formatTranscriptTime(timer.at, now)}`;
  return { label, phrase, mark, due };
}

function replay(steps: readonly Step[]): void {
  vi.setSystemTime(START);
  const state: State = { unread: false, active: true };
  const view = render(<Surfaces thread={threadFor(state)} />);
  try {
    for (const [index, step] of steps.entries()) {
      if (step.kind === "clock") act(() => { vi.advanceTimersByTime(step.minutes * MINUTE); });
      else {
        if (step.kind === "timer") {
          const { inMinutes, ...timer } = step.timer ?? {};
          state.timer = step.timer ? {
            ...(inMinutes === undefined ? {} : { at: Date.now() + inMinutes * MINUTE }), ...timer,
          } as State["timer"] : undefined;
        } else if (step.kind === "unread") state.unread = step.value;
        else if (step.kind === "turn") state.active = step.active;
        else state.peer = step.status;
        view.rerender(<Surfaces thread={threadFor(state)} />);
      }
      const want = expected(state);
      const row = view.getByTestId("row");
      const map = view.getByTestId("map");
      expect({ index, row: [chip(row), phrase(row), mark(row)], map: [chip(map), phrase(map), mark(map)] }).toEqual({
        index, row: [want.label, want.phrase, want.mark], map: [want.label, want.phrase, want.mark],
      });
    }
    // The card opens after the steps, at the clock they left.
    const want = expected(state);
    const thread = threadFor(state);
    const card = render(<ThreadInfoCard
      link={{ backend: thread.source, threadId: thread.id, title: thread.title }} label={thread.title}
      info={{ facts: threadInfoFacts(thread), factsState: "ready", cost: { state: "idle" } }}
      row={{ ...threadInfoRowFacts(thread, { backendLabel: "Antigravity", machine: { label: "M5", local: true } }),
        ...threadInfoMarkFacts(thread, { checkIn: threadCheckIn(thread, Date.now()), now: Date.now() }) }}
    />);
    const fact = card.container.querySelector("[data-fact='checkIn']")?.textContent;
    expect(fact !== undefined).toBe(want.label !== undefined);
    expect(fact?.includes("due") === true).toBe(want.due);
  } finally {
    cleanup();
  }
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const timed = (inMinutes: number, waiting = true): Step => ({ kind: "timer", timer: { inMinutes, recurring: false, waiting } });

it("says a check-in is due once its time passes", () => replay([timed(16), { kind: "clock", minutes: 16 }]));
it("drops the date of tomorrow's check-in at midnight", () => replay([timed(12 * 60), { kind: "clock", minutes: 90 }]));
it("names the right day for an overdue check-in after each midnight", () =>
  replay([timed(60), { kind: "clock", minutes: 65 }, { kind: "clock", minutes: 30 }, { kind: "clock", minutes: 24 * 60 }]));
it("shows an unread update on a thread that waits for its timer", () => replay([{ kind: "unread", value: true }, timed(16)]));

it("agrees with the clock on every surface", () => {
  fc.assert(fc.property(
    fc.array(fc.oneof(
      fc.record({ kind: fc.constant("timer" as const), timer: fc.option(fc.record({
        inMinutes: fc.option(fc.integer({ min: -30, max: 36 * 60 }), { nil: undefined }),
        recurring: fc.boolean(), waiting: fc.boolean(),
      }).map((timer) => timer.inMinutes === undefined ? timer : { ...timer, recurring: false }), { nil: undefined }) }),
      fc.record({ kind: fc.constant("clock" as const), minutes: fc.integer({ min: 1, max: 24 * 60 }) }),
      fc.record({ kind: fc.constant("unread" as const), value: fc.boolean() }),
      fc.record({ kind: fc.constant("turn" as const), active: fc.boolean() }),
      fc.record({ kind: fc.constant("peer" as const), status: fc.constantFrom(undefined, "connected" as const, "disconnected" as const) }),
    ), { minLength: 1, maxLength: 12, size: "max" }),
    (steps) => replay(steps as Step[]),
  ), { numRuns: 5 });
});

// A peer's timestamp is any safe integer, and Intl throws past the last date.
it("keeps the row when a peer sends a time no date can hold", () => {
  const thread = threadFor({ unread: false, active: true, timer: { at: Number.MAX_SAFE_INTEGER, recurring: false, waiting: true } });
  const view = render(<Surfaces thread={thread} />);
  expect(chip(view.getByTestId("row"))).toBe("Check-in");
});
