import "@testing-library/jest-dom/vitest";
import { act, cleanup, render } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ManagedRuntimeId,
  ManagedRuntimeInstallPhase,
  ManagedRuntimeProgress,
} from "../../../../../shared/managed-runtime-progress";
import { useManagedRuntimeProgress } from "../ManagedRuntimeProgress";
import { MANAGED_RUNTIME_READY_LINGER_MS } from "../managed-runtime-progress-copy";

// A model of what one surface's download card shows, driven by event streams
// main can produce: installs (checking, then nothing new or a download that
// ends ready or failed at any step), other runtimes' installs interleaved,
// redelivered events, a late initial snapshot, the operator's click, and the
// install's reply arriving before or after its last event.
//
// The promise, as oracles over `useManagedRuntimeProgress`:
//   O1  A check nobody here started never shows (its strip would pop in and
//       out, moving the page twice).
//   O2  From the click to the install's last event the card never leaves,
//       and its phase never goes backwards.
//   O3  The install's own ready or failed shows when it arrives.
//   O4  A click never shows an earlier attempt's ready or failed.
//   O5  With no new event, the hook hands back the same object, so a memo
//       on it holds (a fresh object per render looped the notice host).

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const OWN: ManagedRuntimeId = "antigravity";
const PHASE_ORDER = ["checking", "downloading", "verifying", "unpacking", "activating", "ready"] as const;
const INSTALL_STEPS: ManagedRuntimeInstallPhase[] = ["downloading", "verifying", "unpacking", "activating"];

type Run = {
  /** The operator clicked Install here; otherwise a background check. */
  clicked: boolean;
  /** How the run ends: nothing new, ready, or failed after `failAt` steps. */
  ending: "idle" | "ready" | "failed";
  failAt: number;
  byteReports: number;
  /** The install's reply lands before its last event reaches the window. */
  replyFirst: boolean;
  /** main redelivers each event (a second listener path, a reconnect). */
  duplicate: boolean;
  /** Another runtime reports between this run's events. */
  otherRuntime: boolean;
  /** Clock time between events. */
  gapMs: number;
};

const runArb: fc.Arbitrary<Run> = fc.record({
  clicked: fc.boolean(),
  ending: fc.constantFrom("idle" as const, "ready" as const, "failed" as const),
  failAt: fc.integer({ min: 0, max: 4 }),
  byteReports: fc.integer({ min: 1, max: 3 }),
  replyFirst: fc.boolean(),
  duplicate: fc.boolean(),
  otherRuntime: fc.boolean(),
  gapMs: fc.constantFrom(0, 5, 250, MANAGED_RUNTIME_READY_LINGER_MS + 1),
});

type Scenario = {
  /** What `readManagedRuntimeProgress` held at mount (a settled strip from
   *  an earlier attempt, or nothing), and whether it answers only after the
   *  first event. A snapshot mid-install is left out: main holds only the
   *  latest event, so one would be the same install the runs below replay,
   *  and main refuses or joins a second install while it runs. */
  snapshot: "none" | "ready" | "failed";
  snapshotLate: boolean;
  runs: Run[];
};

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  snapshot: fc.constantFrom("none" as const, "ready" as const, "failed" as const),
  snapshotLate: fc.boolean(),
  runs: fc.array(runArb, { minLength: 1, maxLength: 4, size: "max" }),
});

type Step =
  | { kind: "event"; event: Omit<ManagedRuntimeProgress, "updatedAt">; last: boolean; ownRun: number | undefined }
  | { kind: "click"; run: number }
  | { kind: "reply"; run: number }
  | { kind: "wait"; ms: number }
  | { kind: "snapshot" };

