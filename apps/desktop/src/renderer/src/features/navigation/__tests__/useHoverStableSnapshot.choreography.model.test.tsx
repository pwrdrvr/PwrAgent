import { act, renderHook } from "@testing-library/react";
import fc from "fast-check";
import type { PointerEvent } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIST_CHOREOGRAPHY_TIMING as timing } from "../list-choreography";
import { useHoverStableSnapshot, type HoverStableChoreography } from "../useHoverStableSnapshot";

// The real hook over a list of keys, with the DOM side modeled: `depart`
// hides a row's slot (as `data-list-departing` does) and `settle` shows every
// hidden row again. What the operator sees is the rendered value minus the
// hidden rows.
type List = readonly string[];

type Command =
  | { kind: "update"; keys: number[] }
  | { kind: "enter" }
  | { kind: "leave" }
  | { kind: "select"; key: number | null }
  | { kind: "tick"; ms: number };

const KEYS = 5;
const keyName = (key: number) => `t${key}`;
// The longest a batch of departures can hold its hidden slots open.
const DEPARTURE_WINDOW = timing.liftMs + timing.staggerMs * (KEYS - 1);

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  { weight: 4, arbitrary: fc.record({
    kind: fc.constant("update" as const),
    keys: fc.uniqueArray(fc.integer({ min: 0, max: KEYS - 1 }), { maxLength: KEYS }),
  }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("enter" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("leave" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("select" as const), key: fc.option(fc.integer({ min: 0, max: KEYS - 1 }), { nil: null }) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("tick" as const), ms: fc.integer({ min: 0, max: 3_000 }) }) },
);

function replay(commands: Command[]) {
  const hidden = new Map<string, number>();
  // Rows whose departure has started since they were last shown unmarked.
  const departed = new Set<string>();
  const violations: string[] = [];
  let rendered: List | undefined;

  const choreographyFor = (sticky: ReadonlySet<string>): HoverStableChoreography<List> => ({
    sameStructure: (a, b) => a.join() === b.join(),
    leavingKeys: (shown, latest) => shown.filter((key) => !latest.includes(key)),
    withSticky: (shown, latest, keys) => {
      const next = [...latest];
      shown.forEach((key, index) => {
        if (keys.has(key) && !next.includes(key)) next.splice(Math.min(index, next.length), 0, key);
      });
      return next;
    },
    stickyKeys: sticky,
    timing,
    depart: (keys) => {
      for (const key of keys) {
        hidden.set(key, Date.now());
        departed.add(key);
      }
    },
    settle: () => hidden.clear(),
    now: () => Date.now(),
  });

  let latest: List = [];
  let choreography = choreographyFor(new Set());
  const view = renderHook((props: { value: List; choreography: HoverStableChoreography<List> }) => {
    const result = useHoverStableSnapshot({ scope: "list", value: props.value, choreography: props.choreography });
    // Every row that leaves the list must have been sent off first: a row
    // that vanishes without its envelope is the jump choreography removes.
    for (const key of rendered ?? []) {
      if (!result.value.includes(key) && !departed.has(key)) violations.push(`${key} left without departing`);
    }
    for (const key of result.value) if (!rendered?.includes(key)) departed.delete(key);
    rendered = result.value;
    return result;
  }, { initialProps: { value: latest, choreography } });
  const row = document.createElement("div");
  row.setAttribute("data-hover-stable-row", "thread");

  // A departure hides its row only until the list commits; past that, a
  // hidden row still on the list is a blank slot.
  const checkHidden = (label: string) => {
    for (const [key, at] of hidden) {
      if (view.result.current.value.includes(key) && Date.now() - at > DEPARTURE_WINDOW) {
        violations.push(`${label}: ${key} hidden ${Date.now() - at}ms on the list`);
      }
    }
  };

  try {
    for (const [step, command] of commands.entries()) {
      if (command.kind === "update") {
        latest = command.keys.map(keyName);
        view.rerender({ value: latest, choreography });
      } else if (command.kind === "enter") {
        act(() => {
          view.result.current.onPointerOver({ pointerType: "mouse", target: row } as unknown as PointerEvent<HTMLDivElement>);
        });
      } else if (command.kind === "leave") {
        act(() => {
          view.result.current.onPointerLeave({} as PointerEvent<HTMLDivElement>);
        });
      } else if (command.kind === "select") {
        choreography = choreographyFor(new Set(command.key === null ? [] : [keyName(command.key)]));
        view.rerender({ value: latest, choreography });
      } else {
        act(() => {
          vi.advanceTimersByTime(command.ms);
        });
      }
      checkHidden(`${step}: ${command.kind}`);
    }
    // Liveness: released and left alone, the list settles on the latest list
    // (with the open row kept) and every row on it is visible.
    act(() => {
      view.result.current.onPointerLeave({} as PointerEvent<HTMLDivElement>);
    });
    for (let round = 0; round < 4; round += 1) {
      act(() => {
        vi.advanceTimersByTime(timing.paceMs + timing.beatMs + timing.graceMs + timing.departMs);
      });
    }
    const shown = view.result.current.value;
    const expected = shown.filter((key) => latest.includes(key) || choreography.stickyKeys.has(key));
    return {
      violations,
      membership: [...shown].sort().join(),
      expected: [...new Set([...latest, ...expected])].sort().join(),
      hiddenShown: shown.filter((key) => hidden.has(key)),
    };
  } finally {
    view.unmount();
  }
}

function expectSound(commands: Command[]) {
  const result = replay(commands);
  expect(result.violations).toEqual([]);
  expect(result.hiddenShown).toEqual([]);
  expect(result.membership).toBe(result.expected);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useHoverStableSnapshot choreography model", () => {
  it("shows again a row that matches again while its departure is in flight", () => {
    expectSound([
      { kind: "update", keys: [0, 1] },
      { kind: "tick", ms: 3_000 },
      { kind: "update", keys: [0] },
      { kind: "tick", ms: timing.beatMs },
      { kind: "update", keys: [0, 1] },
      { kind: "tick", ms: 3_000 },
    ]);
  });

  it("keeps a row that starts leaving during another row's departure until it departs itself", () => {
    expectSound([
      { kind: "update", keys: [0, 1, 2] },
      { kind: "tick", ms: 3_000 },
      { kind: "update", keys: [0, 2] },
      { kind: "tick", ms: timing.beatMs },
      { kind: "update", keys: [0] },
      { kind: "tick", ms: timing.liftMs },
    ]);
  });

  it("never leaves a blank slot or drops a row without its departure", () => {
    fc.assert(
      fc.property(fc.array(commandArb, { maxLength: 30 }), (commands) => {
        expectSound(commands);
      }),
      { numRuns: 5 },
    );
  });
});
