import { createPhaseTimings, type PhaseTimings } from "./phase-timings";

export type HarnessRun = { timings: PhaseTimings; stop: AbortSignal };

// Longer than the 15 s that a turn wait can still take after its owner closes.
const STOP_TIMEOUT_MS = 20_000;

/**
 * Runs one harness of a multi-harness benchmark. When its test fails, including
 * by timeout, this prints the phases, aborts `stop` and waits for the work to
 * settle. Vitest awaits that before the next test, so a timed-out harness
 * cannot share the fixture or the CPU with the next one.
 */
export async function runHarnessCase(
  label: string,
  onTestFailed: (handler: () => Promise<void>, timeout?: number) => void,
  work: (run: HarnessRun) => Promise<void>,
): Promise<void> {
  const timings = createPhaseTimings();
  const stop = new AbortController();
  let settled: Promise<void> = Promise.resolve();
  onTestFailed(async () => {
    console.info(`### ${label} phases\n\n${timings.report()}`);
    stop.abort();
    await settled;
  }, STOP_TIMEOUT_MS);
  const run = work({ timings, stop: stop.signal });
  settled = run.catch(() => {});
  await run;
}
