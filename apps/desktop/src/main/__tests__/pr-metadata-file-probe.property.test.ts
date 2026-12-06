import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runPrMetadataFileProbe } from "../pr-status/pr-metadata-process";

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

  it("does not extend inactivityTimer when heartbeat is called after demand cancellation", async () => {
    vi.useFakeTimers();

    const demandController = new AbortController();
    const cancelReason = new Error("demand cancelled");
    let settled = false;
    const probe = runPrMetadataFileProbe(
      async (_signal, heartbeat) => {
        for (let step = 0; step < 20; step++) {
          await new Promise<void>((resolve) => setTimeout(resolve, 100));
          heartbeat();
        }
        return "finished";
      },
      { signal: demandController.signal },
      { inactivityTimeoutMs: 200, maxDurationMs: 5_000 },
    ).then(
      () => {
        settled = true;
        return "resolved";
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );

    await vi.advanceTimersByTimeAsync(150);
    demandController.abort(cancelReason);
    // Inactivity timer last reset at t=100ms, so without post-abort resets it
    // expires at t=300ms (well before maxDurationMs=5,000ms).
    await vi.advanceTimersByTimeAsync(250);
    expect(settled).toBe(true);
    expect(await probe).toBe(cancelReason);
    await vi.advanceTimersByTimeAsync(2_000);
  });
});
