import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  INITIAL_LIST_CHOREOGRAPHY_CLOCK,
  LIST_CHOREOGRAPHY_TIMING,
  advanceListChoreographyClock,
  decideListChoreography,
  releaseListChoreographyClock,
  type ListChoreographyClock,
  type ListChoreographyDecision,
} from "../list-choreography";

// A model of the list a sidebar shows. The latest list is what the owner says
// now; the shown list is what the operator sees. Rows are keys, order matters.
type Command =
  | { kind: "update"; keys: number[] }
  | { kind: "enter" }
  | { kind: "leave" }
  | { kind: "select"; key: number | null }
  | { kind: "tick"; ms: number };

const KEYS = 6;
const timing = LIST_CHOREOGRAPHY_TIMING;
const keyName = (key: number) => `t${key}`;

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

function run(commands: Command[]) {
  let now = 0;
  let held = false;
  let sticky = new Set<string>();
  let latest: string[] = [];
  let shown: string[] = [];
  let clock: ListChoreographyClock = INITIAL_LIST_CHOREOGRAPHY_CLOCK;
  // The model's own record of the last release, independent of the clock.
  let lastReleasedAt = Number.NEGATIVE_INFINITY;
  const pacedCommitTimes: number[] = [];
  const violations: string[] = [];

  const target = () => {
    // Sticky rows keep their shown place when the latest list drops them.
    const next = [...latest];
    shown.forEach((key, index) => {
      if (sticky.has(key) && !latest.includes(key)) next.splice(Math.min(index, next.length), 0, key);
    });
    return next;
  };

  // The hook evaluates after every render and on every timer it set.
  const evaluate = (released = false) => {
    if (released) {
      lastReleasedAt = now;
      clock = releaseListChoreographyClock(clock, now);
    }
    const next = target();
    const leavingKeys = shown.filter((key) => !latest.includes(key));
    const structureChanged = next.join() !== shown.join();
    const departingBefore = clock.departingUntil !== undefined;
    const decision: ListChoreographyDecision = decideListChoreography({
      now, held, structureChanged, leavingKeys, stickyKeys: sticky, clock, timing,
    });
    // Held: nothing structural, except the commit that ends a departure
    // already in flight (its row is hidden; holding would leave a gap).
    if (held && decision.kind === "depart") violations.push(`depart while held at ${now}`);
    if (held && decision.kind === "commit" && structureChanged && !departingBefore) violations.push(`commit while held at ${now}`);
    if (decision.kind === "depart") {
      for (const key of decision.keys) {
        if (sticky.has(key)) violations.push(`sticky ${key} departed`);
        const marked = clock.markedAt.get(key);
        if (marked !== undefined && now - marked < timing.beatMs) violations.push(`${key} departed ${now - marked}ms after its mark`);
        if (now - lastReleasedAt < timing.graceMs) violations.push(`departed ${now - lastReleasedAt}ms after release`);
      }
    }
    if (decision.kind === "commit" && structureChanged) {
      // A commit that ends a departure is the departure's own; any other
      // structural commit is paced.
      if (!departingBefore) {
        const last = pacedCommitTimes.at(-1);
        if (last !== undefined && now - last < timing.paceMs) violations.push(`paced commits ${now - last}ms apart`);
        pacedCommitTimes.push(now);
      }
      shown = next;
    }
    clock = advanceListChoreographyClock(clock, {
      now,
      leavingKeys,
      decision,
      committedStructure: decision.kind === "commit" && structureChanged,
    });
    return decision;
  };

  // Timers fire at the times decisions asked for, inside each tick.
  const advance = (ms: number) => {
    const end = now + ms;
    for (let guard = 0; guard < 50; guard += 1) {
      const decision = evaluate();
      const wake = decision.kind === "hold" ? decision.wakeAt : decision.kind === "depart" ? decision.commitAt : undefined;
      if (wake === undefined || wake > end) break;
      now = Math.max(now, wake);
    }
    now = end;
    evaluate();
  };

  for (const command of commands) {
    if (command.kind === "update") {
      latest = command.keys.map(keyName);
      evaluate();
    } else if (command.kind === "enter") {
      held = true;
      evaluate();
    } else if (command.kind === "leave") {
      const wasHeld = held;
      held = false;
      evaluate(wasHeld);
    } else if (command.kind === "select") {
      sticky = command.key === null ? new Set() : new Set([keyName(command.key)]);
      evaluate();
    } else {
      advance(command.ms);
    }
  }

  // Liveness: once released and left alone, the list settles on its target.
  held = false;
  evaluate(true);
  advance(timing.paceMs + timing.beatMs + timing.graceMs + timing.departMs + 1);
  advance(timing.paceMs + timing.departMs + 1);
  return { violations, settled: shown.join() === target().join() };
}

describe("list choreography", () => {
  it("holds while the operator is on the list, paces re-sorts, ships leavers after their beat, and settles", () => {
    fc.assert(
      fc.property(fc.array(commandArb, { maxLength: 40 }), (commands) => {
        const result = run(commands);
        expect(result.violations).toEqual([]);
        expect(result.settled).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  it("keeps a sticky row that stops matching and ships it once it is no longer sticky", () => {
    const result = run([
      { kind: "update", keys: [0, 1] },
      { kind: "tick", ms: 3_000 },
      { kind: "select", key: 0 },
      { kind: "update", keys: [1] },
      { kind: "tick", ms: 6_000 },
      { kind: "select", key: 1 },
      { kind: "tick", ms: 6_000 },
    ]);
    expect(result).toEqual({ violations: [], settled: true });
  });

  it("does not depart a row that matches again before its beat ends", () => {
    let clock = advanceListChoreographyClock(INITIAL_LIST_CHOREOGRAPHY_CLOCK, { now: 0, leavingKeys: ["a"] });
    expect(decideListChoreography({
      now: 400, held: false, structureChanged: true, leavingKeys: ["a"], stickyKeys: new Set(), clock, timing,
    })).toEqual({ kind: "hold", wakeAt: timing.beatMs });
    clock = advanceListChoreographyClock(clock, { now: 500, leavingKeys: [] });
    expect(clock.markedAt.size).toBe(0);
  });
});
