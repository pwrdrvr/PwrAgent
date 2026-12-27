import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AUTO_COMPACTION_MAX_REFUSALS,
  INITIAL_AUTO_COMPACTION_STATE,
  evaluateIdleCompactionWindow,
  evaluatePreSleepWarmWindow,
  stepAutoCompaction,
  type AutoCompactionCommand,
  type AutoCompactionContext,
  type AutoCompactionInput,
  type AutoCompactionState,
  type IdleCompactionPolicy,
} from "../auto-compaction-lifecycle";

const TRIGGER = 1_000;
const REARM = 900;

/**
 * Operations as the owner observes them. The world model below turns each
 * into the inputs the monitor would feed, so generated runs never contain a
 * state the system cannot produce (a turn ending that never started, an
 * answer to a request nobody made). Late and duplicate signals are possible
 * and are generated on purpose: a provider compaction at any time, a settle
 * timeout at any time, and a turn ending while a steer is unanswered.
 */
type Op =
  | { kind: "fill"; used: number }
  | { kind: "start-turn" }
  | { kind: "end-turn"; outcome: "completed" | "failed" | "cancelled" }
  | { kind: "provider-compaction" }
  | { kind: "accept" }
  | { kind: "refuse" }
  | { kind: "defer" }
  | { kind: "settle-timeout" }
  | { kind: "set-steer"; canSteer: boolean }
  | { kind: "set-start"; canStart: AutoCompactionContext["canStart"] }
  | { kind: "set-during-turn"; duringTurn: "steer" | "wait" }
  | { kind: "set-deferred-fill"; reportsFillOnNextTurn: boolean };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 6, arbitrary: fc.integer({ min: 0, max: 2_000 }).map((used) => ({ kind: "fill" as const, used })) },
  { weight: 3, arbitrary: fc.constant({ kind: "start-turn" as const }) },
  {
    weight: 3,
    arbitrary: fc.constantFrom("completed", "completed", "completed", "failed", "cancelled").map((outcome) => ({
      kind: "end-turn" as const,
      outcome: outcome as "completed" | "failed" | "cancelled",
    })),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "provider-compaction" as const }) },
  { weight: 3, arbitrary: fc.constant({ kind: "accept" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "refuse" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "defer" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "settle-timeout" as const }) },
  { weight: 1, arbitrary: fc.boolean().map((canSteer) => ({ kind: "set-steer" as const, canSteer })) },
  {
    weight: 1,
    arbitrary: fc.constantFrom("yes", "blocked", "unsupported").map((canStart) => ({
      kind: "set-start" as const,
      canStart: canStart as AutoCompactionContext["canStart"],
    })),
  },
  {
    weight: 1,
    arbitrary: fc.constantFrom("steer", "wait").map((duringTurn) => ({
      kind: "set-during-turn" as const,
      duringTurn: duringTurn as "steer" | "wait",
    })),
  },
  {
    weight: 1,
    arbitrary: fc.boolean().map((reportsFillOnNextTurn) => ({
      kind: "set-deferred-fill" as const,
      reportsFillOnNextTurn,
    })),
  },
);

type World = {
  turnRunning: boolean;
  turnId?: string;
  nextTurn: number;
  canSteer: boolean;
  canStart: AutoCompactionContext["canStart"];
  duringTurn: "steer" | "wait";
  reportsFillOnNextTurn: boolean;
  /** The request the reducer made and the world has not answered. */
  open?: AutoCompactionCommand & { kind: "steer-compact" | "start-compact" };
};

type Trace = {
  input: AutoCompactionInput;
  before: AutoCompactionState;
  after: AutoCompactionState;
  command?: AutoCompactionCommand;
  world: World;
};

function context(world: World): AutoCompactionContext {
  return {
    turnRunning: world.turnRunning,
    ...(world.turnId ? { turnId: world.turnId } : {}),
    canSteer: world.canSteer,
    canStart: world.canStart,
    ...(world.reportsFillOnNextTurn ? { reportsFillOnNextTurn: true } : {}),
  };
}

/** Replays operations, returning every reducer step with the world it saw. */
function run(ops: readonly Op[]): Trace[] {
  const world: World = {
    turnRunning: false,
    nextTurn: 1,
    canSteer: true,
    canStart: "yes",
    duringTurn: "steer",
    reportsFillOnNextTurn: false,
  };
  let state = INITIAL_AUTO_COMPACTION_STATE;
  const traces: Trace[] = [];
  const feed = (input: AutoCompactionInput) => {
    const before = state;
    const snapshot = { ...world };
    const step = stepAutoCompaction(state, input);
    state = step.state;
    traces.push({ input, before, after: state, command: step.command, world: snapshot });
    const command = step.command;
    if (command?.kind === "steer-compact" || command?.kind === "start-compact") {
      world.open = command;
    }
  };
  const startTurn = () => {
    world.turnRunning = true;
    world.turnId = `turn-${world.nextTurn++}`;
    feed({ kind: "turn-started", turnId: world.turnId });
  };
  for (const op of ops) {
    switch (op.kind) {
      case "fill":
        feed({
          kind: "fill",
          usedTokens: op.used,
          threshold: { triggerTokens: TRIGGER, rearmTokens: REARM, duringTurn: world.duringTurn },
          context: context(world),
        });
        break;
      case "start-turn":
        if (!world.turnRunning && !world.open) startTurn();
        break;
      case "end-turn":
        if (world.turnRunning) {
          const turnId = world.turnId;
          world.turnRunning = false;
          world.turnId = undefined;
          feed({
            kind: "turn-ended",
            ...(turnId ? { turnId } : {}),
            outcome: op.outcome,
            context: context(world),
          });
        }
        break;
      case "provider-compaction":
        feed({ kind: "compaction-observed", context: context(world) });
        break;
      case "accept": {
        const open = world.open;
        if (!open) break;
        world.open = undefined;
        if (open.kind === "start-compact") {
          // The provider starts the compaction turn, then answers with its id.
          if (world.turnRunning) {
            // A queued message won the race: the start is refused instead.
            feed({ kind: "dispatch-refused", context: context(world) });
            break;
          }
          startTurn();
          feed({ kind: "dispatch-accepted", turnId: world.turnId, context: context(world) });
        } else if (world.turnRunning && world.turnId === open.turnId) {
          feed({ kind: "dispatch-accepted", context: context(world) });
        } else {
          // The turn ended before the steer landed.
          feed({ kind: "dispatch-refused", context: context(world) });
        }
        break;
      }
      case "refuse":
        if (!world.open) break;
        world.open = undefined;
        feed({ kind: "dispatch-refused", context: context(world) });
        break;
      case "defer":
        if (!world.open) break;
        world.open = undefined;
        feed({ kind: "dispatch-deferred" });
        break;
      case "settle-timeout":
        feed({ kind: "settle-timeout", context: context(world) });
        break;
      case "set-steer":
        world.canSteer = op.canSteer;
        break;
      case "set-start":
        world.canStart = op.canStart;
        break;
      case "set-during-turn":
        world.duringTurn = op.duringTurn;
        break;
      case "set-deferred-fill":
        world.reportsFillOnNextTurn = op.reportsFillOnNextTurn;
        break;
    }
  }
  return traces;
}

const opsArb = fc.array(opArb, { minLength: 10, maxLength: 80, size: "max" });

function isDispatch(command: AutoCompactionCommand | undefined): boolean {
  return command?.kind === "steer-compact" || command?.kind === "start-compact";
}

describe("auto-compaction lifecycle", () => {
  it("starts a compaction turn only on an idle thread and steers only into the running turn", () => {
    fc.assert(fc.property(opsArb, (ops) => {
      for (const trace of run(ops)) {
        if (trace.command?.kind === "start-compact") {
          expect(trace.world.turnRunning).toBe(false);
          expect(trace.world.canStart).toBe("yes");
        }
        if (trace.command?.kind === "steer-compact") {
          expect(trace.world.turnRunning).toBe(true);
          expect(trace.command.turnId).toBe(trace.world.turnId);
          expect(trace.world.canSteer).toBe(true);
          expect(trace.world.duringTurn).toBe("steer");
        }
      }
    }));
  });

  it("never opens a second request while one is unanswered", () => {
    fc.assert(fc.property(opsArb, (ops) => {
      let open = false;
      for (const trace of run(ops)) {
        if (
          trace.input.kind === "dispatch-accepted"
          || trace.input.kind === "dispatch-refused"
          || trace.input.kind === "dispatch-deferred"
        ) open = false;
        if (trace.input.kind === "reset") open = false;
        if (isDispatch(trace.command)) {
          expect(open).toBe(false);
          open = true;
        }
      }
    }));
  });

  it("compacts only at or above the trigger", () => {
    fc.assert(fc.property(opsArb, (ops) => {
      for (const trace of run(ops)) {
        if (isDispatch(trace.command)) {
          expect(trace.after.lastFill ?? 0).toBeGreaterThanOrEqual(TRIGGER);
        }
      }
    }));
  });

  it("asks each episode for at most one accepted steer, one accepted compaction turn and one continuation", () => {
    fc.assert(fc.property(opsArb, (ops) => {
      let steers = 0;
      let starts = 0;
      let continuations = 0;
      let refusals = 0;
      for (const trace of run(ops)) {
        // An episode starts when the thread leaves `armed`.
        if (trace.before.phase === "armed") {
          steers = 0;
          starts = 0;
          continuations = 0;
          refusals = 0;
        }
        if (trace.input.kind === "dispatch-accepted") {
          if (trace.before.via === "steer") steers += 1;
          if (trace.before.via === "start") starts += 1;
        }
        if (trace.input.kind === "dispatch-refused" && isInFlightRequest(trace.before)) refusals += 1;
        if (trace.command?.kind === "start-continuation") continuations += 1;
        expect(steers).toBeLessThanOrEqual(1);
        expect(starts).toBeLessThanOrEqual(1);
        expect(continuations).toBeLessThanOrEqual(1);
        expect(refusals).toBeLessThanOrEqual(AUTO_COMPACTION_MAX_REFUSALS);
      }
    }));
  });

  it("sends a continuation only after a steered compaction worked", () => {
    fc.assert(fc.property(opsArb, (ops) => {
      let steeredAndAccepted = false;
      for (const trace of run(ops)) {
        if (trace.before.via === "steer" && (trace.input.kind === "dispatch-accepted" || trace.input.kind === "compaction-observed")) {
          steeredAndAccepted = true;
        }
        if (trace.command?.kind === "start-continuation") {
          expect(steeredAndAccepted).toBe(true);
          expect(trace.world.turnRunning).toBe(false);
          steeredAndAccepted = false;
        }
      }
    }));
  });

  it("leaves held only when the fill falls below the re-arm mark or the provider compacts", () => {
    fc.assert(fc.property(opsArb, (ops) => {
      for (const trace of run(ops)) {
        if (trace.before.phase !== "held" || trace.after.phase === "held") continue;
        if (trace.input.kind === "fill") {
          expect(trace.input.usedTokens).toBeLessThan(REARM);
        } else {
          expect(["compaction-observed", "reset"]).toContain(trace.input.kind);
        }
      }
    }));
  });

  it("dispatches as soon as an armed, idle, startable thread reports a fill at the trigger", () => {
    fc.assert(fc.property(opsArb, fc.integer({ min: TRIGGER, max: 2_000 }), (ops, used) => {
      const traces = run(ops);
      const last = traces.at(-1)?.after ?? INITIAL_AUTO_COMPACTION_STATE;
      fc.pre(last.phase === "armed");
      const step = stepAutoCompaction(last, {
        kind: "fill",
        usedTokens: used,
        threshold: { triggerTokens: TRIGGER, rearmTokens: REARM, duringTurn: "steer" },
        context: { turnRunning: false, canSteer: true, canStart: "yes" },
      });
      expect(step.command?.kind).toBe("start-compact");
    }));
  });

  it("never sends a continuation when a steered turn was cancelled or failed", () => {
    fc.assert(fc.property(opsArb, (ops) => {
      let steeredTurnId: string | undefined;
      const abortedTurns = new Set<string>();
      for (const trace of run(ops)) {
        if (trace.command?.kind === "steer-compact") {
          steeredTurnId = trace.command.turnId;
        }
        if (trace.input.kind === "turn-ended" && trace.input.turnId && trace.input.outcome !== "completed") {
          abortedTurns.add(trace.input.turnId);
        }
        if (trace.command?.kind === "start-continuation") {
          expect(steeredTurnId).toBeDefined();
          expect(abortedTurns).not.toContain(steeredTurnId);
        }
      }
    }), {
      // CI hit a cancelled turn whose unanswered steer was deferred. A later
      // turn received its own steer and completed compaction successfully.
      examples: [[[
        { kind: "start-turn" }, { kind: "fill", used: TRIGGER },
        { kind: "end-turn", outcome: "cancelled" }, { kind: "defer" },
        { kind: "start-turn" }, { kind: "fill", used: TRIGGER }, { kind: "accept" },
        { kind: "fill", used: 0 }, { kind: "end-turn", outcome: "completed" },
      ]]],
    });
  });

  it("clears compacting immediately without retry or false no-shrink hold when a compaction turn is cancelled or fails", () => {
    fc.assert(fc.property(opsArb, (ops) => {
      for (const trace of run(ops)) {
        if (
          trace.before.phase === "compacting"
          && trace.input.kind === "turn-ended"
          && trace.input.outcome !== "completed"
          && (trace.input.turnId === undefined || trace.before.turnId === undefined || trace.input.turnId === trace.before.turnId)
        ) {
          expect(trace.after.phase).toBe("armed");
          expect(trace.command).toBeUndefined();
        }
      }
    }));
  });

  it("continues immediately on a deferred-fill provider when a steered compaction completes cleanly", () => {
    fc.assert(fc.property(opsArb, (ops) => {
      for (const trace of run(ops)) {
        if (
          trace.before.phase === "compacting"
          && trace.before.via === "steer"
          && trace.input.kind === "turn-ended"
          && trace.input.outcome === "completed"
          && trace.input.context.reportsFillOnNextTurn === true
          && (trace.input.turnId === undefined || trace.before.turnId === undefined || trace.input.turnId === trace.before.turnId)
        ) {
          expect(trace.command).toEqual({ kind: "start-continuation" });
          expect(trace.after.phase).toBe("verifying");
        }
      }
    }));
  });

  it("never holds a deferred-fill compaction on settle timeout before the next turn reports", () => {
    fc.assert(fc.property(opsArb, (ops) => {
      for (const trace of run(ops)) {
        if (trace.before.phase === "verifying" && trace.input.kind === "settle-timeout") {
          expect(trace.after.phase).toBe("verifying");
          expect(trace.command).toBeUndefined();
        }
      }
    }));
  });
});

