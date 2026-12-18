import { test as base, type TestInfo } from "@playwright/test";
import {
  ElectronBoundaryTripwireGate,
  type E2eBoundaryTripwireSnapshots,
  type ResolvedBoundaryTripwireGateOptions,
} from "./boundary-tripwire-gate";
import { ElectronFailureDiagnostics } from "./electron-failure-diagnostics";

export * from "@playwright/test";

const attempts = new WeakMap<
  TestInfo,
  {
    diagnostics: ElectronFailureDiagnostics;
    tripwireGate: ElectronBoundaryTripwireGate;
  }
>();

export const test = base.extend<{ mainProcessTiming: void }>({
  mainProcessTiming: [async ({ playwright: _playwright }, use, testInfo) => {
    const diagnostics = new ElectronFailureDiagnostics();
    const tripwireGate = new ElectronBoundaryTripwireGate();
    attempts.set(testInfo, { diagnostics, tripwireGate });
    try {
      await use();
    } finally {
      try {
        await diagnostics.attach(testInfo);
        await tripwireGate.finalize(testInfo);
      } finally {
        attempts.delete(testInfo);
      }
    }
  }, { auto: true }],
});

/** Global setup and unit callers do not have a Playwright attempt. */
export function registerMainProcessTiming(read: () => Promise<unknown>): () => Promise<unknown> {
  let testInfo: TestInfo;
  try {
    testInfo = base.info();
  } catch {
    return async () => undefined;
  }
  const attempt = attempts.get(testInfo);
  if (!attempt) throw new Error("Electron E2E specs must import test from fixtures/electron-test");
  return attempt.diagnostics.register(read);
}

/**
 * Registers a pre-close boundary tripwire capture with the active Playwright
 * attempt. Returns `{ capture, managedByTestFixture }` so standalone callers
 * without an active `TestInfo` can still enforce the gate in `teardown()`.
 */
export function registerBoundaryTripwireGate(
  read: () => Promise<E2eBoundaryTripwireSnapshots>,
  options: ResolvedBoundaryTripwireGateOptions,
): {
  capture: () => Promise<E2eBoundaryTripwireSnapshots>;
  managedByTestFixture: boolean;
} {
  let testInfo: TestInfo;
  try {
    testInfo = base.info();
  } catch {
    let cached: Promise<E2eBoundaryTripwireSnapshots> | undefined;
    return {
      capture: () =>
        (cached ??= Promise.resolve()
          .then(read)
          .catch((): E2eBoundaryTripwireSnapshots => ({ renderers: [] }))),
      managedByTestFixture: false,
    };
  }
  const attempt = attempts.get(testInfo);
  if (!attempt) throw new Error("Electron E2E specs must import test from fixtures/electron-test");
  return {
    capture: attempt.tripwireGate.register(read, options),
    managedByTestFixture: true,
  };
}