/** Turn one run into what the window receives, in order. */
function runSteps(run: Run, index: number): Step[] {
  const events: Omit<ManagedRuntimeProgress, "updatedAt">[] = [{ runtime: OWN, phase: "checking" }];
  if (run.ending === "idle") {
    events.push({ runtime: OWN, phase: "idle" });
  } else {
    const steps = run.ending === "failed" ? INSTALL_STEPS.slice(0, run.failAt) : INSTALL_STEPS;
    for (const phase of steps) {
      if (phase === "downloading") {
        for (let report = 0; report < run.byteReports; report += 1) {
          events.push({ runtime: OWN, phase, tag: "1.5.19", receivedBytes: report * 1024 });
        }
      } else {
        events.push({ runtime: OWN, phase, tag: "1.5.19" });
      }
    }
    events.push(run.ending === "ready"
      ? { runtime: OWN, phase: "ready", tag: "1.5.19" }
      : { runtime: OWN, phase: "failed", error: "boom", failedPhase: run.failAt === 0 ? "checking" : INSTALL_STEPS[run.failAt - 1] });
  }
  const steps: Step[] = [];
  if (run.clicked) steps.push({ kind: "click", run: index });
  events.forEach((event, at) => {
    const last = at === events.length - 1;
    if (last && run.clicked && run.replyFirst) steps.push({ kind: "reply", run: index });
    steps.push({ kind: "event", event, last, ownRun: index });
    if (run.duplicate) steps.push({ kind: "event", event, last, ownRun: index });
    if (run.otherRuntime) {
      steps.push({ kind: "event", event: { ...event, runtime: "grok" }, last: false, ownRun: undefined });
    }
    if (run.gapMs > 0) steps.push({ kind: "wait", ms: run.gapMs });
  });
  if (run.clicked && !run.replyFirst) steps.push({ kind: "reply", run: index });
  return steps;
}

async function replay(scenario: Scenario): Promise<void> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(1_000_000);
  let emit: (event: ManagedRuntimeProgress) => void = () => undefined;
  let answerSnapshot: (entries: ManagedRuntimeProgress[]) => void = () => undefined;
  const api = {
    onManagedRuntimeProgress: (callback: (event: ManagedRuntimeProgress) => void) => {
      emit = callback;
      return () => undefined;
    },
    readManagedRuntimeProgress: () => new Promise<ManagedRuntimeProgress[]>((resolve) => {
      answerSnapshot = resolve;
    }),
  };
  const outputs: Array<ManagedRuntimeProgress | undefined> = [];
  function Probe(props: { installing: boolean; tick: number }) {
    outputs.push(useManagedRuntimeProgress(api, OWN, { installing: props.installing }));
    return <p data-tick={props.tick} />;
  }
  let installing = false;
  let tick = 0;
  const { rerender } = render(<Probe installing={false} tick={tick} />);
  const current = () => outputs.at(-1);
  const snapshotEntries: ManagedRuntimeProgress[] = scenario.snapshot === "none"
    ? []
    : [{
        runtime: OWN,
        phase: scenario.snapshot,
        tag: "1.5.18",
        ...(scenario.snapshot === "failed" ? { error: "old", failedPhase: "verifying" as const } : {}),
        updatedAt: Date.now() - 1,
      }];
  const answer = async () => {
    await act(async () => {
      answerSnapshot(snapshotEntries);
    });
  };
  if (!scenario.snapshotLate) await answer();

  const steps = scenario.runs.flatMap(runSteps);
  if (scenario.snapshotLate) {
    const firstEvent = steps.findIndex((step) => step.kind === "event");
    steps.splice(firstEvent + 1, 0, { kind: "snapshot" });
  }

  // Which run the operator is watching, from click to its last event.
  let watching: { run: number; best: number; ended: boolean } | undefined;
  const label = (at: number, step: Step) => `${at}:${JSON.stringify(step)}`;

  for (const [at, step] of steps.entries()) {
    if (step.kind === "click") {
      installing = true;
      vi.advanceTimersByTime(1);
      rerender(<Probe installing tick={++tick} />);
      watching = { run: step.run, best: 0, ended: false };
      // O4: the click shows this attempt's checking, never an older settled strip.
      expect(current()?.phase, `O4 ${label(at, step)}`).toBe("checking");
    } else if (step.kind === "reply") {
      installing = false;
      rerender(<Probe installing={false} tick={++tick} />);
    } else if (step.kind === "wait") {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(step.ms);
      });
    } else if (step.kind === "snapshot") {
      await answer();
    } else {
      act(() => emit({ ...step.event, updatedAt: Date.now() }));
      const own = step.event.runtime === OWN && step.ownRun !== undefined;
      if (own && watching && watching.run === step.ownRun && step.last) watching.ended = true;
      // O3: this install's own terminal state shows when it arrives.
      if (own && watching?.run === step.ownRun && (step.event.phase === "ready" || step.event.phase === "failed")) {
        expect(current()?.phase, `O3 ${label(at, step)}`).toBe(step.event.phase);
      }
    }

    const shown = current();
    // O1: a check this surface did not start never shows.
    if (!installing) {
      expect(shown?.phase, `O1 ${label(at, step)}`).not.toBe("checking");
    }
    // O2: from the click to the run's last event, the card stays and never
    // goes backwards.
    if (watching && !watching.ended && installing) {
      expect(shown, `O2 present ${label(at, step)}`).toBeDefined();
      const rank = shown?.phase === "failed" ? 99 : PHASE_ORDER.indexOf(shown?.phase as (typeof PHASE_ORDER)[number]);
      expect(rank, `O2 order ${label(at, step)} (${shown?.phase})`).toBeGreaterThanOrEqual(watching.best);
      watching.best = Math.max(watching.best, rank);
    }
    if (watching?.ended && !installing) watching = undefined;

    // O5: a render with no new event hands back the same object.
    const before = current();
    rerender(<Probe installing={installing} tick={++tick} />);
    expect(current(), `O5 ${label(at, step)}`).toBe(before);
  }
  cleanup();
  vi.useRealTimers();
}