function isInFlightRequest(state: AutoCompactionState): boolean {
  return state.phase === "steering" || state.phase === "starting";
}

describe("auto-compaction lifecycle examples", () => {
  const idle: AutoCompactionContext = { turnRunning: false, canSteer: true, canStart: "yes" };
  const running: AutoCompactionContext = { turnRunning: true, turnId: "t1", canSteer: true, canStart: "yes" };
  const threshold = { triggerTokens: 409_600, rearmTokens: 368_640, duringTurn: "steer" as const };

  it("steers /compact into a running Neon turn at 80% of 512k, then continues after it ends", () => {
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill", usedTokens: 412_000, threshold, context: running,
    });
    expect(step.command).toEqual({ kind: "steer-compact", turnId: "t1", usedTokens: 412_000, triggerTokens: 409_600 });
    step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", context: running });
    expect(step.state.phase).toBe("compacting");
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 61_000, threshold, context: running });
    expect(step.state.phase).toBe("resume");
    step = stepAutoCompaction(step.state, { kind: "turn-ended", turnId: "t1", context: idle });
    expect(step.command).toEqual({ kind: "start-continuation" });
    expect(step.state.phase).toBe("armed");
  });

  it("retries a steered /compact that did nothing once as its own turn, then holds", () => {
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill", usedTokens: 412_000, threshold, context: running,
    });
    step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", context: running });
    step = stepAutoCompaction(step.state, { kind: "turn-ended", turnId: "t1", context: idle });
    step = stepAutoCompaction(step.state, { kind: "settle-timeout", context: idle });
    expect(step.command?.kind).toBe("start-compact");
    step = stepAutoCompaction(step.state, { kind: "turn-started", turnId: "t2" });
    step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", turnId: "t2", context: { ...running, turnId: "t2" } });
    step = stepAutoCompaction(step.state, { kind: "turn-ended", turnId: "t2", context: idle });
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 412_500, threshold, context: idle });
    expect(step.state).toMatchObject({ phase: "held", heldReason: "no-shrink" });
    expect(step.command).toBeUndefined();
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 410_000, threshold, context: idle });
    expect(step.command).toBeUndefined();
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 300_000, threshold, context: idle });
    expect(step.state.phase).toBe("armed");
  });

  it("waits for the turn to end on a provider that cannot steer", () => {
    const noSteer = { ...running, canSteer: false };
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill", usedTokens: 500_000, threshold, context: noSteer,
    });
    expect(step.state.phase).toBe("due");
    expect(step.command).toBeUndefined();
    step = stepAutoCompaction(step.state, { kind: "turn-ended", turnId: "t1", context: idle });
    expect(step.command?.kind).toBe("start-compact");
  });

  // Shrunk counterexamples from the model above, kept as named regressions.
  it("does not open a second request when the provider compacts before answering the first", () => {
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill", usedTokens: 412_000, threshold, context: idle,
    });
    expect(step.command?.kind).toBe("start-compact");
    step = stepAutoCompaction(step.state, { kind: "compaction-observed", context: idle });
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 412_000, threshold, context: idle });
    expect(step.command).toBeUndefined();
    step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", turnId: "t2", context: idle });
    expect(step.state.phase).toBe("armed");
  });

  it("does not compact again after a refusal once the fill has dropped", () => {
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill", usedTokens: 412_000, threshold, context: idle,
    });
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 20_000, threshold, context: idle });
    step = stepAutoCompaction(step.state, { kind: "dispatch-refused", context: idle });
    expect(step.command).toBeUndefined();
    expect(step.state.phase).toBe("armed");
  });

  it("sends no continuation when a steered compaction is confirmed during the next turn", () => {
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill", usedTokens: 412_000, threshold, context: running,
    });
    step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", context: running });
    step = stepAutoCompaction(step.state, { kind: "turn-ended", turnId: "t1", context: idle });
    step = stepAutoCompaction(step.state, { kind: "turn-started", turnId: "t2" });
    step = stepAutoCompaction(step.state, {
      kind: "compaction-observed", context: { ...running, turnId: "t2" },
    });
    expect(step.command).toBeUndefined();
    expect(step.state.phase).toBe("armed");
  });

  it("holds a thread whose provider has no way to compact", () => {
    const step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill", usedTokens: 500_000, threshold, context: { ...idle, canStart: "unsupported" },
    });
    expect(step.state).toMatchObject({ phase: "held", heldReason: "unsupported" });
  });

  // Counterexamples from live Antigravity (agy 1.5.16) ACP protocol captures:
  // /compact emits the summarization call's higher usage_update at turn end and
  // reports the lowered context fill only on the next turn's first model call.
  it("continues immediately on Antigravity after steered /compact ends with a higher summarization fill, then re-arms on the continuation's fill", () => {
    const agyRunning: AutoCompactionContext = { ...running, reportsFillOnNextTurn: true };
    const agyIdle: AutoCompactionContext = { ...idle, reportsFillOnNextTurn: true };
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill", usedTokens: 412_000, threshold, context: agyRunning,
    });
    expect(step.command).toEqual({ kind: "steer-compact", turnId: "t1", usedTokens: 412_000, triggerTokens: 409_600 });
    step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", context: agyRunning });
    // Summarization call itself reports higher usage than pre-compaction context.
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 425_000, threshold, context: agyRunning });
    expect(step.state.phase).toBe("compacting");
    // Steered turn completes cleanly: continue immediately without retrying idle /compact.
    step = stepAutoCompaction(step.state, { kind: "turn-ended", turnId: "t1", outcome: "completed", context: agyIdle });
    expect(step.command).toEqual({ kind: "start-continuation" });
    expect(step.state.phase).toBe("verifying");
    // Continuation turn starts and reports the actual compacted context fill.
    step = stepAutoCompaction(step.state, { kind: "turn-started", turnId: "t2" });
    step = stepAutoCompaction(step.state, {
      kind: "fill", usedTokens: 21_436, threshold, context: { ...agyRunning, turnId: "t2" },
    });
    expect(step.command).toBeUndefined();
    expect(step.state.phase).toBe("armed");
  });

  it("holds instead of looping when Antigravity's continuation turn still reports a fill above trigger", () => {
    const agyRunning: AutoCompactionContext = { ...running, reportsFillOnNextTurn: true };
    const agyIdle: AutoCompactionContext = { ...idle, reportsFillOnNextTurn: true };
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill", usedTokens: 412_000, threshold, context: agyRunning,
    });
    step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", context: agyRunning });
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 425_000, threshold, context: agyRunning });
    step = stepAutoCompaction(step.state, { kind: "turn-ended", turnId: "t1", outcome: "completed", context: agyIdle });
    expect(step.command).toEqual({ kind: "start-continuation" });
    step = stepAutoCompaction(step.state, { kind: "turn-started", turnId: "t2" });
    step = stepAutoCompaction(step.state, {
      kind: "fill", usedTokens: 420_000, threshold, context: { ...agyRunning, turnId: "t2" },
    });
    expect(step.command).toBeUndefined();
    expect(step.state).toMatchObject({ phase: "held", heldReason: "no-shrink" });
  });

  it("keeps an idle Antigravity /compact verifying across settle timeouts until the next turn reports", () => {
    const agyRunning: AutoCompactionContext = { ...running, turnId: "t2", reportsFillOnNextTurn: true };
    const agyIdle: AutoCompactionContext = { ...idle, reportsFillOnNextTurn: true };
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill", usedTokens: 412_000, threshold, context: agyIdle,
    });
    expect(step.command?.kind).toBe("start-compact");
    step = stepAutoCompaction(step.state, { kind: "turn-started", turnId: "t2" });
    step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", turnId: "t2", context: agyRunning });
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 425_000, threshold, context: agyRunning });
    step = stepAutoCompaction(step.state, { kind: "turn-ended", turnId: "t2", outcome: "completed", context: agyIdle });
    expect(step.command).toBeUndefined();
    expect(step.state.phase).toBe("verifying");
    // Idle wait beyond 15s must not falsely hold as no-shrink.
    step = stepAutoCompaction(step.state, { kind: "settle-timeout", context: agyIdle });
    expect(step.state.phase).toBe("verifying");
    expect(step.command).toBeUndefined();
    // Next user turn drops below trigger -> re-armed.
    step = stepAutoCompaction(step.state, { kind: "turn-started", turnId: "t3" });
    step = stepAutoCompaction(step.state, {
      kind: "fill", usedTokens: 20_551, threshold, context: { ...agyRunning, turnId: "t3" },
    });
    expect(step.state.phase).toBe("armed");
  });

  it("does not send a continuation, retry idle /compact, or hold when a steered Antigravity /compact turn is cancelled or fails", () => {
    const agyRunning: AutoCompactionContext = { ...running, reportsFillOnNextTurn: true };
    const agyIdle: AutoCompactionContext = { ...idle, reportsFillOnNextTurn: true };
    for (const outcome of ["cancelled", "failed"] as const) {
      let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
        kind: "fill", usedTokens: 412_000, threshold, context: agyRunning,
      });
      step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", context: agyRunning });
      step = stepAutoCompaction(step.state, { kind: "turn-ended", turnId: "t1", outcome, context: agyIdle });
      expect(step.command).toBeUndefined();
      expect(step.state.phase).toBe("armed");
      // Neither a settle timeout nor a later compaction signal sends a continuation or idle retry.
      step = stepAutoCompaction(step.state, { kind: "settle-timeout", context: agyIdle });
      expect(step.command).toBeUndefined();
      expect(step.state.phase).toBe("armed");
      step = stepAutoCompaction(step.state, { kind: "compaction-observed", context: agyIdle });
      expect(step.command).toBeUndefined();
      expect(step.state.phase).toBe("armed");
    }
  });

  it("suppresses start-continuation in completed() when evidence arrived before dispatch-accepted on a cancelled steered turn", () => {
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill", usedTokens: 412_000, threshold, context: running,
    });
    step = stepAutoCompaction(step.state, { kind: "compaction-observed", context: running });
    step = stepAutoCompaction(step.state, { kind: "turn-ended", turnId: "t1", outcome: "cancelled", context: idle });
    step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", context: idle });
    expect(step.command).toBeUndefined();
    expect(step.state.phase).toBe("armed");
  });

  it("does not inherit turnEnded from a different turn when dispatch-accepted arrives for an idle compaction", () => {
    const agyIdle: AutoCompactionContext = { ...idle, reportsFillOnNextTurn: true };
    const agyRunningT3: AutoCompactionContext = { ...running, turnId: "t3", reportsFillOnNextTurn: true };
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill", usedTokens: 412_000, threshold, context: agyIdle,
    });
    expect(step.command?.kind).toBe("start-compact");
    // Unrelated turn t2 runs and completes while start-compact is still awaiting its turnId.
    step = stepAutoCompaction(step.state, { kind: "turn-started", turnId: "t2" });
    step = stepAutoCompaction(step.state, { kind: "turn-ended", turnId: "t2", outcome: "completed", context: agyIdle });
    // Now start-compact resolves with its own turnId t3 while t3 is running.
    step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", turnId: "t3", context: agyRunningT3 });
    expect(step.state.phase).toBe("compacting");
    expect(step.state.turnId).toBe("t3");
    expect(step.state.turnEnded).toBe(false);
    // t3's own summarization fill must not falsely transition to held("no-shrink").
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 425_000, threshold, context: agyRunningT3 });
    expect(step.state.phase).toBe("compacting");
  });

  // Production regression (Antigravity steered /compact continuing in the same turn):
  // when a deferred-fill provider resumes post-compaction model calls inside the steered turn
  // and reports a fill below trigger before turn-ended, compaction must settle immediately to
  // armed (unblocking steering and clearing "Compacting context") without sending a spurious
  // continuation when the turn eventually finishes.
  it("settles a deferred-fill steered compaction to armed when a lowered fill arrives mid-turn", () => {
    fc.assert(fc.property(
      fc.integer({ min: 409_600, max: 600_000 }),
      fc.integer({ min: 1_000, max: 409_599 }),
      fc.boolean(),
      fc.boolean(),
      (preCompactTokens, postCompactTokens, fillBeforeAccept, includeSummaryFill) => {
        const agyRunning: AutoCompactionContext = { ...running, reportsFillOnNextTurn: true };
        const agyIdle: AutoCompactionContext = { ...idle, reportsFillOnNextTurn: true };
        let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
          kind: "fill", usedTokens: preCompactTokens, threshold, context: agyRunning,
        });
        expect(step.command).toEqual({
          kind: "steer-compact", turnId: "t1", usedTokens: preCompactTokens, triggerTokens: 409_600,
        });
        if (includeSummaryFill) {
          step = stepAutoCompaction(step.state, {
            kind: "fill", usedTokens: preCompactTokens + 13_000, threshold, context: agyRunning,
          });
          expect(step.state.phase).toBe("steering");
        }
        if (fillBeforeAccept) {
          step = stepAutoCompaction(step.state, {
            kind: "fill", usedTokens: postCompactTokens, threshold, context: agyRunning,
          });
          step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", context: agyRunning });
        } else {
          step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", context: agyRunning });
          expect(step.state.phase).toBe("compacting");
          step = stepAutoCompaction(step.state, {
            kind: "fill", usedTokens: postCompactTokens, threshold, context: agyRunning,
          });
        }
        expect(step.state.phase).toBe("armed");
        expect(step.state.lastFill).toBe(postCompactTokens);
        expect(step.command).toBeUndefined();

        // Turn eventually finishes its post-compaction work: must NOT send a redundant continuation,
        // and must stamp lastActivityAt because real work happened after compaction.
        step = stepAutoCompaction(step.state, {
          kind: "turn-ended", turnId: "t1", outcome: "completed", now: 50_000, context: agyIdle,
        });
        expect(step.state.phase).toBe("armed");
        expect(step.command).toBeUndefined();
        expect(step.state.lastActivityAt).toBe(50_000);
      },
    ));
  });

  it("exits compacting immediately on Antigravity when a steered /compact continues in-turn at 10% context", () => {
    const agyRunning: AutoCompactionContext = { ...running, reportsFillOnNextTurn: true };
    const agyIdle: AutoCompactionContext = { ...idle, reportsFillOnNextTurn: true };
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill", usedTokens: 412_012, threshold, context: agyRunning,
    });
    expect(step.command?.kind).toBe("steer-compact");
    step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", context: agyRunning });
    expect(step.state.phase).toBe("compacting");
    // Agent wakes up after compaction inside the same turn and reports ~10% context (104,858 tokens).
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 104_858, threshold, context: agyRunning });
    expect(step.state.phase).toBe("armed");
    expect(step.state.lastFill).toBe(104_858);
    expect(step.command).toBeUndefined();
    step = stepAutoCompaction(step.state, {
      kind: "turn-ended", turnId: "t1", outcome: "completed", now: 120_000, context: agyIdle,
    });
    expect(step.state.phase).toBe("armed");
    expect(step.command).toBeUndefined();
    expect(step.state.lastActivityAt).toBe(120_000);
  });

  it("exits compacting after compaction-summary-observed when an in-turn post-compaction fill does not shrink or completes proactive compaction", () => {
    const agyRunning: AutoCompactionContext = { ...running, reportsFillOnNextTurn: true };
    const agyIdle: AutoCompactionContext = { ...idle, reportsFillOnNextTurn: true };

    // Threshold steered compaction whose continued post-compaction call is still above trigger -> held(no-shrink).
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill", usedTokens: 412_000, threshold, context: agyRunning,
    });
    step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", context: agyRunning });
    step = stepAutoCompaction(step.state, { kind: "compaction-summary-observed", turnId: "t1" });
    expect(step.state.phase).toBe("compacting");
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 415_000, threshold, context: agyRunning });
    expect(step.state).toMatchObject({ phase: "held", heldReason: "no-shrink" });

    // Proactive pre-sleep compaction turn woken mid-turn after summary -> armed immediately.
    let proactive = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, { kind: "turn-started", turnId: "u-1" });
    proactive = stepAutoCompaction(proactive.state, {
      kind: "fill", usedTokens: 180_000, threshold, context: { ...agyRunning, turnId: "u-1" },
    });
    proactive = stepAutoCompaction(proactive.state, {
      kind: "wait-registered", preSleepTriggerTokens: 150_000, context: { ...agyRunning, turnId: "u-1" },
    });
    proactive = stepAutoCompaction(proactive.state, {
      kind: "turn-ended", turnId: "u-1", outcome: "completed", now: 10_000, context: agyIdle,
    });
    expect(proactive.command?.kind).toBe("start-compact");
    proactive = stepAutoCompaction(proactive.state, { kind: "turn-started", turnId: "c-1" });
    proactive = stepAutoCompaction(proactive.state, {
      kind: "dispatch-accepted", turnId: "c-1", context: { ...agyRunning, turnId: "c-1" },
    });
    proactive = stepAutoCompaction(proactive.state, { kind: "compaction-summary-observed", turnId: "c-1" });
    expect(proactive.state.phase).toBe("compacting");
    proactive = stepAutoCompaction(proactive.state, {
      kind: "fill", usedTokens: 60_000, threshold, context: { ...agyRunning, turnId: "c-1" },
    });
    expect(proactive.state.phase).toBe("armed");
    expect(proactive.state.lastFill).toBe(60_000);
  });

  it("preserves start-continuation when a steered deferred-fill turn ends before a below-trigger idle fill and dispatch-accepted", () => {
    const agyRunning: AutoCompactionContext = { ...running, reportsFillOnNextTurn: true };
    const agyIdle: AutoCompactionContext = { ...idle, reportsFillOnNextTurn: true };
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill", usedTokens: 412_000, threshold, context: agyRunning,
    });
    expect(step.state.phase).toBe("steering");
    // Steered turn completes cleanly before dispatch-accepted lands.
    step = stepAutoCompaction(step.state, {
      kind: "turn-ended", turnId: "t1", outcome: "completed", context: agyIdle,
    });
    // Idle below-trigger fill before dispatch-accepted must NOT mark continuedInTurn.
    step = stepAutoCompaction(step.state, {
      kind: "fill", usedTokens: 100_000, threshold, context: agyIdle,
    });
    step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", context: agyIdle });
    expect(step.command).toEqual({ kind: "start-continuation" });
    expect(step.state.phase).toBe("verifying");
  });

  it("settles idle-only proactive compaction without a threshold when summary and in-turn fill arrive during starting", () => {
    const agyIdle: AutoCompactionContext = { ...idle, canSteer: false, reportsFillOnNextTurn: true };
    const agyRunning: AutoCompactionContext = { ...running, turnId: "c-1", canSteer: false, reportsFillOnNextTurn: true };
    const policy: IdleCompactionPolicy = { cacheTtlMs: 5 * 60_000, leadMs: 2 * 60_000, minTokens: 150_000 };
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, { kind: "turn-started", turnId: "u-1" });
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 180_000, context: { ...agyRunning, turnId: "u-1" } });
    step = stepAutoCompaction(step.state, { kind: "turn-ended", turnId: "u-1", outcome: "completed", now: 1_000, context: agyIdle });
    step = stepAutoCompaction(step.state, { kind: "idle-tick", now: 1_000 + 3 * 60_000, policy, context: agyIdle });
    expect(step.command?.kind).toBe("start-compact");
    expect(step.state.phase).toBe("starting");
    step = stepAutoCompaction(step.state, { kind: "turn-started", turnId: "c-1" });
    step = stepAutoCompaction(step.state, { kind: "compaction-summary-observed", turnId: "c-1" });
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 60_000, context: agyRunning });
    step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", turnId: "c-1", context: agyRunning });
    expect(step.state.phase).toBe("armed");
    expect(step.state.lastFill).toBe(60_000);
  });

  it("does not leak sawCompactionSummary from an unrelated turn into dispatch-accepted for start-compact", () => {
    const agyIdle: AutoCompactionContext = { ...idle, reportsFillOnNextTurn: true };
    const agyRunningT3: AutoCompactionContext = { ...running, turnId: "t3", reportsFillOnNextTurn: true };
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill", usedTokens: 412_000, threshold, context: agyIdle,
    });
    expect(step.command?.kind).toBe("start-compact");
    // Unrelated turn t2 starts, emits a summary, and finishes before start-compact resolves with t3.
    step = stepAutoCompaction(step.state, { kind: "turn-started", turnId: "t2" });
    step = stepAutoCompaction(step.state, { kind: "compaction-summary-observed", turnId: "t2" });
    step = stepAutoCompaction(step.state, { kind: "turn-ended", turnId: "t2", outcome: "completed", context: agyIdle });
    step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", turnId: "t3", context: agyRunningT3 });
    expect(step.state.phase).toBe("compacting");
    expect(step.state.sawCompactionSummary).toBeUndefined();
    // t3's own high fill must stay compacting, not falsely hold as no-shrink.
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 425_000, threshold, context: agyRunningT3 });
    expect(step.state.phase).toBe("compacting");
  });
});

