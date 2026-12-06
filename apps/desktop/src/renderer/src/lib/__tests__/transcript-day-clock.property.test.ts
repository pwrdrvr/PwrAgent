import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import {
  LOCAL_DAY_CHECK_MS,
  readLocalDay,
  startOfLocalDay,
  subscribeToLocalDay,
} from "../transcript-day-clock";

// The promise: within a minute of awake time, every mounted transcript time
// has heard the current local day, so a memoized row never keeps "8:51 AM"
// for a message from an earlier day.
//
// Sleep is modelled as macOS does it: the wall clock moves on, but timers run
// on a clock that stops while the machine sleeps, so a timeout armed before
// the lid closed fires late by however long it slept.

const HOUR = 3_600_000;
const SETTLE_MS = LOCAL_DAY_CHECK_MS + 1_000;

type Command =
  | { kind: "subscribe" }
  | { kind: "unsubscribe"; pick: number }
  | { kind: "awake"; ms: number }
  | { kind: "sleep"; ms: number }
  | { kind: "check" };

const command: fc.Arbitrary<Command> = fc.oneof(
  fc.constant({ kind: "subscribe" as const }),
  fc.record({ kind: fc.constant("unsubscribe" as const), pick: fc.nat() }),
  fc.record({ kind: fc.constant("awake" as const), ms: fc.integer({ min: 1, max: 30 * HOUR }) }),
  fc.record({ kind: fc.constant("sleep" as const), ms: fc.integer({ min: 1, max: 40 * HOUR }) }),
  fc.constant({ kind: "check" as const }),
);

type Scenario = [start: number, commands: Command[]];
const scenario: fc.Arbitrary<Scenario> = fc.tuple(
  fc.integer({
    min: new Date(2026, 0, 1).getTime(),
    max: new Date(2027, 11, 31).getTime(),
  }),
  fc.array(command, { minLength: 1, maxLength: 16 }),
);

afterEach(() => {
  vi.useRealTimers();
});

function replay([start, commands]: Scenario) {
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const subscribers: { seen: number; unsubscribe: () => void }[] = [];

  function check(label: string) {
    // Up to one minute of awake time for the clock to notice.
    vi.advanceTimersByTime(SETTLE_MS);
    const today = startOfLocalDay(Date.now());
    expect({
      label,
      read: new Date(readLocalDay()).toDateString(),
      seen: subscribers.map((subscriber) => new Date(subscriber.seen).toDateString()),
    }).toEqual({
      label,
      read: new Date(today).toDateString(),
      seen: subscribers.map(() => new Date(today).toDateString()),
    });
  }

  try {
    for (const [step, cmd] of commands.entries()) {
      if (cmd.kind === "subscribe") {
        // As useSyncExternalStore does: read on mount, read again on notify.
        const subscriber = { seen: readLocalDay(), unsubscribe: () => {} };
        subscriber.unsubscribe = subscribeToLocalDay(() => {
          subscriber.seen = readLocalDay();
        });
        subscriber.seen = readLocalDay();
        subscribers.push(subscriber);
      } else if (cmd.kind === "unsubscribe") {
        if (subscribers.length === 0) continue;
        const [removed] = subscribers.splice(cmd.pick % subscribers.length, 1);
        removed!.unsubscribe();
      } else if (cmd.kind === "awake") {
        vi.advanceTimersByTime(cmd.ms);
      } else if (cmd.kind === "sleep") {
        vi.setSystemTime(Date.now() + cmd.ms);
      } else {
        check(`${step}: check`);
      }
    }
    check("final");
  } finally {
    for (const subscriber of subscribers) subscriber.unsubscribe();
    vi.useRealTimers();
  }
}

const newYear = new Date(2026, 0, 1).getTime();
const untilOneMinuteToMidnight = 24 * HOUR - 61_000;

// Shrunk: the lid closes just after a row mounts and opens a minute before
// midnight. The timeout armed for midnight had a whole day of timer time
// left, so a minute into the new day every label still read as yesterday.
it("notices the new day within a minute of waking from sleep", () => {
  replay([newYear, [{ kind: "subscribe" }, { kind: "sleep", ms: untilOneMinuteToMidnight }]]);
});

// Shrunk: a row mounted 61 s before midnight. A timer armed a second past
// midnight fired after the one-minute window, so the label lagged the day.
it("notices midnight within a minute of a row mounting just before it", () => {
  replay([newYear, [{ kind: "sleep", ms: untilOneMinuteToMidnight }, { kind: "subscribe" }]]);
});

it("keeps every subscribed time on the current local day through awake time and sleep", () => {
  fc.assert(fc.property(scenario, (input) => replay(input)), {
    numRuns: Number(process.env.MBT_RUNS ?? 100),
  });
});

// Work budget: a long transcript mounts a time per row. However many are
// mounted, one timer serves them, a minute's check that finds the same day
// wakes none of them, and each day change wakes each once.
it.each([10, 40])("arms one timer and wakes each of %i times once per day change", (count) => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 0, 1, 12));
  const wakes = Array.from({ length: count }, () => 0);
  const unsubscribes = wakes.map((_, index) => subscribeToLocalDay(() => {
    wakes[index]! += 1;
  }));
  try {
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(11 * HOUR);
    expect(wakes.every((wakeCount) => wakeCount === 0)).toBe(true);
    vi.advanceTimersByTime(3 * 24 * HOUR);
    expect(wakes.every((wakeCount) => wakeCount === 3)).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
  } finally {
    for (const unsubscribe of unsubscribes) unsubscribe();
  }
  expect(vi.getTimerCount()).toBe(0);
});