/** A run with main's plainest behaviour; each pinned case overrides one field. */
function run(patch: Partial<Run>): Run {
  return {
    clicked: false,
    ending: "idle",
    failAt: 0,
    byteReports: 1,
    replyFirst: false,
    duplicate: false,
    otherRuntime: false,
    gapMs: 0,
    ...patch,
  };
}

describe("useManagedRuntimeProgress model", () => {
  // Shrunk counterexamples, each caught by the oracle named in its title on
  // the broken variant noted beside it.

  // main's hook (no `installing`): a background check's strip popped in and out.
  it("O1: shows nothing for a background check that finds nothing", () =>
    replay({ snapshot: "none", snapshotLate: false, runs: [run({})] }));

  // A fresh synthetic object per render: the notice host looped on it.
  it("O5: hands back one object for a click with no event yet", () =>
    replay({ snapshot: "none", snapshotLate: false, runs: [run({ clicked: true })] }));

  // Without the earlier-attempt test: the click showed the last install's ready.
  it("O4: shows checking, not the previous install's ready, at the click", () =>
    replay({
      snapshot: "none",
      snapshotLate: false,
      runs: [run({ ending: "ready" }), run({ clicked: true })],
    }));

  it("keeps the card present and forward from the click, and quiet for checks nobody asked for", async () => {
    // A mounted React tree, so CI keeps 5 runs (the property-test budget).
    // To search, raise it locally: 2,000 runs passed on the fix, and 200
    // found each pinned case above on its broken variant.
    await fc.assert(fc.asyncProperty(scenarioArb, replay), { numRuns: 5 });
  });

  it("skips local progress subscriptions and returns undefined in a federation viewer window", async () => {
    const win = window as typeof window & {
      __pwragentFederationTarget?: { scope: "remote"; instanceId: string };
    };
    win.__pwragentFederationTarget = { scope: "remote", instanceId: "pwr_m4_mini" };
    try {
      const onManagedRuntimeProgress = vi.fn(() => () => undefined);
      const readManagedRuntimeProgress = vi.fn(async (): Promise<ManagedRuntimeProgress[]> => [
        { runtime: "grok", phase: "downloading", tag: "1.0.104", updatedAt: Date.now() },
      ]);
      const outputs: Array<ManagedRuntimeProgress | undefined> = [];
      function Probe() {
        outputs.push(
          useManagedRuntimeProgress(
            { onManagedRuntimeProgress, readManagedRuntimeProgress },
            "grok",
            { installing: true },
          ),
        );
        return null;
      }
      render(<Probe />);
      await act(async () => {});
      expect(onManagedRuntimeProgress).not.toHaveBeenCalled();
      expect(readManagedRuntimeProgress).not.toHaveBeenCalled();
      expect(outputs.at(-1)).toBeUndefined();
    } finally {
      delete win.__pwragentFederationTarget;
    }
  });
});