describe("prompt-cache-aware idle compaction", () => {
  const MINUTE = 60_000;
  const idle: AutoCompactionContext = { turnRunning: false, canSteer: false, canStart: "yes" };
  const running: AutoCompactionContext = { turnRunning: true, turnId: "t1", canSteer: false, canStart: "yes" };
  const subscriptionPolicy: IdleCompactionPolicy = {
    cacheTtlMs: 60 * MINUTE,
    leadMs: 2 * MINUTE,
    minTokens: 50_000,
  };
  const apiPolicy: IdleCompactionPolicy = {
    cacheTtlMs: 5 * MINUTE,
    leadMs: 2 * MINUTE,
    minTokens: 50_000,
  };

  it("partitions wall-clock time strictly into wait, warm due window [ttl - lead, ttl), and expired", () => {
    fc.assert(fc.property(
      fc.integer({ min: 0, max: 100_000 }),
      fc.integer({ min: 3 * MINUTE, max: 120 * MINUTE }),
      fc.integer({ min: 1_000, max: 200_000 }),
      fc.integer({ min: 0, max: 250_000 }),
      fc.integer({ min: -MINUTE, max: 150 * MINUTE }),
      (lastActivityAt, cacheTtlMs, minTokens, usedTokens, offsetMs) => {
        const leadMs = Math.min(2 * MINUTE, cacheTtlMs - 1);
        const now = lastActivityAt + offsetMs;
        const result = evaluateIdleCompactionWindow({
          lastActivityAt,
          usedTokens,
          now,
          policy: { cacheTtlMs, leadMs, minTokens },
        });
        if (usedTokens < minTokens) {
          expect(result.kind).toBe("too-small");
          return;
        }
        const expiresAt = lastActivityAt + cacheTtlMs;
        const compactAt = expiresAt - leadMs;
        if (now < compactAt) {
          expect(result).toEqual({ kind: "wait", compactAt, expiresAt, delayMs: compactAt - now });
        } else if (now >= expiresAt) {
          expect(result).toEqual({ kind: "expired", expiresAt });
        } else {
          expect(result).toEqual({ kind: "due", compactAt, expiresAt, remainingWarmMs: expiresAt - now });
        }
      },
    ));
  });

  type IdleOp =
    | { kind: "start-turn" }
    | { kind: "end-turn"; outcome: "completed" | "failed" | "cancelled" }
    | { kind: "fill"; used: number }
    | { kind: "advance"; ms: number }
    | { kind: "scheduled-idle-tick"; offsetMs: number }
    | { kind: "idle-tick" }
    | { kind: "accept" }
    | { kind: "defer" }
    | { kind: "refuse" }
    | { kind: "provider-compaction" };

  const idleOpArb: fc.Arbitrary<IdleOp> = fc.oneof(
    { weight: 3, arbitrary: fc.constant({ kind: "start-turn" as const }) },
    {
      weight: 4,
      arbitrary: fc.constantFrom<"completed" | "failed" | "cancelled">("completed", "completed", "failed", "cancelled")
        .map((outcome) => ({ kind: "end-turn" as const, outcome })),
    },
    { weight: 4, arbitrary: fc.integer({ min: 10_000, max: 140_000 }).map((used) => ({ kind: "fill" as const, used })) },
    {
      weight: 2,
      arbitrary: fc.integer({ min: 0, max: 7 * MINUTE }).map((ms) => ({ kind: "advance" as const, ms })),
    },
    {
      // Simulate the monitor's scheduled one-shot timer firing just before, inside, or at expiry.
      weight: 6,
      arbitrary: fc.constantFrom(-1, 0, 1_000, MINUTE, 2 * MINUTE - 1, 2 * MINUTE)
        .map((offsetMs) => ({ kind: "scheduled-idle-tick" as const, offsetMs })),
    },
    { weight: 3, arbitrary: fc.constant({ kind: "idle-tick" as const }) },
    { weight: 6, arbitrary: fc.constant({ kind: "accept" as const }) },
    { weight: 1, arbitrary: fc.constant({ kind: "defer" as const }) },
    { weight: 1, arbitrary: fc.constant({ kind: "refuse" as const }) },
    { weight: 3, arbitrary: fc.constant({ kind: "provider-compaction" as const }) },
  );

  it("compacts idle threads only inside the warm pre-expiry window and at most once per idle period", () => {
    // Reaching an accepted idle compaction takes five ops in order, which
    // random ops alone met only by chance: one full local run of 100 had none.
    // Every run opens with a warm idle episode that must compact (a completed
    // turn at or above minTokens, then a scheduled tick inside [ttl - lead, ttl) and
    // an accepted dispatch), so the guard below holds on every seed; the
    // random ops after it explore the rest.
    const warmEpisodeArb: fc.Arbitrary<IdleOp[]> = fc.tuple(
      fc.integer({ min: apiPolicy.minTokens, max: 140_000 }),
      fc.constantFrom(0, 1_000, MINUTE, 2 * MINUTE - 1),
    ).map(([used, offsetMs]) => [
      { kind: "start-turn" },
      { kind: "fill", used },
      { kind: "end-turn", outcome: "completed" },
      { kind: "scheduled-idle-tick", offsetMs },
      { kind: "accept" },
    ]);
    const idleOpsArb = fc.tuple(warmEpisodeArb, fc.array(idleOpArb, { minLength: 15, maxLength: 60, size: "max" }))
      .map(([episode, rest]) => [...episode, ...rest]);
    let totalAccepted = 0;
    fc.assert(fc.property(idleOpsArb, (ops) => {
      let state = INITIAL_AUTO_COMPACTION_STATE;
      let now = 0;
      let turnRunning = false;
      let turnId: string | undefined;
      let nextTurn = 1;
      let openCompact = false;
      let idleCompactionsSinceActivity = 0;
      let acceptedThisRun = 0;

      const ctx = (): AutoCompactionContext => ({
        turnRunning,
        ...(turnId ? { turnId } : {}),
        canSteer: false,
        canStart: "yes",
      });

      for (const op of ops) {
        switch (op.kind) {
          case "start-turn":
            if (turnRunning || openCompact) break;
            turnRunning = true;
            turnId = `u-${nextTurn++}`;
            state = stepAutoCompaction(state, { kind: "turn-started", turnId }).state;
            break;
          case "end-turn": {
            if (!turnRunning) break;
            const endedTurn = turnId;
            turnRunning = false;
            turnId = undefined;
            const wasCompacting = endedTurn?.startsWith("c-") === true;
            state = stepAutoCompaction(state, {
              kind: "turn-ended",
              turnId: endedTurn,
              outcome: op.outcome,
              now,
              context: ctx(),
            }).state;
            if (wasCompacting) {
              // A compaction turn's own completion must never re-arm idle compaction.
              expect(state.lastActivityAt).toBeUndefined();
            } else if (op.outcome === "completed") {
              idleCompactionsSinceActivity = 0;
            }
            break;
          }
          case "fill":
            state = stepAutoCompaction(state, {
              kind: "fill",
              usedTokens: op.used,
              threshold: { triggerTokens: 160_000, rearmTokens: 144_000, duringTurn: "wait" },
              context: ctx(),
            }).state;
            break;
          case "advance":
            now += op.ms;
            break;
          case "scheduled-idle-tick":
          case "idle-tick": {
            if (op.kind === "scheduled-idle-tick" && state.lastActivityAt !== undefined) {
              const target = state.lastActivityAt + (apiPolicy.cacheTtlMs - apiPolicy.leadMs) + op.offsetMs;
              if (target > now) now = target;
            }
            const before = state;
            const step = stepAutoCompaction(state, {
              kind: "idle-tick",
              now,
              policy: apiPolicy,
              context: ctx(),
            });
            state = step.state;
            if (step.command?.kind === "start-compact") {
              // Must only fire while idle, above minTokens, and strictly inside [ttl - lead, ttl).
              expect(turnRunning).toBe(false);
              expect(openCompact).toBe(false);
              expect(step.command.reason).toBe("idle-cache-expiry");
              expect(before.lastFill ?? 0).toBeGreaterThanOrEqual(apiPolicy.minTokens);
              expect(before.lastActivityAt).toBeDefined();
              const elapsed = now - before.lastActivityAt!;
              expect(elapsed).toBeGreaterThanOrEqual(apiPolicy.cacheTtlMs - apiPolicy.leadMs);
              expect(elapsed).toBeLessThan(apiPolicy.cacheTtlMs);
              openCompact = true;
            }
            break;
          }
          case "accept": {
            if (!openCompact) break;
            openCompact = false;
            const compactTurnId = `c-${nextTurn++}`;
            turnRunning = true;
            turnId = compactTurnId;
            state = stepAutoCompaction(state, { kind: "turn-started", turnId: compactTurnId }).state;
            state = stepAutoCompaction(state, {
              kind: "dispatch-accepted",
              turnId: compactTurnId,
              context: ctx(),
            }).state;
            idleCompactionsSinceActivity += 1;
            totalAccepted += 1;
            acceptedThisRun += 1;
            expect(idleCompactionsSinceActivity).toBeLessThanOrEqual(1);
            break;
          }
          case "defer":
            if (!openCompact) break;
            openCompact = false;
            state = stepAutoCompaction(state, { kind: "dispatch-deferred" }).state;
            break;
          case "refuse":
            if (!openCompact) break;
            openCompact = false;
            state = stepAutoCompaction(state, { kind: "dispatch-refused", context: ctx() }).state;
            break;
          case "provider-compaction":
            state = stepAutoCompaction(state, { kind: "compaction-observed", context: ctx() }).state;
            break;
        }
      }
      // The opening warm episode compacts on every run.
      expect(acceptedThisRun, "the warm idle episode did not compact").toBeGreaterThan(0);
    }));
    expect(totalAccepted).toBeGreaterThan(0);
  });

  it("compacts a Claude subscription thread at 58m while warm, and skips before 58m or at/after 60m", () => {
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill",
      usedTokens: 110_000,
      threshold: { triggerTokens: 160_000, rearmTokens: 144_000, duringTurn: "wait" },
      context: running,
    });
    step = stepAutoCompaction(step.state, {
      kind: "turn-ended",
      turnId: "t1",
      outcome: "completed",
      now: 0,
      context: idle,
    });
    // 57m59s: too early, keep warm cache intact.
    const tooEarly = stepAutoCompaction(step.state, {
      kind: "idle-tick",
      now: 58 * MINUTE - 1,
      policy: subscriptionPolicy,
      context: idle,
    });
    expect(tooEarly.command).toBeUndefined();
    expect(tooEarly.state.lastActivityAt).toBe(0);

    // 60m00s (e.g. after laptop sleep): cache already expired, do NOT compact cold cache.
    const expired = stepAutoCompaction(step.state, {
      kind: "idle-tick",
      now: 60 * MINUTE,
      policy: subscriptionPolicy,
      context: idle,
    });
    expect(expired.command).toBeUndefined();
    expect(expired.state.lastActivityAt).toBeUndefined();

    // 58m00s: inside the 2-minute pre-expiry warm window -> compact once!
    const due = stepAutoCompaction(step.state, {
      kind: "idle-tick",
      now: 58 * MINUTE,
      policy: subscriptionPolicy,
      context: idle,
    });
    expect(due.command).toEqual({
      kind: "start-compact",
      usedTokens: 110_000,
      triggerTokens: 50_000,
      reason: "idle-cache-expiry",
    });
    // After compaction completes (even if still >= minTokens and its own turn-ended arrives
    // after settling via lowered fill), another idle tick does not re-arm or loop.
    let next = stepAutoCompaction(due.state, { kind: "dispatch-accepted", turnId: "c1", context: { ...running, turnId: "c1" } });
    next = stepAutoCompaction(next.state, { kind: "fill", usedTokens: 60_000, context: { ...running, turnId: "c1" } });
    expect(next.state.phase).toBe("armed");
    expect(next.state.lastActivityAt).toBeUndefined();
    next = stepAutoCompaction(next.state, {
      kind: "turn-ended",
      turnId: "c1",
      outcome: "completed",
      now: 58 * MINUTE + 5_000,
      context: idle,
    });
    expect(next.state.phase).toBe("armed");
    expect(next.state.lastActivityAt).toBeUndefined();
    const repeat = stepAutoCompaction(next.state, {
      kind: "idle-tick",
      now: 116 * MINUTE + 5_000,
      policy: subscriptionPolicy,
      context: idle,
    });
    expect(repeat.command).toBeUndefined();
  });

  it("does not re-arm idle compaction when Claude emits compaction-observed before the compaction turn ends", () => {
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill",
      usedTokens: 110_000,
      threshold: { triggerTokens: 160_000, rearmTokens: 144_000, duringTurn: "wait" },
      context: running,
    });
    step = stepAutoCompaction(step.state, {
      kind: "turn-ended",
      turnId: "t1",
      outcome: "completed",
      now: 0,
      context: idle,
    });
    step = stepAutoCompaction(step.state, {
      kind: "idle-tick",
      now: 58 * MINUTE,
      policy: subscriptionPolicy,
      context: idle,
    });
    expect(step.command).toMatchObject({ kind: "start-compact", reason: "idle-cache-expiry" });
    step = stepAutoCompaction(step.state, { kind: "turn-started", turnId: "c1" });
    step = stepAutoCompaction(step.state, {
      kind: "dispatch-accepted",
      turnId: "c1",
      context: { ...running, turnId: "c1" },
    });
    // Claude emits thread/compacted (compact_boundary) before the /compact turn ends.
    step = stepAutoCompaction(step.state, {
      kind: "compaction-observed",
      context: { ...running, turnId: "c1" },
    });
    expect(step.state.phase).toBe("armed");
    // Even an intermediate fill report before turn/completed must preserve turn-end suppression.
    step = stepAutoCompaction(step.state, {
      kind: "fill",
      usedTokens: 65_000,
      threshold: { triggerTokens: 160_000, rearmTokens: 144_000, duringTurn: "wait" },
      context: { ...running, turnId: "c1" },
    });
    // Now /compact's own turn/completed arrives: must NOT set lastActivityAt.
    step = stepAutoCompaction(step.state, {
      kind: "turn-ended",
      turnId: "c1",
      outcome: "completed",
      now: 58 * MINUTE + 3_000,
      context: idle,
    });
    expect(step.state.lastActivityAt).toBeUndefined();
    const repeat = stepAutoCompaction(step.state, {
      kind: "idle-tick",
      now: 116 * MINUTE + 3_000,
      policy: subscriptionPolicy,
      context: idle,
    });
    expect(repeat.command).toBeUndefined();

    // A later real user turn re-arms idle compaction normally.
    step = stepAutoCompaction(step.state, { kind: "turn-started", turnId: "u2" });
    step = stepAutoCompaction(step.state, {
      kind: "turn-ended",
      turnId: "u2",
      outcome: "completed",
      now: 120 * MINUTE,
      context: idle,
    });
    expect(step.state.lastActivityAt).toBe(120 * MINUTE);
    const rearmed = stepAutoCompaction(step.state, {
      kind: "idle-tick",
      now: 178 * MINUTE,
      policy: subscriptionPolicy,
      context: idle,
    });
    expect(rearmed.command).toMatchObject({ kind: "start-compact", reason: "idle-cache-expiry" });
  });

  it("does not re-arm idle compaction after a manual compaction turn observes compaction-observed before turn-ended", () => {
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill",
      usedTokens: 90_000,
      context: { ...running, turnId: "m1" },
    });
    step = stepAutoCompaction(step.state, {
      kind: "compaction-observed",
      context: { ...running, turnId: "m1" },
    });
    step = stepAutoCompaction(step.state, {
      kind: "turn-ended",
      turnId: "m1",
      outcome: "completed",
      now: 10_000,
      context: idle,
    });
    expect(step.state.lastActivityAt).toBeUndefined();
  });

  it("compacts a Claude API thread at 3m while warm (5m TTL - 2m lead)", () => {
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill",
      usedTokens: 80_000,
      context: running,
    });
    step = stepAutoCompaction(step.state, {
      kind: "turn-ended",
      turnId: "t1",
      outcome: "completed",
      now: 1_000,
      context: idle,
    });
    expect(stepAutoCompaction(step.state, {
      kind: "idle-tick",
      now: 1_000 + 3 * MINUTE - 1,
      policy: apiPolicy,
      context: idle,
    }).command).toBeUndefined();

    const due = stepAutoCompaction(step.state, {
      kind: "idle-tick",
      now: 1_000 + 3 * MINUTE,
      policy: apiPolicy,
      context: idle,
    });
    expect(due.command).toEqual({
      kind: "start-compact",
      usedTokens: 80_000,
      triggerTokens: 50_000,
      reason: "idle-cache-expiry",
    });
  });

  // Counterexample F5: deferred-fill idle compaction must re-arm directly instead of falsely holding later threshold turns.
  it("does not falsely hold a thread as no-shrink after a deferred-fill idle compaction when a later user turn crosses the threshold", () => {
    const deferredIdle: AutoCompactionContext = { ...idle, reportsFillOnNextTurn: true };
    const deferredRunning: AutoCompactionContext = { ...running, reportsFillOnNextTurn: true };
    const threshold = { triggerTokens: 160_000, rearmTokens: 144_000, duringTurn: "wait" as const };
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill",
      usedTokens: 100_000,
      threshold,
      context: deferredRunning,
    });
    step = stepAutoCompaction(step.state, {
      kind: "turn-ended",
      turnId: "t1",
      outcome: "completed",
      now: 0,
      context: deferredIdle,
    });
    step = stepAutoCompaction(step.state, {
      kind: "idle-tick",
      now: 58 * MINUTE,
      policy: subscriptionPolicy,
      context: deferredIdle,
    });
    expect(step.command).toMatchObject({ kind: "start-compact", reason: "idle-cache-expiry" });
    step = stepAutoCompaction(step.state, {
      kind: "dispatch-accepted",
      turnId: "c1",
      context: { ...deferredRunning, turnId: "c1" },
    });
    step = stepAutoCompaction(step.state, {
      kind: "turn-ended",
      turnId: "c1",
      outcome: "completed",
      now: 58 * MINUTE + 5_000,
      context: deferredIdle,
    });
    expect(step.state.phase).toBe("armed");
    // Next user turn grows past threshold -> must queue threshold compaction, not hold("no-shrink").
    step = stepAutoCompaction(step.state, { kind: "turn-started", turnId: "t2" });
    step = stepAutoCompaction(step.state, {
      kind: "fill",
      usedTokens: 170_000,
      threshold,
      context: { ...deferredRunning, turnId: "t2" },
    });
    expect(step.state.phase).toBe("due");
    expect(step.state.heldReason).toBeUndefined();
  });

  // Counterexample F6: a user turn winning the race while idle start-compact is in flight clears lastActivityAt on defer.
  it("drops the stale idle activity anchor when another turn starts before an idle compaction is deferred", () => {
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill",
      usedTokens: 100_000,
      context: running,
    });
    step = stepAutoCompaction(step.state, {
      kind: "turn-ended",
      turnId: "t1",
      outcome: "completed",
      now: 0,
      context: idle,
    });
    step = stepAutoCompaction(step.state, {
      kind: "idle-tick",
      now: 58 * MINUTE,
      policy: subscriptionPolicy,
      context: idle,
    });
    expect(step.state.phase).toBe("starting");
    // Competing user turn wins before startCompact answers busy/deferred.
    step = stepAutoCompaction(step.state, { kind: "turn-started", turnId: "t-user" });
    step = stepAutoCompaction(step.state, { kind: "dispatch-deferred" });
    expect(step.state.phase).toBe("armed");
    expect(step.state.lastActivityAt).toBeUndefined();
  });
});

