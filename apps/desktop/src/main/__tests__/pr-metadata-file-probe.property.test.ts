import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PR_METADATA_PRIORITY,
  runPrMetadataFileProbe,
  runPrMetadataProcess,
} from "../pr-status/pr-metadata-process";

describe("runPrMetadataFileProbe progress-aware stall watchdog", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Counterexample for Windows CI flake (#5114): 4 concurrent multi-step
  // probes (3 active + 1 queued) each making steady progress (20 steps x 75ms
  // = 1,500ms total, strictly exceeding both POSIX 500ms and Windows 1,000ms
  // default inactivity timeouts) must all complete instead of aborting and
  // fast-failing the queued 4th probe.
  it("completes concurrent multi-step probes that make steady progress past a single-step timeout", async () => {
    vi.useFakeTimers();

    const runCompositeProbe = (id: number) =>
      runPrMetadataFileProbe(async (signal, heartbeat) => {
        for (let step = 0; step < 20; step++) {
          signal.throwIfAborted();
          await new Promise<void>((resolve) => setTimeout(resolve, 75));
          signal.throwIfAborted();
          heartbeat?.();
        }
        return `ok:${id}`;
      });

    const probes = Promise.all([0, 1, 2, 3].map(runCompositeProbe));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await probes).toEqual(["ok:0", "ok:1", "ok:2", "ok:3"]);
  });

  it("completes any steadily progressing probe within maxDurationMs while aborting stalled or runaway probes", async () => {
    vi.useFakeTimers();

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 4, max: 16 }),
        fc.integer({ min: 40, max: 120 }),
        async (steps, stepMs) => {
          const inactivityTimeoutMs = 200;
          const maxDurationMs = 2_500;
          const totalMs = steps * stepMs;
          const probe = runPrMetadataFileProbe(
            async (signal, heartbeat) => {
              for (let step = 0; step < steps; step++) {
                signal.throwIfAborted();
                await new Promise<void>((resolve) => setTimeout(resolve, stepMs));
                signal.throwIfAborted();
                heartbeat?.();
              }
              return totalMs;
            },
            undefined,
            { inactivityTimeoutMs, maxDurationMs },
          );
          await vi.advanceTimersByTimeAsync(totalMs + inactivityTimeoutMs + 50);
          expect(await probe).toBe(totalMs);
        },
      ),
      { numRuns: 20 },
    );
  });

  it("still aborts a genuinely stalled filesystem call after inactivityTimeoutMs and bounds runaway heartbeats at maxDurationMs", async () => {
    vi.useFakeTimers();

    let stalledSignalAborted = false;
    let releaseStalled!: () => void;
    const stalled = runPrMetadataFileProbe(
      async (signal) => {
        await new Promise<void>((resolve) => {
          releaseStalled = resolve;
          signal.addEventListener("abort", () => {
            stalledSignalAborted = true;
          }, { once: true });
        });
        return "never";
      },
      undefined,
      { inactivityTimeoutMs: 200, maxDurationMs: 2_000 },
    );

    await vi.advanceTimersByTimeAsync(250);
    expect(await stalled).toBeUndefined();
    expect(stalledSignalAborted).toBe(true);
    releaseStalled();
    await vi.advanceTimersByTimeAsync(0);

    let runawayAborted = false;
    const runaway = runPrMetadataFileProbe(
      async (signal, heartbeat) => {
        for (let step = 0; step < 50; step++) {
          if (signal.aborted) {
            runawayAborted = true;
            return "aborted";
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 100));
          heartbeat?.();
        }
        return "finished";
      },
      undefined,
      { inactivityTimeoutMs: 250, maxDurationMs: 600 },
    );

    await vi.advanceTimersByTimeAsync(700);
    expect(await runaway).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(runawayAborted).toBe(true);
  });

  // Pinned MBT counterexample: cancelling demand.signal while a probe is
  // running an uninterruptible step must reject the caller immediately (0ms)
  // rather than blocking for inactivityTimeoutMs, while still keeping stall
  // timers armed on abandoned hung workers so 3 cancelled stalled probes
  // cannot deadlock the pool.
  it("cancels in-flight probes immediately without deadlocking the pool when abandoned workers stall", async () => {
    vi.useFakeTimers();

    const controllers = [0, 1, 2].map(() => new AbortController());
    const reasons = [0, 1, 2].map((i) => new Error(`demand cancelled ${i}`));
    const releases: (() => void)[] = [];
    const settled = [false, false, false];
    const stalledProbes = controllers.map((controller, i) =>
      runPrMetadataFileProbe(
        async (_signal, heartbeat) => {
          // Simulates an uninterruptible libuv fs call plus a late heartbeat
          // after cancellation.
          await new Promise<void>((resolve) => {
            releases.push(resolve);
          });
          heartbeat();
          return `late:${i}`;
        },
        { signal: controller.signal },
        { inactivityTimeoutMs: 200, maxDurationMs: 5_000 },
      ).then(
        () => {
          settled[i] = true;
          return "resolved";
        },
        (error: unknown) => {
          settled[i] = true;
          return error;
        },
      ),
    );

    // Let all 3 probes enter their callbacks.
    await vi.advanceTimersByTimeAsync(10);
    expect(releases).toHaveLength(3);

    // Abort all 3 demands -> callers must reject immediately (0ms advance).
    controllers.forEach((controller, i) => controller.abort(reasons[i]));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toEqual([true, true, true]);
    expect(await Promise.all(stalledProbes)).toEqual(reasons);

    // A 4th background probe queued behind the 3 abandoned hung workers must
    // fast-fail with undefined once inactivityTimeoutMs elapses instead of
    // hanging forever.
    const fourth = runPrMetadataFileProbe(
      async () => "fourth",
      undefined,
      { inactivityTimeoutMs: 200, maxDurationMs: 5_000 },
    );
    await vi.advanceTimersByTimeAsync(250);
    expect(await fourth).toBeUndefined();

    // Once the 3 abandoned hung workers finally finish, all 3 slots recover.
    for (const release of releases) release();
    await vi.advanceTimersByTimeAsync(0);

    const recovered = Promise.all([0, 1, 2].map((i) =>
      runPrMetadataFileProbe(
        async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 20));
          return `recovered:${i}`;
        },
        undefined,
        { inactivityTimeoutMs: 200, maxDurationMs: 2_000 },
      ),
    ));
    await vi.advanceTimersByTimeAsync(100);
    expect(await recovered).toEqual(["recovered:0", "recovered:1", "recovered:2"]);
  });

  it("maintains concurrency, immediate cancellation, and slot recovery across interleaved probe sequences", async () => {
    vi.useFakeTimers();

    type Action =
      | { kind: "progressing"; steps: number; stepMs: number }
      | { kind: "stalled"; releaseAfterMs: number }
      | { kind: "runaway"; steps: number; stepMs: number }
      | { kind: "selected" }
      | { kind: "process"; durationMs: number }
      | { kind: "cancel"; targetIndex: number }
      | { kind: "advance"; ms: number };

    const actionArb: fc.Arbitrary<Action> = fc.oneof(
      fc.record({
        kind: fc.constant("progressing" as const),
        steps: fc.integer({ min: 1, max: 6 }),
        stepMs: fc.constantFrom(30, 80, 120),
      }),
      fc.record({
        kind: fc.constant("stalled" as const),
        releaseAfterMs: fc.constantFrom(300, 700, 1_200),
      }),
      fc.record({
        kind: fc.constant("runaway" as const),
        steps: fc.constant(15),
        stepMs: fc.constant(80),
      }),
      fc.constant({ kind: "selected" as const }),
      fc.record({
        kind: fc.constant("process" as const),
        durationMs: fc.constantFrom(50, 150),
      }),
      fc.record({
        kind: fc.constant("cancel" as const),
        targetIndex: fc.integer({ min: 0, max: 7 }),
      }),
      fc.record({
        kind: fc.constant("advance" as const),
        ms: fc.constantFrom(50, 100, 250, 500),
      }),
    );

    const inactivityTimeoutMs = 200;
    const maxDurationMs = 900;

    await fc.assert(
      fc.asyncProperty(
        fc.array(actionArb, { minLength: 4, maxLength: 18, size: "max" }),
        async (actions) => {
          let activeFileCallbacks = 0;
          let peakFileCallbacks = 0;
          const jobs: {
            kind: Action["kind"];
            controller: AbortController;
            cancelled: boolean;
            settled: boolean;
            promise: Promise<void>;
          }[] = [];

          for (const action of actions) {
            if (action.kind === "advance") {
              await vi.advanceTimersByTimeAsync(action.ms);
              continue;
            }
            if (action.kind === "cancel") {
              if (!jobs.length) continue;
              const target = jobs[action.targetIndex % jobs.length]!;
              if (!target.cancelled && !target.settled) {
                target.cancelled = true;
                target.controller.abort(new Error("cancelled"));
                await vi.advanceTimersByTimeAsync(0);
                if (target.kind !== "process") {
                  expect({ kind: target.kind, settledImmediately: target.settled })
                    .toEqual({ kind: target.kind, settledImmediately: true });
                }
              }
              continue;
            }

            const controller = new AbortController();
            const entry = {
              kind: action.kind,
              controller,
              cancelled: false,
              settled: false,
              promise: Promise.resolve(),
            };

            if (action.kind === "process") {
              entry.promise = runPrMetadataProcess(
                async () => {
                  await new Promise<void>((resolve) => setTimeout(resolve, action.durationMs));
                  return "proc";
                },
                { signal: controller.signal },
              ).then(
                () => { entry.settled = true; },
                () => { entry.settled = true; },
              );
            } else if (action.kind === "progressing") {
              entry.promise = runPrMetadataFileProbe(
                async (signal, heartbeat) => {
                  activeFileCallbacks++;
                  peakFileCallbacks = Math.max(peakFileCallbacks, activeFileCallbacks);
                  try {
                    for (let i = 0; i < action.steps; i++) {
                      signal.throwIfAborted();
                      await new Promise<void>((resolve) => setTimeout(resolve, action.stepMs));
                      signal.throwIfAborted();
                      heartbeat();
                    }
                    return "ok";
                  } finally {
                    activeFileCallbacks--;
                  }
                },
                { signal: controller.signal },
                { inactivityTimeoutMs, maxDurationMs },
              ).then(
                () => { entry.settled = true; },
                () => { entry.settled = true; },
              );
            } else if (action.kind === "stalled") {
              entry.promise = runPrMetadataFileProbe(
                async () => {
                  activeFileCallbacks++;
                  peakFileCallbacks = Math.max(peakFileCallbacks, activeFileCallbacks);
                  try {
                    await new Promise<void>((resolve) => setTimeout(resolve, action.releaseAfterMs));
                    return "late";
                  } finally {
                    activeFileCallbacks--;
                  }
                },
                { signal: controller.signal },
                { inactivityTimeoutMs, maxDurationMs },
              ).then(
                () => { entry.settled = true; },
                () => { entry.settled = true; },
              );
            } else if (action.kind === "runaway") {
              entry.promise = runPrMetadataFileProbe(
                async (signal, heartbeat) => {
                  activeFileCallbacks++;
                  peakFileCallbacks = Math.max(peakFileCallbacks, activeFileCallbacks);
                  try {
                    for (let i = 0; i < action.steps; i++) {
                      if (signal.aborted) return "aborted";
                      await new Promise<void>((resolve) => setTimeout(resolve, action.stepMs));
                      heartbeat();
                    }
                    return "finished";
                  } finally {
                    activeFileCallbacks--;
                  }
                },
                { signal: controller.signal },
                { inactivityTimeoutMs, maxDurationMs },
              ).then(
                () => { entry.settled = true; },
                () => { entry.settled = true; },
              );
            } else {
              entry.promise = runPrMetadataFileProbe(
                async () => {
                  activeFileCallbacks++;
                  peakFileCallbacks = Math.max(peakFileCallbacks, activeFileCallbacks);
                  try {
                    await new Promise<void>((resolve) => setTimeout(resolve, 20));
                    return "selected-ok";
                  } finally {
                    activeFileCallbacks--;
                  }
                },
                { signal: controller.signal, priority: () => PR_METADATA_PRIORITY.selected },
                { inactivityTimeoutMs, maxDurationMs },
              ).then(
                () => { entry.settled = true; },
                () => { entry.settled = true; },
              );
            }
            jobs.push(entry);
          }

          await vi.advanceTimersByTimeAsync(10_000);
          await Promise.all(jobs.map((j) => j.promise));

          expect(peakFileCallbacks).toBeLessThanOrEqual(3);
          expect(activeFileCallbacks).toBe(0);

          const probeCheck = Promise.all([0, 1, 2].map((i) =>
            runPrMetadataFileProbe(
              async () => {
                await new Promise<void>((resolve) => setTimeout(resolve, 20));
                return `healthy:${i}`;
              },
              undefined,
              { inactivityTimeoutMs, maxDurationMs },
            ),
          ));
          await vi.advanceTimersByTimeAsync(200);
          expect(await probeCheck).toEqual(["healthy:0", "healthy:1", "healthy:2"]);
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 25) },
    );
  });
});