describe("pre-sleep compaction on wait registration", () => {
  const preSleepTrigger = 150_000;
  const threshold = { triggerTokens: 409_600, rearmTokens: 368_640, duringTurn: "steer" as const, preSleepTriggerTokens: preSleepTrigger };

  it("drops a pending wait trigger when a new model only enables threshold compaction", () => {
    const context = { turnRunning: true, turnId: "work", canSteer: true, canStart: "yes" as const };
    const waiting = stepAutoCompaction({ phase: "armed", lastFill: 179_474 }, {
      kind: "wait-registered",
      preSleepTriggerTokens: preSleepTrigger,
      context,
    });
    const updated = stepAutoCompaction(waiting.state, {
      kind: "fill",
      usedTokens: 179_474,
      threshold: { triggerTokens: 200_000, rearmTokens: 180_000, duringTurn: "wait" },
      context,
    });
    const ended = stepAutoCompaction(updated.state, {
      kind: "turn-ended",
      outcome: "completed",
      turnId: "work",
      now: 10_000,
      context: { turnRunning: false, canSteer: false, canStart: "yes" },
    });
    expect(ended.command).toBeUndefined();
  });

  it("never steers mid-turn, compacts on clean turn end above preSleepTriggerTokens, and never holds threshold compaction on refusal/no-shrink", () => {
    fc.assert(fc.property(
      fc.integer({ min: 0, max: 409_599 }),
      fc.integer({ min: 0, max: 409_599 }),
      fc.constantFrom<"completed" | "failed" | "cancelled">("completed", "failed", "cancelled"),
      fc.constantFrom<"yes" | "blocked" | "unsupported">("yes", "blocked", "unsupported"),
      fc.constantFrom<"accept-shrink" | "accept-no-shrink" | "refuse" | "defer">("accept-shrink", "accept-no-shrink", "refuse", "defer"),
      fc.boolean(),
      (initialFill, finalFill, outcome, canStart, dispatchResult, reportsFillOnNextTurn) => {
        const runningCtx: AutoCompactionContext = {
          turnRunning: true,
          turnId: "t1",
          canSteer: true,
          canStart,
          ...(reportsFillOnNextTurn ? { reportsFillOnNextTurn: true } : {}),
        };
        const idleCtx: AutoCompactionContext = {
          turnRunning: false,
          canSteer: true,
          canStart,
          ...(reportsFillOnNextTurn ? { reportsFillOnNextTurn: true } : {}),
        };
        let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, { kind: "turn-started", turnId: "t1" });
        step = stepAutoCompaction(step.state, {
          kind: "fill",
          usedTokens: initialFill,
          threshold,
          context: runningCtx,
        });
        step = stepAutoCompaction(step.state, {
          kind: "wait-registered",
          preSleepTriggerTokens: preSleepTrigger,
          context: runningCtx,
        });
        // Never steers or starts mid-turn for pre-sleep.
        expect(step.command).toBeUndefined();
        expect(step.state.phase).toBe("armed");
        expect(step.state.preSleepPending).toBe(true);

        // A subsequent sub-threshold fill before turn end preserves preSleepPending.
        step = stepAutoCompaction(step.state, {
          kind: "fill",
          usedTokens: finalFill,
          threshold,
          context: runningCtx,
        });
        expect(step.command).toBeUndefined();
        expect(step.state.preSleepPending).toBe(true);

        // Turn finishes.
        step = stepAutoCompaction(step.state, {
          kind: "turn-ended",
          turnId: "t1",
          outcome,
          now: 10_000,
          context: idleCtx,
        });
        const shouldStart = outcome === "completed" && canStart === "yes" && finalFill >= preSleepTrigger;
        if (!shouldStart) {
          expect(step.command).toBeUndefined();
          expect(step.state.phase).toBe("armed");
          expect(step.state.preSleepPending).toBeUndefined();
          return;
        }
        expect(step.command).toEqual({
          kind: "start-compact",
          usedTokens: finalFill,
          triggerTokens: preSleepTrigger,
          reason: "pre-sleep",
        });
        expect(step.state.phase).toBe("starting");

        if (dispatchResult === "refuse") {
          step = stepAutoCompaction(step.state, { kind: "dispatch-refused", context: idleCtx });
          expect(step.state.phase).toBe("armed");
          expect(step.state.heldReason).toBeUndefined();
        } else if (dispatchResult === "defer") {
          step = stepAutoCompaction(step.state, { kind: "dispatch-deferred" });
          expect(step.state.phase).toBe("armed");
          expect(step.state.preSleepPending).toBeUndefined();
        } else {
          step = stepAutoCompaction(step.state, {
            kind: "dispatch-accepted",
            turnId: "c1",
            context: { ...runningCtx, turnId: "c1" },
          });
          step = stepAutoCompaction(step.state, {
            kind: "turn-ended",
            turnId: "c1",
            outcome: "completed",
            now: 12_000,
            context: idleCtx,
          });
          if (!reportsFillOnNextTurn) {
            step = stepAutoCompaction(step.state, {
              kind: "fill",
              usedTokens: dispatchResult === "accept-shrink" ? Math.max(0, finalFill - 1) : finalFill,
              threshold,
              context: idleCtx,
            });
          }
          expect(step.state.phase).toBe("armed");
          expect(step.state.heldReason).toBeUndefined();
        }
      },
    ));
  });

  it("compacts immediately when wait-registered arrives on an already-idle thread inside the warm cache window", () => {
    const MINUTE = 60_000;
    const runningCtx: AutoCompactionContext = { turnRunning: true, turnId: "t1", canSteer: false, canStart: "yes" };
    const idleCtx: AutoCompactionContext = { turnRunning: false, canSteer: false, canStart: "yes" };
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, { kind: "turn-started", turnId: "t1" });
    step = stepAutoCompaction(step.state, {
      kind: "fill",
      usedTokens: 200_000,
      threshold,
      context: runningCtx,
    });
    step = stepAutoCompaction(step.state, {
      kind: "turn-ended",
      turnId: "t1",
      outcome: "completed",
      now: 10_000,
      context: idleCtx,
    });
    expect(step.command).toBeUndefined();
    step = stepAutoCompaction(step.state, {
      kind: "wait-registered",
      preSleepTriggerTokens: preSleepTrigger,
      now: 10_000 + 30_000,
      warmCacheWindowMs: 5 * MINUTE,
      context: idleCtx,
    });
    expect(step.command).toEqual({
      kind: "start-compact",
      usedTokens: 200_000,
      triggerTokens: preSleepTrigger,
      reason: "pre-sleep",
    });
    expect(step.state.phase).toBe("starting");
  });

  it("never fires a second compaction from stale pre-compaction fill after a deferred-fill proactive compaction completes", () => {
    const MINUTE = 60_000;
    const agyRunning: AutoCompactionContext = {
      turnRunning: true,
      turnId: "t1",
      canSteer: true,
      canStart: "yes",
      reportsFillOnNextTurn: true,
    };
    const agyIdle: AutoCompactionContext = {
      turnRunning: false,
      canSteer: true,
      canStart: "yes",
      reportsFillOnNextTurn: true,
    };
    const geminiIdlePolicy: IdleCompactionPolicy = {
      cacheTtlMs: 5 * MINUTE,
      leadMs: 2 * MINUTE,
      minTokens: 150_000,
    };

    // Normal turn ends at 154,176 tokens.
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, { kind: "turn-started", turnId: "t1" });
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 154_176, threshold, context: agyRunning });
    step = stepAutoCompaction(step.state, {
      kind: "turn-ended",
      turnId: "t1",
      outcome: "completed",
      now: 0,
      context: agyIdle,
    });

    // Compaction #1 fires via idle-cache-expiry and completes cleanly on a deferred-fill provider.
    step = stepAutoCompaction(step.state, {
      kind: "idle-tick",
      now: 3 * MINUTE + 15_000,
      policy: geminiIdlePolicy,
      context: agyIdle,
    });
    expect(step.command).toMatchObject({ kind: "start-compact", reason: "idle-cache-expiry", usedTokens: 154_176 });
    step = stepAutoCompaction(step.state, { kind: "turn-started", turnId: "c1" });
    step = stepAutoCompaction(step.state, {
      kind: "dispatch-accepted",
      turnId: "c1",
      context: { ...agyRunning, turnId: "c1" },
    });
    step = stepAutoCompaction(step.state, {
      kind: "turn-ended",
      turnId: "c1",
      outcome: "completed",
      now: 3 * MINUTE + 44_000,
      context: agyIdle,
    });
    expect(step.state.phase).toBe("armed");
    expect(step.state.lastFill).toBeUndefined();
    expect(step.state.lastActivityAt).toBeUndefined();

    // Idle wait-registered right after (or 43 minutes later) must NOT fire a second compaction.
    const idleWait = stepAutoCompaction(step.state, {
      kind: "wait-registered",
      preSleepTriggerTokens: preSleepTrigger,
      now: 46 * MINUTE + 37_000,
      warmCacheWindowMs: 5 * MINUTE,
      context: agyIdle,
    });
    expect(idleWait.command).toBeUndefined();
    expect(idleWait.state.phase).toBe("armed");

    // Even a subsequent running turn that registers a wait and ends before any fresh fill arrives must NOT fire from stale fill.
    let nextTurn = stepAutoCompaction(step.state, { kind: "turn-started", turnId: "t2" });
    nextTurn = stepAutoCompaction(nextTurn.state, {
      kind: "wait-registered",
      preSleepTriggerTokens: preSleepTrigger,
      now: 46 * MINUTE + 38_000,
      warmCacheWindowMs: 5 * MINUTE,
      context: { ...agyRunning, turnId: "t2" },
    });
    nextTurn = stepAutoCompaction(nextTurn.state, {
      kind: "turn-ended",
      turnId: "t2",
      outcome: "completed",
      now: 46 * MINUTE + 40_000,
      context: agyIdle,
    });
    expect(nextTurn.command).toBeUndefined();
    expect(nextTurn.state.phase).toBe("armed");
  });

  it("never fires a second compaction from stale fill after compaction-observed without a fresh fill", () => {
    const runningCtx: AutoCompactionContext = { turnRunning: true, turnId: "t1", canSteer: false, canStart: "yes" };
    const idleCtx: AutoCompactionContext = { turnRunning: false, canSteer: false, canStart: "yes" };
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, { kind: "turn-started", turnId: "t1" });
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 195_000, threshold, context: runningCtx });
    step = stepAutoCompaction(step.state, { kind: "compaction-observed", context: runningCtx });
    expect(step.state.lastFill).toBeUndefined();

    // Wait registered in the same turn without any fresh fill after compaction must not compact again at turn end.
    step = stepAutoCompaction(step.state, {
      kind: "wait-registered",
      preSleepTriggerTokens: preSleepTrigger,
      context: runningCtx,
    });
    step = stepAutoCompaction(step.state, {
      kind: "turn-ended",
      turnId: "t1",
      outcome: "completed",
      now: 10_000,
      context: idleCtx,
    });
    expect(step.command).toBeUndefined();
    expect(step.state.phase).toBe("armed");
  });

  it("never fires idle pre-sleep compaction when lastActivityAt is absent or past the warm cache window", () => {
    const MINUTE = 60_000;
    const runningCtx: AutoCompactionContext = { turnRunning: true, turnId: "t1", canSteer: false, canStart: "yes" };
    const idleCtx: AutoCompactionContext = { turnRunning: false, canSteer: false, canStart: "yes" };

    // Case 1: lastActivityAt is absent (e.g. hydrated fill with no completed turn).
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill",
      usedTokens: 200_000,
      threshold,
      context: idleCtx,
    });
    step = stepAutoCompaction(step.state, {
      kind: "wait-registered",
      preSleepTriggerTokens: preSleepTrigger,
      now: 10_000,
      warmCacheWindowMs: 5 * MINUTE,
      context: idleCtx,
    });
    expect(step.command).toBeUndefined();
    expect(step.state.phase).toBe("armed");

    // Case 2: lastActivityAt is present, but cache window expired (cold cache).
    step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, { kind: "turn-started", turnId: "t1" });
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 200_000, threshold, context: runningCtx });
    step = stepAutoCompaction(step.state, {
      kind: "turn-ended",
      turnId: "t1",
      outcome: "completed",
      now: 10_000,
      context: idleCtx,
    });
    step = stepAutoCompaction(step.state, {
      kind: "wait-registered",
      preSleepTriggerTokens: preSleepTrigger,
      now: 10_000 + 5 * MINUTE,
      warmCacheWindowMs: 5 * MINUTE,
      context: idleCtx,
    });
    expect(step.command).toBeUndefined();
    expect(step.state.phase).toBe("armed");
    expect(step.state.lastActivityAt).toBeUndefined();
  });

  it("partitions idle pre-sleep wall-clock time strictly into clock-skew, warm [0, ttl), expired [ttl, +inf), and no-activity", () => {
    const MINUTE = 60_000;
    fc.assert(fc.property(
      fc.integer({ min: 0, max: 100_000 }),
      fc.integer({ min: 1_000, max: 120 * MINUTE }),
      fc.integer({ min: -5 * MINUTE, max: 150 * MINUTE }),
      (lastActivityAt, warmCacheWindowMs, offsetMs) => {
        const now = lastActivityAt + offsetMs;
        const result = evaluatePreSleepWarmWindow({ lastActivityAt, now, warmCacheWindowMs });
        if (offsetMs < 0) {
          expect(result).toEqual({ kind: "clock-skew" });
        } else if (offsetMs >= warmCacheWindowMs) {
          expect(result).toEqual({ kind: "expired", expiresAt: lastActivityAt + warmCacheWindowMs });
        } else {
          expect(result).toEqual({
            kind: "warm",
            expiresAt: lastActivityAt + warmCacheWindowMs,
            remainingWarmMs: warmCacheWindowMs - offsetMs,
          });
        }
      },
    ));
    expect(evaluatePreSleepWarmWindow({ lastActivityAt: undefined, now: 1_000, warmCacheWindowMs: 5 * MINUTE }))
      .toEqual({ kind: "no-activity" });
    expect(evaluatePreSleepWarmWindow({ lastActivityAt: 1_000, now: undefined, warmCacheWindowMs: 5 * MINUTE }))
      .toEqual({ kind: "no-activity" });
    expect(evaluatePreSleepWarmWindow({ lastActivityAt: 1_000, now: 2_000, warmCacheWindowMs: 0 }))
      .toEqual({ kind: "no-activity" });
  });

  // Shrunk MBT counterexample (seed 1121636016): a duplicate compaction-observed during our own
  // running compaction turn must preserve compaction-turn suppression against out-of-band wait-registered.
  it("keeps our own compaction turn suppressed against wait-registered even after a duplicate compaction-observed", () => {
    const idleCtx: AutoCompactionContext = { turnRunning: false, canSteer: false, canStart: "yes" };
    const compactRunningCtx: AutoCompactionContext = { turnRunning: true, turnId: "c-1", canSteer: false, canStart: "yes" };
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill", usedTokens: 415_000, threshold, context: idleCtx,
    });
    expect(step.command?.kind).toBe("start-compact");
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 20_000, threshold, context: idleCtx });
    step = stepAutoCompaction(step.state, { kind: "turn-started", turnId: "c-1" });
    step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", turnId: "c-1", context: compactRunningCtx });
    expect(step.state.phase).toBe("armed");
    // Duplicate compaction-observed both with explicit turnId and with omitted turnId must preserve suppression.
    step = stepAutoCompaction(step.state, {
      kind: "compaction-observed",
      context: { turnRunning: true, canSteer: false, canStart: "yes" },
    });
    expect(step.state.ignoreTurnEndId).toBe("c-1");
    expect(step.state.ignoreTurnEndCompactionTurn).toBe(true);
    step = stepAutoCompaction(step.state, { kind: "compaction-observed", context: compactRunningCtx });
    step = stepAutoCompaction(step.state, {
      kind: "wait-registered",
      preSleepTriggerTokens: preSleepTrigger,
      now: 10_000,
      warmCacheWindowMs: 5 * 60_000,
      context: compactRunningCtx,
    });
    expect(step.state.preSleepPending).toBeUndefined();
    step = stepAutoCompaction(step.state, {
      kind: "turn-ended", turnId: "c-1", outcome: "completed", now: 10_000, context: idleCtx,
    });
    expect(step.command).toBeUndefined();
    expect(step.state.lastActivityAt).toBeUndefined();
  });

  // Shrunk MBT counterexample (seed -402438562): a high fill emitted during our own already-settled
  // compaction turn must neither dispatch a second compaction into it nor clear its turn-end suppression.
  it("does not dispatch into or clear turn-end suppression on our own running compaction turn after a high fill", () => {
    const idleCtx: AutoCompactionContext = { turnRunning: false, canSteer: false, canStart: "yes" };
    const compactRunningCtx: AutoCompactionContext = { turnRunning: true, turnId: "c-1", canSteer: false, canStart: "yes" };
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, {
      kind: "fill", usedTokens: 415_000, threshold, context: idleCtx,
    });
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 20_000, threshold, context: idleCtx });
    step = stepAutoCompaction(step.state, { kind: "turn-started", turnId: "c-1" });
    step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", turnId: "c-1", context: compactRunningCtx });
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 415_000, threshold, context: compactRunningCtx });
    expect(step.command).toBeUndefined();
    expect(step.state.phase).toBe("armed");
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 20_000, threshold, context: compactRunningCtx });
    step = stepAutoCompaction(step.state, {
      kind: "turn-ended", turnId: "c-1", outcome: "completed", now: 10_000, context: idleCtx,
    });
    expect(step.command).toBeUndefined();
    expect(step.state.lastActivityAt).toBeUndefined();
  });

  // Shrunk MBT counterexample (seed 2129446331): on a deferred-fill provider, a fill arriving
  // during `starting` or `compacting` (e.g. summarization usage slightly below dispatchedAtTokens)
  // must not settle compaction early or leave stale pre-compaction lastFill after turn-ended.
  it("ignores deferred-fill summarization fills during starting and compacting so lastFill stays cleared on completion", () => {
    const agyIdle: AutoCompactionContext = { turnRunning: false, canSteer: false, canStart: "yes", reportsFillOnNextTurn: true };
    const agyRunning: AutoCompactionContext = { turnRunning: true, turnId: "c-1", canSteer: false, canStart: "yes", reportsFillOnNextTurn: true };
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, { kind: "turn-started", turnId: "u-1" });
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 180_000, threshold, context: { ...agyRunning, turnId: "u-1" } });
    step = stepAutoCompaction(step.state, { kind: "wait-registered", preSleepTriggerTokens: preSleepTrigger, context: { ...agyRunning, turnId: "u-1" } });
    step = stepAutoCompaction(step.state, { kind: "turn-ended", turnId: "u-1", outcome: "completed", now: 10_000, context: agyIdle });
    expect(step.command).toEqual({ kind: "start-compact", usedTokens: 180_000, triggerTokens: preSleepTrigger, reason: "pre-sleep" });
    // Summarization call usage slightly below 180,000 during starting and compacting must not settle early.
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 179_000, threshold, context: agyIdle });
    expect(step.state.evidence).toBeUndefined();
    step = stepAutoCompaction(step.state, { kind: "turn-started", turnId: "c-1" });
    step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", turnId: "c-1", context: agyRunning });
    expect(step.state.phase).toBe("compacting");
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 178_000, threshold, context: agyRunning });
    expect(step.state.phase).toBe("compacting");
    step = stepAutoCompaction(step.state, { kind: "turn-ended", turnId: "c-1", outcome: "completed", now: 12_000, context: agyIdle });
    expect(step.state.phase).toBe("armed");
    expect(step.state.lastFill).toBeUndefined();
    expect(step.state.lastActivityAt).toBeUndefined();
  });

  // Shrunk MBT counterexample (seed 1708183519): compaction-observed + fill during starting
  // on a deferred-fill provider must still leave lastFill cleared when dispatch-accepted settles.
  it("clears lastFill when compaction-observed and a trailing fill precede dispatch-accepted on a deferred-fill provider", () => {
    const agyIdle: AutoCompactionContext = { turnRunning: false, canSteer: false, canStart: "yes", reportsFillOnNextTurn: true };
    const agyRunning: AutoCompactionContext = { turnRunning: true, turnId: "c-1", canSteer: false, canStart: "yes", reportsFillOnNextTurn: true };
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, { kind: "fill", usedTokens: 415_000, threshold, context: agyIdle });
    expect(step.command?.kind).toBe("start-compact");
    step = stepAutoCompaction(step.state, { kind: "compaction-observed", context: agyIdle });
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 180_000, threshold, context: agyIdle });
    step = stepAutoCompaction(step.state, { kind: "turn-started", turnId: "c-1" });
    step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", turnId: "c-1", context: agyRunning });
    expect(step.state.phase).toBe("armed");
    expect(step.state.lastFill).toBeUndefined();
    step = stepAutoCompaction(step.state, { kind: "turn-ended", turnId: "c-1", outcome: "completed", now: 12_000, context: agyIdle });
    expect(step.state.lastFill).toBeUndefined();
    expect(step.state.lastActivityAt).toBeUndefined();
  });

  // Shrunk MBT counterexample (seed 2121416): preSleepPending armed during a running turn must
  // survive a brief excursion into `due` and back to `armed` before turn end.
  it("preserves preSleepPending when a running turn briefly enters due and then dips below threshold", () => {
    const runningCtx: AutoCompactionContext = { turnRunning: true, turnId: "u-1", canSteer: false, canStart: "yes" };
    const idleCtx: AutoCompactionContext = { turnRunning: false, canSteer: false, canStart: "yes" };
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, { kind: "turn-started", turnId: "u-1" });
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 20_000, threshold, context: runningCtx });
    step = stepAutoCompaction(step.state, { kind: "wait-registered", preSleepTriggerTokens: preSleepTrigger, context: runningCtx });
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 415_000, threshold, context: runningCtx });
    expect(step.state.phase).toBe("due");
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 408_000, threshold, context: runningCtx });
    expect(step.state.phase).toBe("armed");
    expect(step.state.preSleepPending).toBe(true);
    step = stepAutoCompaction(step.state, { kind: "turn-ended", turnId: "u-1", outcome: "completed", now: 10_000, context: idleCtx });
    expect(step.command).toEqual({ kind: "start-compact", usedTokens: 408_000, triggerTokens: preSleepTrigger, reason: "pre-sleep" });
  });

  // Running-turn wait-registered while verifying a prior deferred-fill compaction must still
  // fire pre-sleep if the turn's fresh fill confirms shrink yet exceeds preSleepTriggerTokens.
  it("keeps running-turn wait-registered across verifying -> armed while ignoring idle waits in verifying", () => {
    const agyIdle: AutoCompactionContext = { turnRunning: false, canSteer: false, canStart: "yes", reportsFillOnNextTurn: true };
    const agyRunning: AutoCompactionContext = { turnRunning: true, turnId: "c-1", canSteer: false, canStart: "yes", reportsFillOnNextTurn: true };
    let step = stepAutoCompaction(INITIAL_AUTO_COMPACTION_STATE, { kind: "fill", usedTokens: 415_000, threshold, context: agyIdle });
    step = stepAutoCompaction(step.state, { kind: "turn-started", turnId: "c-1" });
    step = stepAutoCompaction(step.state, { kind: "dispatch-accepted", turnId: "c-1", context: agyRunning });
    step = stepAutoCompaction(step.state, { kind: "turn-ended", turnId: "c-1", outcome: "completed", now: 10_000, context: agyIdle });
    expect(step.state.phase).toBe("verifying");
    // Late trailing idle fill and idle wait in verifying must neither pollute lastFill nor compact.
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 420_000, threshold, context: agyIdle });
    expect(step.state.phase).toBe("verifying");
    expect(step.state.lastFill).toBeUndefined();
    step = stepAutoCompaction(step.state, { kind: "wait-registered", preSleepTriggerTokens: preSleepTrigger, now: 10_500, warmCacheWindowMs: 5 * 60_000, context: agyIdle });
    expect(step.command).toBeUndefined();
    // Next user turn registers a wait before its first fill, then reports 195,000 (< 409,600, >= 150,000).
    step = stepAutoCompaction(step.state, { kind: "turn-started", turnId: "u-2" });
    step = stepAutoCompaction(step.state, { kind: "wait-registered", preSleepTriggerTokens: preSleepTrigger, context: { ...agyRunning, turnId: "u-2" } });
    expect(step.state.preSleepPending).toBe(true);
    step = stepAutoCompaction(step.state, { kind: "fill", usedTokens: 195_000, threshold, context: { ...agyRunning, turnId: "u-2" } });
    expect(step.state.phase).toBe("armed");
    expect(step.state.preSleepPending).toBe(true);
    step = stepAutoCompaction(step.state, { kind: "turn-ended", turnId: "u-2", outcome: "completed", now: 20_000, context: agyIdle });
    expect(step.command).toEqual({ kind: "start-compact", usedTokens: 195_000, triggerTokens: preSleepTrigger, reason: "pre-sleep" });
  });

  type UnifiedOp =
    | { kind: "fill"; used: number }
    | { kind: "start-turn" }
    | { kind: "end-turn"; outcome: "completed" | "failed" | "cancelled"; omitTurnId?: boolean }
    | { kind: "advance-clock"; ms: number }
    | { kind: "idle-tick" }
    | { kind: "wait-registered" }
    | { kind: "provider-compaction"; omitTurnId?: boolean }
    | { kind: "compaction-summary"; omitTurnId?: boolean }
    | { kind: "accept" }
    | { kind: "refuse" }
    | { kind: "defer" }
    | { kind: "settle-timeout" }
    | { kind: "reset" }
    | { kind: "set-rule-enabled"; enabled: boolean }
    | { kind: "set-start"; canStart: AutoCompactionContext["canStart"] };

  const unifiedOpArb: fc.Arbitrary<UnifiedOp> = fc.oneof(
    {
      weight: 6,
      arbitrary: fc.constantFrom(20_000, 100_000, 150_000, 179_000, 180_000, 360_000, 408_000, 415_000)
        .map((used) => ({ kind: "fill" as const, used })),
    },
    { weight: 4, arbitrary: fc.constant({ kind: "start-turn" as const }) },
    {
      weight: 4,
      arbitrary: fc.record({
        kind: fc.constant("end-turn" as const),
        outcome: fc.constantFrom<"completed" | "failed" | "cancelled">("completed", "completed", "failed", "cancelled"),
        omitTurnId: fc.boolean(),
      }),
    },
    { weight: 4, arbitrary: fc.constantFrom(-30_000, 10_000, 180_000, 120_000, 300_000, 2_600_000).map((ms) => ({ kind: "advance-clock" as const, ms })) },
    { weight: 3, arbitrary: fc.constant({ kind: "idle-tick" as const }) },
    { weight: 5, arbitrary: fc.constant({ kind: "wait-registered" as const }) },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant("provider-compaction" as const),
        omitTurnId: fc.boolean(),
      }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constant("compaction-summary" as const),
        omitTurnId: fc.boolean(),
      }),
    },
    { weight: 5, arbitrary: fc.constant({ kind: "accept" as const }) },
    { weight: 2, arbitrary: fc.constant({ kind: "refuse" as const }) },
    { weight: 2, arbitrary: fc.constant({ kind: "defer" as const }) },
    { weight: 2, arbitrary: fc.constant({ kind: "settle-timeout" as const }) },
    { weight: 1, arbitrary: fc.constant({ kind: "reset" as const }) },
    { weight: 1, arbitrary: fc.boolean().map((enabled) => ({ kind: "set-rule-enabled" as const, enabled })) },
    {
      weight: 1,
      arbitrary: fc.constantFrom<AutoCompactionContext["canStart"]>("yes", "blocked", "unsupported")
        .map((canStart) => ({ kind: "set-start" as const, canStart })),
    },
  );

  it("enforces stale-fill, warm-window, single-request, and no-stuck-phase invariants across unified multi-turn sequences", () => {
    const MINUTE = 60_000;
    const warmWindowMs = 5 * MINUTE;
    const policy: IdleCompactionPolicy = {
      cacheTtlMs: warmWindowMs,
      leadMs: 2 * MINUTE,
      minTokens: 150_000,
    };
    const runs = Number(process.env.MBT_RUNS ?? 100);
    fc.assert(fc.property(
      fc.boolean(),
      fc.boolean(),
      fc.constantFrom<"steer" | "wait">("steer", "wait"),
      fc.array(unifiedOpArb, { minLength: 15, maxLength: 60, size: "max" }),
      (reportsFillOnNextTurn, canSteer, duringTurn, ops) => {
        let state = INITIAL_AUTO_COMPACTION_STATE;
        let now = 1_000_000;
        let turnRunning = false;
        let turnId: string | undefined;
        let nextTurn = 1;
        let canStart: AutoCompactionContext["canStart"] = "yes";
        let ruleEnabled = true;
        let open: (AutoCompactionCommand & { kind: "steer-compact" | "start-compact" }) | undefined;
        let awaitingFreshFill = false;
        let continuedPostCompactionInTurn = false;
        let userTurnRegisteredWait = false;
        let userTurnStartedInVerifyingOrArmed = false;

        const ctx = (omitTurnId = false): AutoCompactionContext => ({
          turnRunning,
          ...(!omitTurnId && turnId ? { turnId } : {}),
          canSteer,
          canStart,
          ...(reportsFillOnNextTurn ? { reportsFillOnNextTurn: true } : {}),
        });

        const feed = (input: AutoCompactionInput) => {
          const before = state;
          const inCompactionTurn = turnRunning && turnId?.startsWith("c-") === true;
          const step = stepAutoCompaction(state, input);
          state = step.state;
          const settledMidTurnPostCompaction =
            input.kind === "fill"
            && reportsFillOnNextTurn
            && before.phase === "compacting"
            && !before.turnEnded
            && state.phase !== "compacting";
          if (settledMidTurnPostCompaction) {
            continuedPostCompactionInTurn = true;
            awaitingFreshFill = false;
          } else if (
            input.kind === "fill"
            && !(reportsFillOnNextTurn && (
              (inCompactionTurn && !continuedPostCompactionInTurn)
              || before.phase === "starting"
              || before.phase === "compacting"
            ))
          ) {
            awaitingFreshFill = false;
          }

          if (
            input.kind === "fill"
            && reportsFillOnNextTurn
            && before.phase === "compacting"
            && !before.turnEnded
            && (
              before.sawCompactionSummary
              || (before.via === "steer" && input.threshold !== undefined && input.usedTokens < input.threshold.triggerTokens)
            )
          ) {
            expect(state.phase, "deferred-fill compaction must exit compacting on post-compaction fill mid-turn").not.toBe("compacting");
          }

          if (step.command?.kind === "steer-compact" || step.command?.kind === "start-compact") {
            expect(open, "never two open compaction requests at once").toBeUndefined();
            expect(awaitingFreshFill, `compaction fired without fresh fill after prior compaction (input=${input.kind})`).toBe(false);
            open = step.command;
            // Starting or steering a compaction supersedes any earlier pre-sleep wait in this turn.
            userTurnRegisteredWait = false;
          }

          if (input.kind === "wait-registered" && step.command?.kind === "start-compact") {
            expect(turnRunning).toBe(false);
            expect(step.command.reason).toBe("pre-sleep");
            expect(before.lastActivityAt).toBeDefined();
            expect(now).toBeGreaterThanOrEqual(before.lastActivityAt!);
            expect(now - before.lastActivityAt!).toBeLessThan(warmWindowMs);
            expect(before.lastFill ?? 0).toBeGreaterThanOrEqual(preSleepTrigger);
            expect(canStart).toBe("yes");
          }

          if (input.kind === "idle-tick" && step.command?.kind === "start-compact") {
            expect(turnRunning).toBe(false);
            expect(step.command.reason).toBe("idle-cache-expiry");
            expect(before.lastActivityAt).toBeDefined();
            const elapsed = now - before.lastActivityAt!;
            expect(elapsed).toBeGreaterThanOrEqual(policy.cacheTtlMs - policy.leadMs);
            expect(elapsed).toBeLessThan(policy.cacheTtlMs);
            expect(before.lastFill ?? 0).toBeGreaterThanOrEqual(policy.minTokens);
            expect(canStart).toBe("yes");
          }

          // Track when a compaction completed without a fresh post-compaction fill.
          if (input.kind === "compaction-observed") {
            awaitingFreshFill = true;
            userTurnRegisteredWait = false;
          } else if (
            input.kind === "turn-ended"
            && input.outcome === "completed"
            && before.phase === "compacting"
            && reportsFillOnNextTurn
            && (input.turnId === undefined || before.turnId === undefined || input.turnId === before.turnId)
          ) {
            awaitingFreshFill = true;
          } else if (
            input.kind === "settle-timeout"
            && before.phase === "compacting"
            && before.turnEnded
            && (before.reason === "idle-cache-expiry" || before.reason === "pre-sleep")
          ) {
            awaitingFreshFill = true;
          } else if (input.kind === "reset") {
            awaitingFreshFill = false;
            continuedPostCompactionInTurn = false;
            open = undefined;
            userTurnRegisteredWait = false;
            userTurnStartedInVerifyingOrArmed = false;
          }

          return step;
        };

        for (const op of ops) {
          switch (op.kind) {
            case "fill":
              if (!ruleEnabled) userTurnRegisteredWait = false;
              feed({
                kind: "fill",
                usedTokens: op.used,
                ...(ruleEnabled ? { threshold: { ...threshold, duringTurn, preSleepTriggerTokens: preSleepTrigger } } : {}),
                context: ctx(),
              });
              break;
            case "start-turn":
              if (!turnRunning && !open) {
                continuedPostCompactionInTurn = false;
                userTurnRegisteredWait = false;
                userTurnStartedInVerifyingOrArmed = state.phase === "armed" || state.phase === "verifying";
                turnRunning = true;
                turnId = `u-${nextTurn++}`;
                feed({ kind: "turn-started", turnId });
              }
              break;
            case "end-turn":
              if (turnRunning) {
                const ended = turnId;
                const wasCompactionTurn = ended?.startsWith("c-") === true;
                const beforeEnd = state;
                turnRunning = false;
                turnId = undefined;
                const step = feed({
                  kind: "turn-ended",
                  ...(!op.omitTurnId && ended ? { turnId: ended } : {}),
                  outcome: op.outcome,
                  now,
                  context: ctx(),
                });
                if (wasCompactionTurn && !continuedPostCompactionInTurn) {
                  expect(state.lastActivityAt, "compaction turn end must never arm lastActivityAt").toBeUndefined();
                  if (reportsFillOnNextTurn && op.outcome === "completed") {
                    awaitingFreshFill = true;
                    expect(state.lastFill, "deferred-fill compaction turn end must not leave stale pre-compaction lastFill").toBeUndefined();
                  }
                } else if (
                  !wasCompactionTurn
                  && op.outcome === "completed"
                  && ruleEnabled
                  && userTurnStartedInVerifyingOrArmed
                  && userTurnRegisteredWait
                  && beforeEnd.phase === "armed"
                  && beforeEnd.ignoreTurnEndId === undefined
                  && beforeEnd.lastFill !== undefined
                  && beforeEnd.lastFill >= preSleepTrigger
                  && canStart === "yes"
                ) {
                  expect(step.command, "running-turn wait-registered must fire pre-sleep on clean turn end").toEqual({
                    kind: "start-compact",
                    usedTokens: beforeEnd.lastFill,
                    triggerTokens: preSleepTrigger,
                    reason: "pre-sleep",
                  });
                }
                userTurnRegisteredWait = false;
                userTurnStartedInVerifyingOrArmed = false;
                continuedPostCompactionInTurn = false;
              }
              break;
            case "advance-clock":
              now = Math.max(0, now + op.ms);
              break;
            case "idle-tick":
              feed({ kind: "idle-tick", now, policy, context: ctx() });
              break;
            case "wait-registered":
              if (turnRunning && !turnId?.startsWith("c-") && (state.phase === "armed" || state.phase === "verifying")) {
                userTurnRegisteredWait = true;
              }
              feed({
                kind: "wait-registered",
                preSleepTriggerTokens: preSleepTrigger,
                now,
                warmCacheWindowMs: warmWindowMs,
                context: ctx(),
              });
              break;
            case "provider-compaction":
              feed({ kind: "compaction-observed", context: ctx(op.omitTurnId) });
              break;
            case "compaction-summary":
              if (reportsFillOnNextTurn && turnRunning) {
                feed({
                  kind: "compaction-summary-observed",
                  ...(!op.omitTurnId && turnId ? { turnId } : {}),
                });
              }
              break;
            case "accept": {
              if (!open) break;
              const req = open;
              open = undefined;
              if (req.kind === "start-compact") {
                if (turnRunning) {
                  feed({ kind: "dispatch-refused", context: ctx() });
                } else {
                  turnRunning = true;
                  turnId = `c-${nextTurn++}`;
                  feed({ kind: "turn-started", turnId });
                  feed({ kind: "dispatch-accepted", turnId, context: ctx() });
                }
              } else if (turnRunning && turnId === req.turnId) {
                feed({ kind: "dispatch-accepted", context: ctx() });
              } else {
                feed({ kind: "dispatch-refused", context: ctx() });
              }
              break;
            }
            case "refuse":
              if (!open) break;
              open = undefined;
              feed({ kind: "dispatch-refused", context: ctx() });
              break;
            case "defer":
              if (!open) break;
              open = undefined;
              feed({ kind: "dispatch-deferred" });
              break;
            case "settle-timeout":
              feed({ kind: "settle-timeout", context: ctx() });
              break;
            case "reset":
              // Models app restart / state reset when idle (no in-flight turn or request).
              if (turnRunning || open) break;
              feed({ kind: "reset" });
              break;
            case "set-rule-enabled":
              ruleEnabled = op.enabled;
              break;
            case "set-start":
              canStart = op.canStart;
              break;
          }
        }

        // Liveness check: draining any open requests (up to max refusals), running turn,
        // settle timeout, and a fresh low-fill turn must ALWAYS return the thread cleanly to `armed`.
        const drainOpen = () => {
          for (let attempt = 0; attempt < AUTO_COMPACTION_MAX_REFUSALS + 1 && open; attempt += 1) {
            open = undefined;
            feed({ kind: "dispatch-refused", context: ctx() });
          }
          expect(open, "open requests must drain within max refusals").toBeUndefined();
        };
        drainOpen();
        if (turnRunning) {
          const ended = turnId;
          turnRunning = false;
          turnId = undefined;
          feed({ kind: "turn-ended", ...(ended ? { turnId: ended } : {}), outcome: "completed", now, context: ctx() });
        }
        drainOpen();
        feed({ kind: "settle-timeout", context: ctx() });
        drainOpen();
        turnRunning = true;
        turnId = `u-${nextTurn}`;
        feed({ kind: "turn-started", turnId });
        feed({
          kind: "fill",
          usedTokens: 20_000,
          threshold: { ...threshold, duringTurn, preSleepTriggerTokens: preSleepTrigger },
          context: ctx(),
        });
        expect(state.phase, "thread must never get stuck in a non-armed phase after draining + low fill").toBe("armed");
      },
    ), { numRuns: runs });
  });
});
